/**
 * 封面服务
 * ========
 * 曲库里**没有封面数据**（songs 表没这个字段，albums.image_url 是空的），
 * 所以封面只能按「歌名 + 歌手」去网易云查。
 *
 * 设计取舍：
 *
 * 1. **按 songId 永久缓存**（只存解析出的 URL，不落地图片）
 *    同一个歌查过一次就不再请求；图片本身交给 Electron 的 HTTP 缓存。
 *
 * 2. **严格限速**（默认 1 并发、每 400ms 一个请求）
 *    翻一页热歌榜就是 30 首，不限速会被网易云风控；
 *    限速后封面是"一个一个冒出来"，体验可接受。
 *
 * 3. **查不到也记一笔**（存空字符串）
 *    否则每次翻到同一页都会把查不到的歌重试一遍。
 *
 * 4. 缓存文件是 JSON，超过上限按访问时间淘汰（LRU）。
 */
'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

/** 缓存上限（条）。一条只有几十字节，一万条也就几百 KB。 */
const MAX_ENTRIES = 10000;
/** 请求间隔：太密会被网易云风控 */
const MIN_GAP_MS = 400;
const TIMEOUT_MS = 10000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

/** 把封面图落到本地：只存 URL 的话，平台防盗链/离线时唱片会变成空白 */
function imageDirFor(cacheFile) { return path.join(path.dirname(cacheFile), 'img'); }

/** 与缓存媒体文件同名的安全文件名（不含扩展名） */
function sanitizeCoverStem(text) {
  return String(text || '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 80)
    .trim();
}

/** 从 lookup 项推导封面文件名：优先用主进程传的 fileBase（与缓存媒体同名） */
function coverStemForItem(it) {
  if (it?.fileBase) return sanitizeCoverStem(it.fileBase);
  const name = String(it?.name || it?.title || '').trim();
  const singer = String(it?.singer || it?.artist || '').trim();
  if (!name) return '';
  return sanitizeCoverStem(singer ? `${name} - ${singer}` : name);
}

const COVER_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];

function refererFor(url) {
  if (/music\.126\.net|music\.163\.com/.test(url)) return 'https://music.163.com/';
  if (/y\.qq\.com|gtimg\.com|qpic\.cn/.test(url)) return 'https://y.qq.com/';
  if (/kuwo\.cn/.test(url)) return 'https://www.kuwo.cn/';
  if (/kugou\.com/.test(url)) return 'https://www.kugou.com/';
  if (/bilibili\.com|hdslb\.com/.test(url)) return 'https://www.bilibili.com/';
  return '';
}

async function saveCoverImage(cacheFile, url, fileBase = '') {
  if (!/^https?:\/\//i.test(url)) return null;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, ...(refererFor(url) ? { Referer: refererFor(url) } : {}) },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 100 || buf.length > 8 * 1024 * 1024) return null;
  const ext = /png/i.test(res.headers.get('content-type') || '') ? '.png' : '.jpg';
  const dir = imageDirFor(cacheFile);
  await fsp.mkdir(dir, { recursive: true });
  const stem = sanitizeCoverStem(fileBase) || crypto.createHash('sha1').update(url).digest('hex');
  // 同一首歌只保留一种扩展名的封面，避免旧图残留
  for (const e of COVER_EXTS) {
    if (e === ext) continue;
    try { await fsp.rm(path.join(dir, stem + e), { force: true }); } catch { /* 忽略 */ }
  }
  const name = stem + ext;
  await fsp.writeFile(path.join(dir, name), buf);
  return pathToFileURL(path.join(dir, name)).toString();
}

class CoverService {
  /**
   * @param {{ cacheFile: string, fetchCover: (name:string, singer:string)=>Promise<string|null> }} opts
   */
  constructor({ cacheFile, fetchCover }) {
    this.cacheFile = cacheFile;
    this.fetchCover = fetchCover;
    this.map = new Map();       // songId -> { url, at }  url='' 表示查过但没找到
    this.queue = [];
    this.running = false;
    this.pending = new Set();   // 正在排队的 songId，防重复入队
    this.onReady = null;        // (songId, url) => void
    this._lastRequestAt = 0;
    this._dirty = false;
    // 纯在线模式：封面只在内存里用远程 URL，不读也不写本地图片和索引
    this.memoryOnly = false;
    // 是否把封面图片落到 resources/covers/img；关闭时只保留远程 URL，不产生图片文件
    this.cacheImages = true;
  }

  setCacheImages(on) {
    this.cacheImages = !!on;
    return this;
  }

  /** 只返回已经缓存的封面，不查网络、不入队（列表/悬浮用） */
  known(items) {
    const out = {};
    for (const it of items || []) {
      const id = String(it?.id || '');
      if (!id) continue;
      const v = this.map.get(id);
      if (v?.url) out[id] = v.url;
    }
    return out;
  }

  setMemoryOnly(on) {
    const was = this.memoryOnly;
    this.memoryOnly = !!on;
    if (was === this.memoryOnly) return this;
    if (this.memoryOnly) {
      this.map.clear();
      this.queue.length = 0;
      this.pending.clear();
    } else {
      this.init();
    }
    return this;
  }

  init() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      for (const [id, v] of Object.entries(raw || {})) {
        let url = String(v.url || '');
        // 缓存里存的是 file:// 本地图；文件不在了就退回原远程 URL
        if (url.startsWith('file://') && !fs.existsSync(new URL(url))) {
          url = String(v.remote || '');
        }
        this.map.set(id, { url, remote: String(v.remote || ''), at: Number(v.at) || 0 });
      }
      console.log('[covers] 缓存载入', this.map.size, '条');
    } catch { /* 首次运行没有缓存文件 */ }
    return this;
  }

  /** 查一批（同步返回已知的，未知的入队后台解析）。urgent=true 插到队首，给正在播的曲目优先落盘。 */
  lookup(items, urgent = false) {
    const known = {};
    const add = (job) => {
      this.pending.add(job.id);
      if (urgent) this.queue.unshift(job); else this.queue.push(job);
    };
    for (const it of items || []) {
      const id = String(it?.id || '');
      if (!id) continue;
      const desiredStem = coverStemForItem(it);
      const hit = this.map.get(id);
      if (hit) {
        hit.at = Date.now();
        // 在线结果自带平台封面时，以它为准刷新旧缓存。
        // 之前第一次播放可能没有 cover，封面服务按歌名猜了网易云的版本，
        // 之后即使 QQ 搜索给了正确专辑封面，也会一直命中旧缓存（如《晴天》叶惠美）。
        const explicit = String(it?.cover || '').trim();
        if (/^https?:\/\//i.test(explicit) && explicit !== hit.remote && !this.pending.has(id)) {
          hit.localTried = true;
          add({ id, name: it.name || '', singer: it.singer || '', cover: explicit, fileBase: desiredStem, upgrade: true, urgent, oldUrl: hit.url });
          continue;
        }
        if (hit.url) known[id] = hit.url;
        if (desiredStem && hit.fileBase !== desiredStem) hit.fileBase = desiredStem;
        // 老缓存只有远程 URL：后台下载成本地图，下次就能离线显示
        if (hit.url.startsWith('http') && !hit.localTried && !this.pending.has(id)) {
          hit.localTried = true;
          add({ id, name: it.name || '', singer: it.singer || '', cover: hit.url, fileBase: desiredStem, upgrade: true, urgent });
          continue;
        }
        // 旧版封面按 URL 哈希命名：下次用到时自动迁成和缓存媒体同名的文件
        if (desiredStem && hit.url.startsWith('file://') && !hit.localTried && !this.pending.has(id)) {
          let curStem = '';
          try { curStem = path.basename(new URL(hit.url).pathname, path.extname(new URL(hit.url).pathname)); } catch { /* 忽略 */ }
          if (curStem && curStem !== desiredStem) {
            hit.localTried = true;
            const sourceUrl = hit.remote || hit.url;
            if (/^https?:\/\//i.test(sourceUrl)) {
              add({ id, name: it.name || '', singer: it.singer || '', cover: sourceUrl, fileBase: desiredStem, upgrade: true, urgent, oldUrl: hit.url });
            }
          }
        }
        continue;
      }
      if (this.pending.has(id)) continue;
      if (!it.name && !it.cover) continue;
      add({ id, name: it.name || '', singer: it.singer || '', cover: it.cover || '', fileBase: desiredStem, urgent });
    }
    this._pump();
    return known;
  }

  async _pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift();
        // 正在播的曲目封面不等限速间隔，先落盘再说；列表封面仍按 400ms 限速
        const wait = job.urgent ? 0 : MIN_GAP_MS - (Date.now() - this._lastRequestAt);
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        this._lastRequestAt = Date.now();
        let remote = '';
        try {
          // 在线搜索结果自带封面时直接用它，避免按名字猜到另一首的封面
          remote = job.cover || (await this.fetchCover(job.name, job.singer)) || '';
        } catch { remote = ''; }
        let url = remote;
        if (remote && !this.memoryOnly && this.cacheImages !== false) {
          try { url = (await saveCoverImage(this.cacheFile, remote, job.fileBase || '')) || remote; }
          catch { url = remote; }
        }
        this.map.set(job.id, { url, remote, at: Date.now(), fileBase: job.fileBase || '' });
        if (job.oldUrl && job.oldUrl !== url) this._cleanupOrphanFile(job.oldUrl);
        this.pending.delete(job.id);
        if (!this.memoryOnly) this._dirty = true;
        try { this.onReady?.(job.id, url); } catch { /* 回调失败不影响缓存 */ }
      }
    } finally {
      this.running = false;
      if (this._dirty) { this._dirty = false; this.save().catch(() => {}); }
    }
  }

  /** 如果没有任何缓存条目再引用这个本地文件，就把旧封面图删掉 */
  _cleanupOrphanFile(fileUrl) {
    if (!String(fileUrl || '').startsWith('file://')) return;
    let used = false;
    for (const v of this.map.values()) {
      if (v.url === fileUrl) { used = true; break; }
    }
    if (used) return;
    try { fs.rmSync(new URL(fileUrl), { force: true }); } catch { /* 忽略 */ }
  }

  /**
   * 删除某个缓存媒体文件对应的封面（按同名规则：媒体 `歌名 - 歌手.mp3` → 封面 `歌名 - 歌手.jpg`）。
   * 传入完整路径或文件名都行。
   */
  removeForMedia(filePathOrName) {
    const base = path.basename(String(filePathOrName || ''));
    const stem = sanitizeCoverStem(base.replace(/\.[^.]+$/, ''));
    if (!stem) return 0;
    const dir = imageDirFor(this.cacheFile);
    let removed = 0;
    const targets = new Set();
    for (const ext of COVER_EXTS) {
      const fp = path.join(dir, stem + ext);
      targets.add(pathToFileURL(fp).toString());
      if (fs.existsSync(fp)) {
        try { fs.rmSync(fp, { force: true }); removed++; } catch { /* 忽略 */ }
      }
    }
    for (const [id, v] of [...this.map.entries()]) {
      if (targets.has(v.url) || v.fileBase === stem) {
        this.map.delete(id);
        this.pending.delete(id);
        removed++;
      }
    }
    if (removed) this.save().catch(() => {});
    return removed;
  }

  /** 按曲目 id 删除封面条目及其本地文件（在线缓存删除时用） */
  removeById(songId) {
    const id = String(songId || '');
    const v = this.map.get(id);
    if (!v) return 0;
    this.map.delete(id);
    this.pending.delete(id);
    this._cleanupOrphanFile(v.url);
    this.save().catch(() => {});
    return 1;
  }

  /** 把旧版按哈希命名的本地封面原地改名成与缓存媒体同名（启动迁移用） */
  migrateToStem(songId, stem) {
    const id = String(songId || '');
    const want = sanitizeCoverStem(stem);
    const v = this.map.get(id);
    if (!v || !want || !String(v.url || '').startsWith('file://')) return 0;
    let oldUrl;
    let ext = '.jpg';
    try {
      oldUrl = new URL(v.url);
      ext = path.extname(oldUrl.pathname) || '.jpg';
    } catch { return 0; }
    const curStem = path.basename(oldUrl.pathname, ext);
    if (curStem === want) { v.fileBase = want; return 0; }
    const dir = imageDirFor(this.cacheFile);
    const newPath = path.join(dir, want + ext);
    try {
      if (fs.existsSync(newPath)) return 0; // 目标已存在，不覆盖
      fs.renameSync(oldUrl, newPath);
    } catch { return 0; }
    const old = v.url;
    v.url = pathToFileURL(newPath).toString();
    v.fileBase = want;
    v.localTried = true;
    this._cleanupOrphanFile(old);
    this._dirty = true;
    return 1;
  }

  /** 清空全部封面图片和映射（清空缓存时用） */
  clearAll() {
    const dir = imageDirFor(this.cacheFile);
    let removed = 0;
    try {
      for (const n of fs.readdirSync(dir)) {
        try { fs.rmSync(path.join(dir, n), { force: true }); removed++; } catch { /* 忽略 */ }
      }
    } catch { /* 目录不存在 */ }
    removed += this.map.size;
    this.map.clear();
    this.queue.length = 0;
    this.pending.clear();
    this.save().catch(() => {});
    return removed;
  }

  async save() {
    if (this.memoryOnly) return;
    // 超上限就按访问时间淘汰
    if (this.map.size > MAX_ENTRIES) {
      const sorted = [...this.map.entries()].sort((a, b) => a[1].at - b[1].at);
      for (const [id] of sorted.slice(0, this.map.size - MAX_ENTRIES)) this.map.delete(id);
    }
    const out = {};
    for (const [id, v] of this.map) out[id] = v;
    await fsp.mkdir(path.dirname(this.cacheFile), { recursive: true });
    await fsp.writeFile(this.cacheFile, JSON.stringify(out), 'utf8');
  }

  stats() { return { count: this.map.size, queued: this.queue.length, running: this.running }; }
}

/**
 * 按歌名+歌手去网易云查封面。
 * 用 cloudsearch（和在线搜索同源），拿 al.picUrl。
 */
async function fetchNeteaseCover(name, singer) {
  const kw = String(name || '').trim();
  if (!kw) return null;
  const artist = String(singer || '').split(/[、,，/&]/)[0].trim();
  const url = 'https://music.163.com/api/cloudsearch/pc?s=' + encodeURIComponent((kw + ' ' + artist).trim())
    + '&type=1&limit=1&offset=0';
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Referer': 'https://music.163.com' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const json = await res.json();
  const pic = json?.result?.songs?.[0]?.al?.picUrl;
  if (!pic) return null;
  const s = String(pic);
  return s.startsWith('http://') ? 'https://' + s.slice(7) : s;
}

module.exports = {
  CoverService, fetchNeteaseCover, sanitizeCoverStem, coverStemForItem,
  MAX_ENTRIES, MIN_GAP_MS,
};
