/**
 * Muse 官方曲库同步
 * =================
 * 复刻 maidong-ktv 1.5.10 的 MuseDbSync / DatabaseBootstrapper 逻辑：
 *   login → cookie → sqlite/sync → 下载 gz → 校验 MD5 → 解压 → 原子替换 → 记录版本/同步时间
 *
 * 授权门控在服务端（未授权设备 sync 返回空 files），本地只负责完整复刻请求协议。
 * 同步时效默认 30 天：未到期直接用本地曲库，到期后才向服务器查询版本。
 */
'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

const LOGIN_URL = 'https://mconn.cherryonline.cn/mls-api/v1/login';
const SYNC_URL = 'https://mconn.cherryonline.cn/mls-api/v1/sqlite/sync';
const RSA_PUBLIC_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAucL0oFErd7REM6TSNa3EZdN1YaOs4J1eCybLPyoQ9ru3q1HU67agC9FzhrCG/RvAQUya5iPmQ8Caed05vqcCVcyJChmkSOGQ7DVShe2rGuTMNlpoRV6UzfcraaVS++7m2K/+kSZJ8OAhhhVuqPruMjsFYpdtstAwvyZT28b+eENwzpp9UHqsooZc7FZ0H8kTbs6XMkw4nIWo+4HoPAhNLEY+xdHvwY6drF/3WDTvsaoMrs73TVQCEEHzZNIz2H/is9VLMnIyOfnfcJi9br78Fj2xHzxu3sAySBOTVLmUMxqYh/g1ox5OXGcW93HJkQLkBi42tFAEkWYlYyl93+jbbQIDAQAB';
const MUSIC_FILE_TYPE = 214;
const CHANNEL = 'common';
const MODE = 'ott';
const IP = '172.16.32.15';
const DEVICE_ID = 's00e04b021b2d';
const USER_AGENT = 'MaidongKTV/1.2';

const SYNC_TTL_DAYS = 30;
const SYNC_TTL_MS = SYNC_TTL_DAYS * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** RSA/ECB/PKCS1Padding 加密并 Base64（与 Kotlin 端一致）。 */
function rsaEncrypt(plaintext) {
  const key = RSA_PUBLIC_KEY.replace(/\s+/g, '');
  const pem = `-----BEGIN PUBLIC KEY-----\n${key.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
  return crypto.publicEncrypt(
    { key: pem, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(String(plaintext), 'utf8'),
  ).toString('base64');
}

/** 登录请求体（字段与顺序对齐 MuseDbSync.login）。 */
function buildLoginBody(deviceId = DEVICE_ID) {
  return {
    encrypted_data: rsaEncrypt(JSON.stringify({ device_id: deviceId })),
    ip: IP,
    dns: '',
    router: '',
    subnet_mask: '255.255.255.0',
    channel: CHANNEL,
    mode: MODE,
  };
}

/** 从响应头里取 muse-portal-connector Cookie（name=value 形式）。 */
function extractCookie(headers) {
  const list = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [headers.get('set-cookie') || ''];
  for (const raw of list) {
    const m = /(?:^|[,\s])?(muse-portal-connector=[^;,\s]+)/.exec(String(raw || ''));
    if (m) return m[1];
  }
  return null;
}

/** 解析 sqlite/sync 响应：取 files[0] 的 url/md5/version。 */
function parseSyncResponse(resp) {
  const files = Array.isArray(resp?.files) ? resp.files : [];
  if (!files.length) return null;
  const f = files[0] || {};
  const url = String(f.url || '').trim();
  if (!url) return null;
  const version = (Number(f.date) > 0 ? String(f.date) : '')
    || (f.day != null && String(f.day).trim() ? String(f.day) : '')
    || (Number(f.db_vc) > 0 ? String(f.db_vc) : '')
    || '0';
  return { url, md5: String(f.md5 || ''), version, raw: f };
}

async function login() {
  const res = await fetch(LOGIN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'Accept': '*/*',
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify(buildLoginBody()),
    signal: AbortSignal.timeout(15000),
  });
  // 读完响应体，保持连接可复用
  await res.text().catch(() => '');
  if (!res.ok) throw new Error(`登录曲库服务失败 HTTP ${res.status}`);
  const cookie = extractCookie(res.headers);
  if (!cookie) throw new Error('登录曲库服务失败：未返回会话 Cookie');
  return cookie;
}

async function sync(cookie) {
  const res = await fetch(SYNC_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'Accept': '*/*',
      'User-Agent': USER_AGENT,
      'Cookie': cookie,
    },
    body: JSON.stringify({ last_sync_at: 0, music_file_type: MUSIC_FILE_TYPE }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`曲库同步请求失败 HTTP ${res.status}`);
  const json = await res.json().catch(() => null);
  const file = parseSyncResponse(json);
  if (!file) throw new Error('曲库同步失败或无可用文件');
  return file;
}

/** 取远端曲库版本（files[0].date）；失败返回 null。 */
async function fetchVersion() {
  try {
    const cookie = await login();
    const file = await sync(cookie);
    return file.version;
  } catch (e) {
    console.warn('[muse-sync] fetchVersion failed:', e.message);
    return null;
  }
}

function digestFile(filePath, algorithm) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algorithm);
    fs.createReadStream(filePath)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

function fmtMb(bytes) {
  return Math.floor((Number(bytes) || 0) / 1048576);
}

/** Windows 上曲库子进程刚退出时文件句柄可能还没释放，重命名重试几次。 */
async function renameWithRetry(from, to, attempts = 8) {
  for (let i = 1; ; i++) {
    try { await fsp.rename(from, to); return; }
    catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || i >= attempts) throw e;
      await new Promise((r) => setTimeout(r, 150 * i));
    }
  }
}

/** 下载 gz 到 destPath；下载进度 0..99 通过 onPercent 回调。 */
async function downloadFile(url, destPath, onPercent) {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, 'Accept': '*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(10 * 60 * 1000),
  });
  if (!res.ok) {
    await res.body?.cancel?.().catch?.(() => {});
    throw new Error(`曲库下载失败 HTTP ${res.status}`);
  }
  if (!res.body) throw new Error('曲库下载响应没有 body');
  const total = Number(res.headers.get('content-length') || 0);
  let received = 0;
  let lastPercent = -1;
  let lastTick = 0;
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      received += chunk.length;
      if (total > 0) {
        const percent = Math.min(99, Math.floor((received * 100) / total));
        if (percent !== lastPercent) {
          lastPercent = percent;
          onPercent?.(percent, received, total);
        }
      } else {
        const now = Date.now();
        if (now - lastTick > 400) {
          lastTick = now;
          onPercent?.(-1, received, 0);
        }
      }
      cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body), counter, fs.createWriteStream(destPath));
}

/**
 * 校验并安装已下载的 gz 曲库文件：
 * 校验 MD5 → 解压到 .download → 备份旧库 → 原子替换 → 写版本/同步时间。
 * @returns {Promise<{dbPath:string, version:string, bytes:number}>}
 */
async function installGz(opts) {
  const { gzPath, dbPath, md5 = '', version = '0', onProgress, beforeInstall } = opts || {};
  const dir = path.dirname(dbPath);
  const tmpDb = `${dbPath}.download`;
  const backup = `${dbPath}.backup`;
  const versionPath = path.join(dir, 'db_version.txt');
  const emit = (phase, percent, detail) => {
    try { onProgress?.({ phase, percent, detail }); } catch { /* 忽略回调异常 */ }
  };

  await fsp.mkdir(dir, { recursive: true });
  try {
    emit('verify', 80, '正在校验曲库文件');
    if (md5) {
      const actual = await digestFile(gzPath, 'md5');
      if (actual.toLowerCase() !== String(md5).toLowerCase()) throw new Error('曲库文件校验失败');
    }

    emit('extract', 84, '正在解压曲库 0MB');
    let written = 0;
    let lastStep = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        written += chunk.length;
        const step = Math.floor(written / (64 * 1024 * 1024));
        if (step !== lastStep) {
          lastStep = step;
          emit('extract', 84, `正在解压曲库 ${fmtMb(written)}MB`);
        }
        cb(null, chunk);
      },
    });
    await pipeline(
      fs.createReadStream(gzPath),
      zlib.createGunzip(),
      counter,
      fs.createWriteStream(tmpDb),
    );

    emit('install', 96, '正在安装曲库');
    await beforeInstall?.();
    await fsp.rm(backup, { force: true });
    const hadOld = fs.existsSync(dbPath);
    if (hadOld) await renameWithRetry(dbPath, backup);
    try {
      await renameWithRetry(tmpDb, dbPath);
    } catch (e) {
      if (hadOld && fs.existsSync(backup)) await renameWithRetry(backup, dbPath).catch(() => {});
      throw new Error('无法安装下载的曲库');
    }
    await fsp.rm(backup, { force: true });
    await fsp.writeFile(versionPath, String(version), 'utf8');
    markSynced(dir);
    emit('done', 100, '曲库就绪');
    const st = await fsp.stat(dbPath);
    return { dbPath, version: String(version), bytes: st.size };
  } finally {
    // 成功时 tmpDb 已改名，这里是空操作；失败时清掉解压到一半的临时库
    await fsp.rm(tmpDb, { force: true }).catch(() => {});
  }
}

/**
 * 登录 → 同步信息 → 下载 gz → 校验 MD5 → 解压安装。
 * @param {object} opts
 * @param {string} opts.dbPath        目标 muse.db 路径
 * @param {(p:{phase:string,percent:number,detail?:string})=>void} [opts.onProgress]
 * @param {() => Promise<void>|void} [opts.beforeInstall] 替换数据库前调用（用于停掉占用 muse.db 的曲库服务）
 * @returns {Promise<{dbPath:string, version:string, bytes:number}>}
 */
async function download(opts = {}) {
  const { dbPath, onProgress, beforeInstall } = opts;
  if (!dbPath) throw new Error('未指定曲库数据库路径');
  const gzFile = `${dbPath}.gz.download`;
  try {
    const cookie = await login();
    const file = await sync(cookie);
    await fsp.mkdir(path.dirname(dbPath), { recursive: true });
    try {
      await downloadFile(file.url, gzFile, (percent, received, total) => {
        const pct = percent >= 0 ? Math.min(80, Math.floor((percent * 80) / 100)) : 0;
        const detail = total > 0
          ? `正在下载曲库 ${fmtMb(received)}MB / ${fmtMb(total)}MB`
          : `正在下载曲库 ${fmtMb(received)}MB`;
        try { onProgress?.({ phase: 'download', percent: pct, detail }); } catch { /* 忽略 */ }
      });
    } catch (e) {
      if (e?.name === 'TimeoutError') throw new Error('曲库下载超时');
      throw e;
    }
    return await installGz({
      gzPath: gzFile,
      dbPath,
      md5: file.md5,
      version: file.version,
      onProgress,
      beforeInstall,
    });
  } finally {
    // 失败时清掉残留的 .gz.download 与解压临时文件，避免白占空间
    await fsp.rm(gzFile, { force: true }).catch(() => {});
    await fsp.rm(`${dbPath}.download`, { force: true }).catch(() => {});
  }
}

// ── 同步时效（DatabaseBootstrapper）──────────────────────────

function lastSyncAt(dir) {
  try {
    const n = Number(fs.readFileSync(path.join(dir, 'db_sync_at.txt'), 'utf8').trim());
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch { return 0; }
}

function markSynced(dir, at = Date.now()) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'db_sync_at.txt'), String(at), 'utf8');
  } catch { /* 忽略 */ }
}

function isSyncDue(dir, now = Date.now()) {
  const last = lastSyncAt(dir);
  return last <= 0 || now - last >= SYNC_TTL_MS;
}

function syncRemainingMs(dir, now = Date.now()) {
  const last = lastSyncAt(dir);
  if (last <= 0) return 0;
  return Math.max(0, last + SYNC_TTL_MS - now);
}

function syncStatusText(dir, now = Date.now()) {
  const last = lastSyncAt(dir);
  if (last <= 0) return '未同步';
  const remaining = syncRemainingMs(dir, now);
  if (remaining <= 0) return '已到期';
  const days = Math.ceil(remaining / DAY_MS);
  return `${days} 天后同步`;
}

function getLocalDbVersion(dir) {
  try {
    const v = fs.readFileSync(path.join(dir, 'db_version.txt'), 'utf8').trim();
    return v || null;
  } catch { return null; }
}

module.exports = {
  LOGIN_URL, SYNC_URL, RSA_PUBLIC_KEY, MUSIC_FILE_TYPE, CHANNEL, MODE, IP, DEVICE_ID, USER_AGENT,
  SYNC_TTL_DAYS, SYNC_TTL_MS,
  rsaEncrypt, buildLoginBody, extractCookie, parseSyncResponse,
  login, sync, fetchVersion, downloadFile, installGz, download,
  lastSyncAt, markSynced, isSyncDue, syncRemainingMs, syncStatusText, getLocalDbVersion,
};
