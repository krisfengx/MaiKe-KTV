/**
 * Electron 主进程
 * ===============
 * 职责：
 *   - 创建主窗口，并在其中嵌入一块原生视频区（Win32 子窗口 + libVLC）
 *   - 拉起曲库服务子进程，把曲库查询能力通过 IPC 暴露给界面
 *   - 维护用户状态（已点队列 / 已唱 / 收藏 / 歌单 / 设置）
 *   - 定时把播放状态推给渲染进程
 *
 * 点歌语义按 KTV 惯例：**点歌是入队，不是立刻插播**。
 * 队列播完当前这首后自动接下一首；想插播用"下一首播放"。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { spawn, fork } = require('child_process');
const { pipeline } = require('stream/promises');
const { app, BrowserWindow, ipcMain, screen, dialog, Menu, globalShortcut, shell, safeStorage, session } = require('electron');

const paths = require('./paths');

// ⚠️ 必须关掉 Chromium 的"原生窗口遮挡计算"。
// 我们的视频画面是一个**跨进程的原生子窗口**（mpv 画在自己的 HWND 上，盖在网页之上）。
// Chromium 的 CalculateNativeWinOcclusion 会周期性去问系统"我这个窗口是不是被挡住了"，
// 遇到这种"别人的子窗口压在我上面"的情况它算不对，于是反复改窗口的可见性/节流状态，
// 表现出来就是：**鼠标在窗口上发飘、点了没反应**，而主进程/渲染进程的 CPU 都看不出问题
// （实测主线程 WM_NULL 往返 p99 7.5ms、rAF 稳定 13ms，但鼠标依旧发卡）。
// 关掉之后窗口不再被误判遮挡。
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// ⚠️ 必须在其它模块 require 之前设好环境变量：
// ktv-api 的 CONFIG_DIR、player 的 VLC_DIR 都是在模块加载时就算出来的，
// 放到 app.whenReady() 里设置已经太晚，会退回开发态路径。
process.env.KTV_VLC_DIR = paths.vlcDir();
process.env.KTV_CONFIG_DIR = paths.configDir();
if (!process.env.KTV_NODE_BIN) {
  const nb = paths.nodeBin();
  if (nb) process.env.KTV_NODE_BIN = nb;
}
const { createPlayer, VideoSurface, cursorPos, leftButtonDown, windowRect } = require('@ktv/player');
const ktvApi = require('@ktv/ktv-api');
const { scanLibrary, resolveLocalMedia, listLocalFilenames, stableId } = require('./library');
const { CatalogService } = require('./catalog');
// 曲库安装管线：打包后它在 resources/app/services/catalog，不能用相对仓库路径
const catalogInstaller = require(path.join(paths.catalogServiceDir(), 'src', 'install'));
// 原唱逐字音高分析（Phonalyze 算法移植）：打包后 resources/app/services/pitch
const pitchService = require(path.join(paths.catalogServiceDir(), '..', 'pitch'));
const pitchWorkerPath = path.join(paths.catalogServiceDir(), '..', 'pitch', 'worker.js');
const { PlaybackSupervisor } = require('./supervisor');
const { LanServer } = require('./lanserver');
const { PlatformAuthService, PLATFORM_INFO } = require('./platform-auth');
const { CoverService, fetchNeteaseCover } = require('./covers');
const { UserState, onlineKey, CATALOG_MANIFEST_URL, MUSE_CATALOG_SOURCE } = require('./state');
const museSync = require('./muse-sync');
const { LyricsService, parseLrc } = require('./lyrics');
const { writeAssFile } = require('./ass-lyrics');
const { DownloadManager, probeBitrate } = require('./downloads');
const hlsCache = require('./hls-cache');
const { isKindCacheEnabled, cacheKindForSong, isForeignSourceCache } = require('./cache-policy');
const separator = require('./separator');
const { repairDir, clearMarks } = require('./repair');
const { isEncrypted, decryptInPlace, markPlain, isPlainMarked } = require('./tsdecrypt');
const onlinePlatforms = require('@ktv/ktv-api/src/providers/platform-registry');
const { runSmoke } = require('./smoke');

const DEV = process.argv.includes('--dev');
const SMOKE = process.argv.includes('--smoke');
// 开发/打包两种形态下的路径解析统一走 paths.js
const REPO_ROOT = paths.DEV_REPO_ROOT;

/** 默认数据根目录（datalog：muse.db + video/ + audio/）；可在设置里用 cacheDir 覆盖根目录 */
const DEFAULT_MEDIA_ROOT = paths.videoDir();
let MEDIA_ROOT = DEFAULT_MEDIA_ROOT;          // 兼容：指向视频目录（下载管理器/修复管线用）
let MEDIA_BASE = paths.datalogDir();          // 根目录（video/ 与 audio/ 的父目录）
let VIDEO_ROOT = paths.videoDir();
let AUDIO_ROOT = paths.audioDir();

/** 根据设置里的 cacheDir 计算视频/音频两个存储目录 */
function applyMediaRoots(cacheDir) {
  MEDIA_BASE = cacheDir ? String(cacheDir) : paths.datalogDir();
  VIDEO_ROOT = path.join(MEDIA_BASE, 'video');
  AUDIO_ROOT = path.join(MEDIA_BASE, 'audio');
  MEDIA_ROOT = VIDEO_ROOT;
}

/** 视频/音频两个媒体目录 */
function mediaRoots() { return [VIDEO_ROOT, AUDIO_ROOT]; }

/** 按 filename 在两个媒体目录里找本地文件 */
function resolveMediaInRoots(filename) {
  return resolveLocalMedia(VIDEO_ROOT, filename) || resolveLocalMedia(AUDIO_ROOT, filename);
}

/** 在线缓存属于哪个目录：视频（MV）→ video/，音频 → audio/ */
function onlineRootFor(kind) { return kind === 'mv' ? VIDEO_ROOT : AUDIO_ROOT; }


// 顶栏「已缓存」统计要同时覆盖音频缓存和视频缓存；下载管理器只扫视频目录，
// 单纯使用 downloads.stats() 会漏掉在线音频缓存（显示 0 首 0MB）。
let cacheStatsMemo = null;
function getCacheStats() {
  const now = Date.now();
  if (cacheStatsMemo && now - cacheStatsMemo.at < 2000) {
    return { count: cacheStatsMemo.count, bytes: cacheStatsMemo.bytes };
  }
  let count = 0, bytes = 0;
  const mediaRe = /\.(mp3|m4a|aac|wav|mp4|mkv|ts|webm|flv)$/i;
  for (const root of mediaRoots()) {
    try {
      for (const name of fs.readdirSync(root)) {
        if (!mediaRe.test(name)) continue;
        try {
          const st = fs.statSync(path.join(root, name));
          if (st.isFile()) { count += 1; bytes += st.size; }
        } catch { /* 跳过坏文件 */ }
      }
    } catch { /* 目录不存在 */ }
  }
  cacheStatsMemo = { count, bytes, at: now };
  return { count, bytes };
}
/** 缓存文件增删后立即让统计失效，否则界面会继续显示旧的“N 首 · xx MB” */
function invalidateCacheStats() { cacheStatsMemo = null; }
const DEMO_MEDIA_DIR = path.join(REPO_ROOT, 'testmedia');
const STATE_FILE = path.join(paths.stateDir(), 'user-state.json');

/** 曲库手动下载页：默认 GitHub 公共镜像，不需要访问令牌。 */
const CATALOG_MANUAL_DOWNLOAD_URL = 'https://github.com/xiaodong97/maidong-ktv/tree/master/database_publish/database';
/** 曲库安装目录 */
const CATALOG_DIR = paths.catalogDir();

/** @type {BrowserWindow|null} */ let win = null;
/** @type {VideoSurface|null} */ let surface = null;
/** @type {KtvPlayer|null} */ let player = null;
/** @type {CatalogService|null} */ let catalog = null;
/** 曲库启动 Promise：界面在启动完成前点歌/搜歌时等它，而不是直接抛"未就绪" */
let catalogStartPromise = null;
/** @type {PlaybackSupervisor|null} */ let supervisor = null;
/** @type {UserState|null} */ let state = null;
/** @type {DownloadManager|null} */ let downloads = null;
/** @type {LanServer|null} */ let lanServer = null;
/** @type {PlatformAuthService|null} */ let platformAuth = null;
/** @type {CoverService|null} */ let covers = null;
let statusTimer = null;
let currentSong = null;
let currentEntryId = null;
let advancing = false;
// 切歌后到新片源真正起播之间：界面强制显示进度 0，不让上一首的残余时间继续走
let preparingNext = false;
// 每次切歌生成新 token；旧流程的 finally 不能清掉新流程的 advancing
let advanceToken = 0;
// 正在准备（解析/下载/合流）但还没交给播放器当前曲目，切歌时要能取消它
let preparingSong = null;

// 在线媒体任务去重表。
//
// 同一首歌可能同时被三处触发：点歌预缓存、轮到时播放、后台补缓存。
// 没有这两张表时会重复请求接口、重复下载，甚至两个任务同时写同一个 .part 文件。
// resolveJobs 只负责“拿到可播地址”，downloadJobs 负责“整段落盘”；播放只等前者。
const onlineResolveJobs = new Map();
const onlineDownloadJobs = new Map();
const prefetchingOnline = new Set();   // 正在预下载的 key，避免重复启动并把 in-flight 计入预下载深度
// 每个在线下载任务对应的 AbortController，用于"切歌/立即唱"时取消正在合流的片源
const onlineDownloadControllers = new Map();
// 在线任务的可视化状态：按 songId 记录解析、下载、完成、失败。
// 已点列表通过 queue:list 轮询拿到它，不再出现“点了以后一直没反馈”。
const onlineTaskStates = new Map();

// 原伴唱"双文件"模式：分离出伴奏后，切换靠换文件而不是切音轨/声道
let originalSource = null;        // 当前曲目的原始片源
let accompanimentSource = null;   // 分离出的伴奏文件（没有则为 null）
let usingAccompaniment = false;   // 当前是否在播伴奏文件
let separatingFor = null;        // 正在分离的源（同一时刻只允许一个）
// 正在切原伴唱片源。切换期间 mpv 的 EOF 不能当成"唱完"（见 switchSource）
let switchingSource = false;
let endedDuringSwitch = false;
let separatePending = null;      // 分离期间又来了请求：记下来，等这轮结束再跑
let catalogUpdating = false;     // 曲库更新中（防止并发触发）
/** @type {LyricsService|null} */ let lyrics = null;

function hwndFromBuffer(buf) {
  return process.arch === 'x64' ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
}

function currentScaleFactor() {
  if (!win) return 1;
  return screen.getDisplayMatching(win.getBounds()).scaleFactor || 1;
}

function notify(text, kind = 'warn') {
  if (win && !win.isDestroyed()) win.webContents.send('app:notice', { kind, text });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1100, minHeight: 700,
    backgroundColor: '#0b1016',
    title: '麦可KTV',
    // 开发模式也要显示卡拉OK图标；打包后安装包/任务栏图标走 build/icon.ico
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    show: !SMOKE,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 开发页是 http://localhost:5173，封面/缓存是 file:// 本地图，
      // Chromium 默认会拦截跨协议本地资源，导致 dev 下唱片空白；仅开发模式放宽。
      webSecurity: !DEV,
    },
  });

  if (DEV) win.loadURL('http://localhost:5173');
  else win.loadFile(path.join(paths.webDistDir(), 'index.html'));

  win.on('closed', () => { win = null; });
  return win;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runProcess(command, args, opts = {}) {
  return new Promise((resolve) => {
    let out = '', err = '';
    const child = spawn(command, args, { windowsHide: true, ...opts });
    child.stdout?.on('data', (d) => { out += d.toString(); });
    child.stderr?.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => resolve({ ok: false, code: -1, out, err: err + e.message }));
    child.on('close', (code) => resolve({ ok: code === 0, code, out, err }));
  });
}

function separatorSetupScript() {
  return paths.P.packaged
    ? path.join(paths.P.appRoot, 'services', 'separator', 'setup-demucs.ps1')
    : path.join(REPO_ROOT, 'services', 'separator', 'setup-demucs.ps1');
}

/** 按设置构造 libVLC 启动参数。解码方式等属于 libvlc 级选项，只能在建实例时给。 */
function vlcArgsFromSettings() {
  const args = [];
  const st = state.getSettings();
  if (st.videoDecoder === 'software') args.push('--avcodec-hw=none');
  else if (st.videoDecoder === 'hardware') args.push('--avcodec-hw=any');
  if (st.networkCachingMs) args.push(`--network-caching=${st.networkCachingMs}`);
  return args;
}

/** 创建播放器并挂好事件。切换解码方式/播放内核时会再调一次。 */
function buildPlayer() {
  const st = state.getSettings();
  // 同一个 options 同时喂给两个内核：libVLC 认 vlcArgs，mpv 认 hwdec/networkCachingMs，
  // 各自忽略不认识的字段。
  const p = createPlayer({
    core: st.playbackCore,
    vlcArgs: vlcArgsFromSettings(),
    softwareDecode: st.videoDecoder === 'software',
    hwdec: st.videoDecoder === 'software' ? 'no' : (st.videoDecoder === 'hardware' ? 'auto-safe' : 'auto'),
    smoothPlayback: st.smoothPlayback !== false,
    networkCachingMs: st.networkCachingMs,
    volume: st.volume,
  });
  p.attachSurface(surface.handle());

  // 唱完由主进程自己接下一首，不需要通知渲染进程
  // ⚠️ 切原伴唱时我们也会 loadfile。如果目标片源比当前短（AI 分离出的伴奏实测
  // 比原片短 4~7 秒），mpv 会**立刻 EOF** —— 那不是"唱完了"，绝不能顺手切下一首。
  // 用户看到的现象就是"点一下伴唱，歌被切走了"。
  p.on('ended', () => {
    if (switchingSource) { endedDuringSwitch = true; return; }
    onSongFinished('ended');
  });
  p.on('status', (st) => supervisor && supervisor.onStatus({ ...st, songId: currentSong?.id || '' }));
  p.on('error', (st) => supervisor && supervisor.onFailure(st.reason || 'libvlc-error'));
  p.on('stalled', (st) => supervisor && supervisor.onFailure(st.reason || 'stalled'));
  return p;
}

/**
 * 重建播放器（切换硬解/软解、改网络缓冲时用）。
 * libvlc 的这些选项是实例级的，改不了现有实例，只能重建；
 * 重建后恢复到原来的播放位置，用户基本感知不到。
 */
async function recreatePlayer() {
  const old = player;
  let resumePath = null, resumeAt = 0, wasPlaying = false;
  try {
    const st = old.getStatus();
    resumePath = st.filePath; resumeAt = st.time; wasPlaying = st.playing;
  } catch { /* 旧实例已不可用 */ }

  player = buildPlayer();
  if (supervisor) supervisor.player = player;
  try { old.dispose(); } catch { /* 忽略 */ }

  if (resumePath) {
    try {
      player.load(resumePath, { accomp: currentSong?.accomp ?? 0, isStream: /^https?:/i.test(resumePath) });
      if (wasPlaying) player.play();
      if (resumeAt > 1000) {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline && player.currentTime() < 200) await sleep(200);
        player.seek(resumeAt);
      }
      // 播放器实例是新的，画面歌词要重新挂一次（老的跟着旧实例一起没了）
      if (currentSong && lyrics) {
        applyVideoLyricsFromCache(currentSong.id);
      }
    } catch (e) { console.warn('[player] 重建后恢复播放失败:', e.message); }
  }
  return true;
}

/**
 * 视频区双击全屏。
 *
 * 为什么不在 HTML 上直接监听：视频是原生 Win32 子窗口、盖在 HTML 之上，
 * 鼠标事件被它吃掉，渲染进程收不到。试过给子窗口加 WS_EX_TRANSPARENT，
 * 样式确实生效（exStyle=0x20）但对**子窗口的命中测试无效**，点击照样被吞。
 * 所以退一步：在主进程侧轮询光标+左键，检测到「视频区内的双击」就通知渲染进程。
 * 只在播放时跑，20ms 一次，两次系统调用，开销可忽略。
 */
let clickTimer = null;
function startClickWatcher() {
  if (clickTimer) return;
  let prevDown = false;
  let lastDownAt = 0;
  let lastX = 0, lastY = 0;
  let lastMoveX = -1, lastMoveY = -1;
  clickTimer = setInterval(() => {
    try {
      if (!surface || !win || win.isDestroyed()) return;
      // 设置/弹窗打开时原生视频窗口只是隐藏；此时绝不能再把设置页里的双击
      // 当成视频双击，否则会误进全屏并把界面锁死。
      if (typeof surface.isVisible === 'function' && !surface.isVisible()) return;
      const p = cursorPos();
      if (win.isFullScreen() && (Math.abs(p.x - lastMoveX) > 3 || Math.abs(p.y - lastMoveY) > 3)) {
        win.webContents.send('ui:activity');
        lastMoveX = p.x; lastMoveY = p.y;
      }
      const down = leftButtonDown();
      if (down && !prevDown) {
        const p = cursorPos();
        const r = windowRect(surface.handle());
        const inside = p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
        const now = Date.now();
        const near = Math.abs(p.x - lastX) < 40 && Math.abs(p.y - lastY) < 40;
        if (inside && near && now - lastDownAt < 450) {
          win.webContents.send('video:dblclick');
          lastDownAt = 0;   // 避免三击被当成两次双击
        } else {
          lastDownAt = now; lastX = p.x; lastY = p.y;
        }
      }
      prevDown = down;
    } catch { /* 窗口销毁中等情况忽略 */ }
  }, 50);
}

/**
 * 播放中断恢复时重新取流。
 * 在线曲目必须走在线平台解析（含跨平台兜底），不能落到 maidong 的
 * ktvApi.resolvePlayUrl —— 用户没配取流服务时会误报“没有可用的取流服务”。
 */
async function resolveSupervisorUrl(song) {
  if (song?.playSource === 'online' || song?.platform || song?.originPlatform) {
    const cached = findOnlineCache(song);
    if (cached) return { url: cached.path, isStream: false, online: true };
    const prepared = await resolveOnlineResourceCached(song, { announce: false });
    if (!prepared?.ok) throw new Error(prepared?.message || prepared?.error || '在线取流失败');
    return { ...(prepared.resolved || {}), isStream: true, online: true };
  }
  return ktvApi.resolvePlayUrl(song);
}

function startPlayer() {
  const parentHwnd = hwndFromBuffer(win.getNativeWindowHandle());
  surface = new VideoSurface(parentHwnd, { scaleFactor: currentScaleFactor() });
  win.on('resize', () => { if (surface) surface.scaleFactor = currentScaleFactor(); });

  // 先建监管器（buildPlayer 注册事件时会用到它），再建播放器
  supervisor = new PlaybackSupervisor({
    player: null,
    resolveUrl: (song) => resolveSupervisorUrl(song),
    notify: (n) => notify(n.text, n.kind === 'ok' ? 'ok' : 'warn'),
  });
  player = buildPlayer();
  supervisor.player = player;

  initDownloads();
  purgeLegacyQqFallbackCaches();
  migrateOnlineCacheNames().catch(() => {});
  applyVolumeFromSettings();
  startClickWatcher();
}

/** 初始化/重建缓存下载管理器（缓存路径变化时重建）。 */
function initDownloads() {
  const settings = state.getSettings();
  if (downloads) downloads.clearFinished?.();
  downloads = new DownloadManager({
    mediaRoot: VIDEO_ROOT,
    resolveUrl: (song) => ktvApi.resolvePlayUrl(song),
    currentFilename: () => (currentSong && currentSong.filename) || null,
    onProgress: (task) => pushDownload(task),
    maxBytesPerSecond: settings.cacheMaxBytesPerSecond,
    maxCacheBytes: settings.cacheMaxBytes,
    repairMode: settings.repairMode,
  }).init();
  downloads.pauseWhilePlaying = !!settings.cacheOnlyWhenIdle;
  downloads.isPlaying = () => !!(player && player.isPlayingNow());
}

/**
 * 变调：主机按键、手机端控制共用同一套逻辑。
 * - libVLC 不支持 rubberband，自动切到 mpv
 * - 相对调整在主进程算，避免前端拿到 250ms 前的旧 pitch 连点丢步
 * - 范围限制在 ±12 半音
 */
async function changePitch({ semitones, delta } = {}) {
  if (!player.supportsPitch || !player.supportsPitch()) {
    const st = state.getSettings();
    if (st.playbackCore !== 'mpv') {
      state.updateSettings({ playbackCore: 'mpv' });
      await recreatePlayer();
      notify('变调需要 mpv 内核，已自动切换', 'ok');
    }
    if (!player.supportsPitch || !player.supportsPitch()) return { ok: false, reason: 'core-not-support' };
  }
  const clampPitch = (v) => Math.max(-12, Math.min(12, Math.round(Number(v) || 0)));
  const next = delta === undefined ? clampPitch(semitones) : clampPitch(player.getPitch() + (Number(delta) || 0));
  player.setPitch(next);
  return { ok: true, pitch: player.getPitch() };
}

// ── 局域网手机点歌 ──────────────────────────────────────────
/**
 * 起一个 HTTP 服务给手机点歌用。端口被占用会自动往后试，
 * 所以实际端口以 lanServer.info() 为准。
 */
async function startLanServer() {
  if (lanServer && lanServer.running) return lanServer.info();
  const st = state.getSettings();
  if (st.lanEnabled === false) return { running: false, disabled: true };
  if (!lanServer) {
    lanServer = new LanServer({
      port: st.lanPort,
      status: () => {
        const queue = state.getQueue().filter((q) => q.status === 'waiting' || q.status === 'playing');
        const st2 = player.lastStatus() || player.getStatus();
        return {
          song: currentSong,
          playing: !!st2.playing,
          time: st2.time || 0,
          length: st2.length || 0,
          volume: st2.volume || 0,
          pitch: player.getPitch ? player.getPitch() : 0,
          pitchSupported: !!(player.supportsPitch && player.supportsPitch()),
          lyricOffsetMs: (() => {
            const st3 = state.getSettings();
            const id = currentSong?.id;
            const manual = id && st3.songLyricOffsets ? st3.songLyricOffsets[id] : undefined;
            return Number(manual ?? st3.lyricsOffsetMs ?? 0) || 0;
          })(),
          lyricMode: state.getSettings().lyricMode || 'auto',
          lyricColor: state.getSettings().lyricColor || '#27cca4',
          lyricNextColor: state.getSettings().lyricNextColor || '#96acce',
          hasNext: state.getQueue().some((q) => q.status === 'waiting'),
          queue: queue.map((q) => ({
            entryId: q.entryId, songId: q.songId, name: q.name, singer: q.singer, status: q.status,
          })),
        };
      },
      hot: async (opts) => (await waitCatalog()).hot(opts),
      search: async (opts) => (await waitCatalog()).search(opts),
      order: (songId, opts) => orderSongById(songId, opts),
      /**
       * 手机端播放控制。
       * 只放"点了不会出事"的动作：播放/暂停、切歌、音量、重唱。
       * 刻意**不提供**删除文件、改设置、退出应用这类能力。
       */
      control: async (action, value) => {
        try {
          if (action === 'toggle') { player.togglePlay(); return { ok: true, playing: player.isPlayingNow() }; }
          if (action === 'play') { player.play(); return { ok: true, playing: true }; }
          if (action === 'pause') { player.pause(); return { ok: true, playing: false }; }
          if (action === 'next') { await onSongFinished('skip'); return { ok: true }; }
          if (action === 'replay') { player.seek(0); return { ok: true }; }
          if (action === 'volume') {
            const v = Math.max(0, Math.min(150, Math.round(Number(value) || 0)));
            player.setVolume(v);
            state.updateSettings({ volume: player.getVolume() });
            return { ok: true, volume: player.getVolume() };
          }
          if (action === 'pitch') return changePitch({ semitones: value });
          if (action === 'pitchDelta') return changePitch({ delta: value });
          if (action === 'lyricMode') {
            const v = ['auto', 'word', 'line'].includes(String(value)) ? String(value) : 'auto';
            state.updateSettings({ lyricMode: v });
            return { ok: true, lyricMode: v };
          }
          if (action === 'lyricOffsetDelta' || action === 'lyricOffsetReset') {
            const st3 = state.getSettings();
            const id = currentSong?.id;
            if (!id) return { ok: false, error: '当前没有正在播放的歌曲' };
            const map = { ...(st3.songLyricOffsets || {}) };
            if (action === 'lyricOffsetReset') delete map[id];
            else map[id] = Math.max(-10000, Math.min(10000, Math.round(Number(map[id] || 0) + (Number(value) || 0))));
            state.updateSettings({ songLyricOffsets: map });
            return { ok: true, offset: Number(map[id] || 0) };
          }
          return { ok: false, error: '未知操作: ' + action };
        } catch (e) { return { ok: false, error: e.message }; }
      },
      removeEntry: async (entryId) => {
        const ok = state.removeFromQueue(entryId);
        if (ok && entryId === currentEntryId) await onSongFinished('removed');
        return ok;
      },
      topEntry: async (entryId) => !!state.moveToNext(entryId),
      lyrics: async (songId) => {
        const id = String(songId || '');
        if (!id || !lyrics) return { ok: false, error: '没有可用歌词' };
        let song = currentSong && currentSong.id === id ? currentSong : null;
        if (!song && catalog && catalog.ready) {
          try { song = await catalog.songById(id); } catch { /* 忽略 */ }
        }
        if (!song) return { ok: false, error: '找不到曲目' };
        let lrc = lyrics.readCache(id) || '';
        let words = lyrics.readWordsCache(id) || [];
        const meta = lyrics.readMeta(id) || {};
        if (!lrc) {
          const r = await lyrics.get(song);
          if (!r || !r.ok) return { ok: false, error: (r && r.error) || '暂无歌词' };
          lrc = r.lrc || '';
          words = r.words || [];
          meta.wordLevel = !!r.wordLevel;
          meta.source = r.source || '';
        }
        if (!lrc && !words.length) return { ok: false, error: '暂无歌词' };
        return { ok: true, songId: id, lrc, words, wordLevel: meta.wordLevel === true, source: meta.source || '' };
      },
    });
  }
  try {
    const info = await lanServer.start();
    console.log('[lan] 手机点歌已开启:', info.url);
    return info;
  } catch (e) {
    console.warn('[lan] 启动失败:', e.message);
    return { running: false, error: e.message };
  }
}

async function stopLanServer() {
  if (!lanServer) return { running: false };
  await lanServer.stop();
  return lanServer.info();
}

/** 设置里改端口/开关后调它：先停再按新配置起 */
async function restartLanServer() {
  await stopLanServer();
  lanServer = null;
  return startLanServer();
}

/** 取曲库服务；没就绪就抛可读错误（IPC 和局域网接口共用）。 */
function needCatalog() {
  if (!catalog || !catalog.ready) throw new Error('曲库服务未就绪');
  return catalog;
}

/** 启动曲库并记录 Promise，供 waitCatalog() 等待。 */
function startCatalog() {
  catalogStartPromise = catalog.start();
  catalogStartPromise.catch((err) => { console.error('[catalog] 启动失败:', err.message); });
  return catalogStartPromise;
}

/** 等曲库真正就绪再返回；启动失败时带出 lastError。 */
async function waitCatalog() {
  if (catalog?.ready) return catalog;
  if (catalogStartPromise) {
    try { await catalogStartPromise; } catch { /* 下面统一转成可读错误 */ }
  }
  if (catalog?.ready) return catalog;
  throw new Error(catalog?.lastError || '曲库服务未就绪');
}

/** 曲库来源是否为默认的 Muse 官方同步。 */
function isMuseCatalogSource(src) {
  return String(src || MUSE_CATALOG_SOURCE).trim() === MUSE_CATALOG_SOURCE;
}

/** 当前曲库目录（默认 resources/datalog，可在设置里用 catalogDir 覆盖）。 */
function currentCatalogDir(cfg = state.getSettings()) {
  return cfg.catalogDir || CATALOG_DIR;
}

/**
 * 通过 Muse 官方同步下载并安装曲库。
 * 下载/解压期间旧曲库仍可查询，只在替换 muse.db 前停掉曲库服务，完成后重新拉起。
 */
async function runMuseSync() {
  const cfg = state.getSettings();
  const dir = currentCatalogDir(cfg);
  const dbPath = path.join(dir, 'muse.db');
  let stopped = false;
  try {
    return await museSync.download({
      dbPath,
      onProgress: (pr) => {
        if (win && !win.isDestroyed()) win.webContents.send('catalog:progress', pr);
      },
      beforeInstall: async () => {
        if (catalog) {
          const child = catalog.child;
          catalog.stop();
          stopped = true;
          // 等曲库子进程真正退出，避免 Windows 上 muse.db 句柄还没释放导致替换失败
          if (child && child.exitCode === null && child.signalCode === null) {
            await new Promise((resolve) => {
              const timer = setTimeout(resolve, 1500);
              child.once('exit', () => { clearTimeout(timer); resolve(); });
            });
          } else {
            await new Promise((r) => setTimeout(r, 150));
          }
        }
      },
    });
  } finally {
    if (stopped) {
      catalog = new CatalogService(cfg.catalogDir ? { dbPath } : {});
      try { await startCatalog(); } catch (err) { console.error('[catalog] 重启失败:', err.message); }
    }
  }
}

/**
 * 启动后的 Muse 曲库自动同步（30 天时效）：
 * 本地曲库可用且已到同步时效时，后台检查远端版本，有更新才整库下载替换；
 * 失败时保留本地曲库，不阻塞启动。
 */
async function maybeAutoSyncMuseCatalog() {
  try {
    if (catalogUpdating) return;
    const cfg = state.getSettings();
    if (!isMuseCatalogSource(cfg.catalogSource) || cfg.sourceMode === 'online') return;
    const dir = currentCatalogDir(cfg);
    const dbPath = path.join(dir, 'muse.db');
    // 本地还没有曲库时交给界面上的“下载并安装曲库”按钮（同样走 Muse 同步）
    if (!fs.existsSync(dbPath)) return;
    if (!museSync.isSyncDue(dir)) {
      console.log(`[muse-sync] 曲库未到期（${museSync.syncStatusText(dir)}），跳过服务器同步`);
      return;
    }
    console.log(`[muse-sync] 已到 ${museSync.SYNC_TTL_DAYS} 天同步时效，检查远端版本…`);
    const remoteVersion = await museSync.fetchVersion();
    if (!remoteVersion) {
      console.warn('[muse-sync] 获取远端版本失败，继续使用本地曲库');
      return;
    }
    const localVersion = museSync.getLocalDbVersion(dir);
    if (remoteVersion === localVersion) {
      museSync.markSynced(dir);
      console.log('[muse-sync] 曲库已是最新版本');
      return;
    }
    if (catalogUpdating) return;
    catalogUpdating = true;
    try {
      notify('正在同步曲库…', 'ok');
      const r = await runMuseSync();
      notify(`曲库已同步到 ${r.version}`, 'ok');
    } catch (e) {
      console.error('[muse-sync] 自动同步失败:', e.message);
      notify('曲库更新失败，已使用本地曲库', 'warn');
    } finally {
      catalogUpdating = false;
    }
  } catch (e) {
    console.error('[muse-sync] 自动同步异常:', e.message);
  }
}

/**
 * 把逐字歌词编成 ASS 卡拉OK字幕，挂到视频画面上。
 *
 * 为什么要生成文件：mpv 的 OSD 不解析 ASS 覆盖码（见 docs/19），
 * 但 ASS **字幕**原生支持 \k 卡拉OK标签，播放器会自己逐字扫色。
 * 没有逐字数据 / 内核不支持 / 用户关了画面歌词时，回退到逐行 OSD。
 */
let assLyricsActive = false;   // 当前是否挂着逐字 ASS 字幕（决定 OSD 要不要让位）

function hexToRgb(hex, fallback) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : fallback;
}

function applyVideoLyrics(songId, words, lrc, wordLevel) {
  if (!player || !lyrics) return;
  const st = (state && state.getSettings()) || {};
  const on = st.lyricsOnVideo !== false;
  const mode = st.lyricMode || 'auto';
  // auto：只有平台真给了逐字时间轴才用逐字；line：强制逐行；
  // word：强制逐字（没有逐字数据时仍回退逐行）。两条路都编成 ASS，
  // 这样"居中 + 滚动"对两种歌词都生效。
  const useWords = Array.isArray(words) && words.length
    && mode !== 'line' && (mode === 'word' || wordLevel === true);
  let lines = useWords ? words : parseLrc(lrc);
  // 每首歌可以有自己的偏移（兜底音源版本不同）；没有则沿用全局设置
  const perSong = st.songLyricOffsets || {};
  const autoMap = st.autoLyricOffsets || {};
  const own = perSong[songId] !== undefined ? perSong[songId] : autoMap[songId];
  const offset = own !== undefined ? (Number(own) || 0) : (Number(st.lyricsOffsetMs) || 0);
  if (offset && lines.length) {
    lines = lines.map((line) => ({
      ...line,
      time: Math.max(0, Number(line.time || 0) + offset),
      words: Array.isArray(line.words)
        ? line.words.map((w) => ({ ...w, t: Math.max(0, Number(w.t || 0) + offset) }))
        : line.words,
    }));
  }
  // 纯在线模式不写 ASS（ASS 必须先落盘）；底部歌词条仍可用
  const usable = on && !st.pureOnline && lines.length > 0 && player.supportsAssLyrics?.();
  if (!usable) {
    assLyricsActive = false;
    try { player.setSubtitleFile?.(null); } catch { /* 忽略 */ }
    return;
  }
  try {
    const sung = hexToRgb(st.lyricColor, [39, 204, 164]);
    const next = hexToRgb(st.lyricNextColor, [150, 172, 196]);
    const file = writeAssFile(path.join(paths.P.dataRoot, 'lyrics'), lyrics.displayKey(songId), lines, {
      position: st.lyricsPos === 'bottom' ? 'bottom' : 'center',
      slideMs: st.lyricsScroll === false ? 0 : undefined,
      sungColor: sung,
      nextColor: next,
      fontScale: Number(st.mvLyricFontScale) || 1,
      layout: st.mvLyricLayout,
    });
    if (!file) { assLyricsActive = false; return; }
    player.setSubtitleFile(file);
    assLyricsActive = true;
    // 让 OSD 那条让位，否则和 ASS 字幕重叠成两行
    try { player.setVideoText(''); } catch { /* 忽略 */ }
  } catch (e) {
    assLyricsActive = false;
    console.warn('[lyrics] 生成 ASS 字幕失败:', e.message);
  }
}

/** 从歌词缓存重新挂载画面歌词（重建播放器 / 改设置时用） */
function applyVideoLyricsFromCache(songId) {
  if (!lyrics || !songId) return;
  if (currentSong && String(currentSong.id) === String(songId)) lyrics.remember(currentSong);
  const meta = lyrics.readMeta(songId) || {};
  applyVideoLyrics(songId, lyrics.readWordsCache(songId), lyrics.readCache(songId), meta.wordLevel === true);
}

function applyVolumeFromSettings() {
  try {
    const s = state.getSettings();
    if (typeof s.volume === 'number') player.setVolume(s.volume);
  } catch { /* 状态未就绪 */ }
}

/** 下载进度节流后推给界面（每个任务最多 2 次/秒）。 */
const lastPush = new Map();
function pushDownload(task) {
  if (!win || win.isDestroyed()) return;
  const now = Date.now();
  const prev = lastPush.get(task.filename) || 0;
  const finished = task.state === 'done' || task.state === 'failed';
  if (!finished && now - prev < 500) return;
  // 下载完一首就看看队列里有没有需要提前分离的（预分离只对本地文件做）
  if (task.state === 'done') {
    invalidateCacheStats();
    setTimeout(() => { preseparateQueue().catch(() => {}); }, 500);
  }
  lastPush.set(task.filename, now);
  try {
    win.webContents.send('downloads:progress', {
      filename: task.filename, name: task.name, state: task.state,
      received: task.received, total: task.total, error: task.error,
    });
  } catch { /* 销毁中 */ }
}

// ─────────────────────── 播放流程 ───────────────────────

async function songFromEntry(entry) {
  try {
    if (catalog && catalog.ready) {
      const s = await catalog.songById(entry.songId);
      if (s) return s;
    }
  } catch { /* 曲库不可用时退回条目里的快照 */ }
  return {
    id: entry.songId, name: entry.name, singer: entry.singer, lang: entry.lang,
    filename: entry.filename, accomp: entry.accomp,
    playSource: entry.playSource, platform: entry.platform, platformId: entry.platformId, mvId: entry.mvId,
    originPlatform: entry.originPlatform || '', originId: entry.originId || '',
    lyricUrl: entry.lyricUrl || '', requiresVip: entry.requiresVip === true,
    playMode: entry.playMode || (entry.mvId ? 'mv' : 'audio'),
    cover: entry.cover, coverRemote: entry.coverRemote || '', duration: entry.duration, artist: entry.artist, title: entry.title,
    online: entry.online,
  };
}

/**
 * 片源就绪后的收尾：登记原片源、查已有伴奏、按需自动分离。
 * @param {object} song
 * @param {string} source   实际播放的地址（本地路径或 URL）
 * @param {boolean} isStream
 */
/** 封面文件要与缓存媒体文件同名：`歌名 - 歌手.mp3` → `歌名 - 歌手.jpg`；曲库文件用原文件名 */
function coverFileBaseFor(song) {
  if (!song) return '';
  if (song.filename) return path.basename(String(song.filename)).replace(/\.[^.]+$/, '');
  try {
    const cached = findOnlineCache(song);
    if (cached?.path) return path.basename(cached.path).replace(/\.[^.]+$/, '');
  } catch { /* 忽略 */ }
  return onlineCacheDisplayBase(song);
}

/** 是否禁用跨平台换源（QQ 版权曲偷偷换酷我、MV 换网易云等） */
function fallbacksDisabled() { return !!state?.getSettings?.().disableFallback; }

/** 纯在线模式：歌词/封面只在内存里流转，不落盘；媒体本身由 cacheAudio/cacheVideo 控制 */
function applyPureOnlineSettings() {
  const on = !!state?.getSettings?.().pureOnline;
  lyrics?.setMemoryOnly?.(on);
  covers?.setMemoryOnly?.(on);
}

/** 启动时把旧版按哈希命名的封面迁移成与已缓存媒体文件同名 */
function migrateLegacyCoverNames() {
  if (!covers) return;
  const stems = new Map();
  for (const root of mediaRoots()) {
    try {
      for (const name of fs.readdirSync(root)) {
        if (!name.endsWith('.json')) continue;
        const media = path.join(root, name.slice(0, -5));
        const meta = readOnlineCacheMeta(media);
        if (meta?.songId) stems.set(String(meta.songId), path.basename(media).replace(/\.[^.]+$/, ''));
      }
    } catch { /* 目录不存在 */ }
  }
  let moved = 0;
  for (const [id, stem] of stems) moved += covers.migrateToStem(id, stem);
  if (moved) covers.save().catch(() => {});
}

/** 在线曲目没带封面时，按选曲平台+平台 id 精确补封面，不让封面服务按歌名猜到别的封面 */
async function fetchOnlineCoverForSong(song) {
  if (!song?.platform || !song.platformId) return '';
  const kw = [song.title || song.name || '', song.artist || song.singer || ''].filter(Boolean).join(' ');
  if (!kw) return '';
  try {
    const cookie = platformAuth ? await platformAuth.getCookieHeader(song.platform) : '';
    const r = await onlinePlatforms.searchPlatform(song.platform, kw, { page: 1, pageSize: 20 }, { cookie });
    if (!r?.ok || !r.songs?.length) return '';
    const hit = r.songs.find((s) => String(s.id) === String(song.platformId))
      || r.songs.find((s) => String(s.title || '').replace(/\s*[（(].*$/, '') === String(song.title || song.name || '').replace(/\s*[（(].*$/, ''));
    return hit?.cover || '';
  } catch { return ''; }
}

/** 取当前曲目的最佳封面：封面服务已落盘就直接用本地文件，避免先显示远程图再闪一下 */
function bestCoverFor(song) {
  if (!song) return '';
  if (!covers) return song.cover || '';
  // 在线曲目按「选曲平台」展示封面：兜底到 B站/酷我时，不能用兜底媒体文件名去取封面，
  // 否则会把 B站视频封面当成 QQ/网易云的专辑封面。
  const isOnline = song.playSource === 'online' || song.online === true;
  const explicit = song.coverRemote || song.cover || '';
  const fileBase = isOnline ? onlineCacheDisplayBase(song) : coverFileBaseFor(song);
  // 在线曲目没有明确封面时，禁止封面服务按歌名/歌手猜（会猜到其他版本/其他平台）。
  // 只按 id 命中已经落盘的缓存；没有就留空，由 fetchOnlineCoverForSong 精确补。
  return covers.lookup([{
    id: song.id,
    name: isOnline && !explicit ? '' : (song.name || song.title || ''),
    singer: isOnline && !explicit ? '' : (song.singer || song.artist || ''),
    cover: explicit,
    fileBase,
  }], true)?.[song.id] || explicit || '';
}

/** 当前曲目没有封面时，按歌名/歌手（或在线结果自带的 cover）补一张 */
function ensureSongCover(song) {
  if (!song || !covers) return;
  // 自带 cover 的在线曲目也走一遍：封面服务会把远程图落到本地，避免防盗链失效
  const cover = bestCoverFor(song);  // 正在播的曲目优先落盘，别排在列表几十张封面后面
  if (cover && currentSong?.id === song.id && cover !== currentSong.cover) {
    currentSong = { ...currentSong, cover };
    try { supervisor.setSong(currentSong); } catch { /* 忽略 */ }
    pushStatus();
  }
}

let lastAutoLyricSongId = '';
/** 点歌后主动取歌词：MV/音频都要挂画面字幕，不能等用户开底部歌词条 */
function ensureLyricsForSong(song) {
  if (!lyrics || !song?.id || song.id === lastAutoLyricSongId) return;
  lastAutoLyricSongId = song.id;
  lyrics.get(song).then((r) => {
    if (r?.ok && currentSong?.id === song.id) {
      applyVideoLyrics(song.id, r.words, r.lrc, r.wordLevel);
    }
  }).catch(() => { /* 取歌词失败不挡播放 */ });
}

function afterSourceReady(song, source, isStream) {
  originalSource = source;
  usingAccompaniment = false;
  accompanimentSource = null;
  ensureSongCover(song);
  ensureLyricsForSong(song);

  // 在线流要等缓存到本地后才能分离（分离器只认本地文件）
  if (isStream) return;

  const st = state.getSettings();

  // 已经有分离结果就直接用
  if (separator.hasAccompaniment(source)) {
    accompanimentSource = separator.accompanimentPath(source);
    // 挂成外挂音轨（不选中）。之后切原伴唱就是热切换 aid ——
    // 不换文件、不 seek，坏时间戳的 .ts 也不会被 seek 带偏。
    if (typeof player.attachAccompaniment === 'function') {
      player.attachAccompaniment(accompanimentSource).catch(() => false);
    }
    notify("已就绪：这首可以切「伴唱」（使用已分离的伴奏）", "ok");
    // ⚠️ 已有的伴奏可能是老版本产出的残次品：AI 分离那条路会把 MV 的结尾切掉几秒，
    // 切到伴唱时 mpv 立刻 EOF，被上层当成"唱完了"直接切歌。
    // 所以后台核验一次时长；合格的话 needsSeparate 立刻返回 false，不会打扰用户。
    if (st.separationMode && st.separationMode !== 'off') autoSeparate(source, song);
    return;
  }

  if (!st.separationMode || st.separationMode === 'off') return;

  // AI 分离默认不自动跑：播放后由界面弹窗让用户选择「是否 AI 分离」以及模型。
  // 即时分离（instant）仍然自动；想恢复全自动 AI 可在设置里把「点歌后」改成自动。
  if (st.separationMode === 'plugin' && st.askBeforeSeparate !== false) return;

  // 后台自动分离，不阻塞播放
  autoSeparate(source, song);
}

/** 后台分离当前曲目的伴奏；完成后再允许切「伴唱」。 */
async function autoSeparate(source, song) {
  // ⚠️ 分离必须**串行**。
  // 原来的判断是「同一首不重复触发」，但换一首歌就会再起一个 demucs ——
  // 两个 demucs 各跑满所有核心，正在播的视频直接被饿死。
  if (separatingFor) {
    if (separatingFor !== source) separatePending = { source, song };
    return;
  }
  // 先问清楚到底要不要做：文件是好的时候直接返回，别每次都弹"正在后台分离"
  let need = true;
  try { need = await separator.needsSeparate(source); } catch { /* 判不了就当需要 */ }
  if (!need) {
    accompanimentSource = separator.accompanimentPath(source);
    return;
  }
  separatingFor = source;
  try {
    const st = state.getSettings();
    notify(`正在后台分离《${song?.name || ""}》的伴奏…`, "ok");
    const r = await separator.separate(source, {
      mode: st.separationMode,
      pluginPath: st.separatorPluginPath,
      device: st.separatorDevice,
      model: st.separatorModel,
    });
    // 期间可能已经切歌，别把旧结果挂到新歌上
    if (originalSource !== source) return;
    if (r.ok) {
      accompanimentSource = r.output;
      // 用户分离期间已经切到「伴唱」：分离完成后直接热切到高质量伴奏
      if (player.getVocalMode?.() === 'accompaniment') {
        tryHotSwitchVocal('accompaniment').catch(() => {});
      }
      notify("伴奏分离完成，可切到「伴唱」", "ok");
    } else {
      notify(`伴奏分离失败：${r.error}`, "warn");
    }
  } finally {
    if (separatingFor === source) separatingFor = null;
    // 跑完再看有没有排队的。只在它**还是当前在播的片源**时才跑：
    // 用户连按切歌时，前面几首已经不唱了，没必要把它们的伴奏也算一遍（每首好几分钟）。
    const next = separatePending;
    separatePending = null;
    if (next && next.source === originalSource) autoSeparate(next.source, next.song);
  }
}

/**
 * 原伴唱**热切换**：把分离出来的伴奏当外挂音轨挂上，然后切 aid。
 *
 * ⚠️ 为什么不换文件：maidong 的 `.ts` 时间戳是坏的，**seek 会偏几秒**
 * （实测 seek 60s 落到 66.4s、seek 120s 落到 121.7s，重封装也修不好）。
 * 老做法"换文件 + seek 回原位置"于是每次切原伴唱都会把音频**快进**过去，
 * 还带一两秒静音。挂成外挂音轨后切 aid 是热切换：不 seek、不断音、位置不动。
 *
 * @returns {Promise<boolean>} true = 已经切好了；false = 需要回退到"换文件"
 */
async function tryHotSwitchVocal(mode) {
  if (!player || typeof player.attachAccompaniment !== 'function' || !accompanimentSource) return false;
  try {
    if (!player.hasAccompanimentTrack?.()) await player.attachAccompaniment(accompanimentSource);
    if (!player.hasAccompanimentTrack?.()) return false;
    player.setVocalMode(mode);
    usingAccompaniment = mode === 'accompaniment';
    return true;
  } catch { return false; }
}
/** 切换到指定片源并把播放位置接上（老路径，libVLC 回退用）。 */
async function switchSource(target, asAccompaniment) {
  const pos = player.currentTime();
  const wasPlaying = player.isPlayingNow();
  usingAccompaniment = asAccompaniment;
  switchingSource = true;
  endedDuringSwitch = false;
  try {
    player.load(target, {
      accomp: currentSong?.accomp ?? 0,
      isStream: /^https?:/i.test(target),
      // 目标是我们自己分离出来的伴奏文件时，强制立体声
      separatedAccompaniment: !!asAccompaniment && target === accompanimentSource,
      // 同一首歌换文件：画面歌词要留着，别被 loadfile 清掉
      keepSubtitles: true,
    });
    if (wasPlaying) player.play();
    if (pos > 1000) {
      // ⚠️ 必须等新片源**真正就绪**再 seek。
      // load() 之后播放器报的 time-pos 还是上一首的值，老代码的
      // "等 currentTime > 200"会立刻通过，seek 落在正在被替换的旧播放项上 ——
      // 用户看到的是"点伴唱之后从头开始播"。
      if (typeof player.waitForLoaded === 'function') await player.waitForLoaded(15000);
      else {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline && player.currentTime() < 200) await sleep(200);
      }
      // ⚠️ 目标片源可能比当前这首短。直接 seek 到超过时长的地方，mpv 会立刻 EOF，
      // 上层收到 ended 就把歌切走了（"点伴唱怎么给我切歌了"）。
      // 所以按目标时长夹一下，最多只丢最后半秒。
      let dur = 0;
      try { dur = Number(player.getStatus().duration) || 0; } catch { /* 忽略 */ }
      player.seek(Math.max(0, dur > 1000 ? Math.min(pos, dur - 500) : pos));
    }
    return true;
  } finally {
    switchingSource = false;
    // 切换期间吞掉的 EOF 要复核：真唱完了就补一次收尾，别让队列卡死
    if (endedDuringSwitch) {
      endedDuringSwitch = false;
      let ended = false;
      try { ended = player.getStatus().stateName === 'Ended'; } catch { /* 忽略 */ }
      if (ended) onSongFinished('ended');
    }
  }
}

/** 解析片源并播放：本地文件 -> 在线取流 -> 可读错误。 */
/**
 * maidong 的片源（muse 曲库里的 .ts）必须**下载 + 解密**之后才能播。
 * 在线源（网易云/酷我的 mp4/m4a）不受影响。
 */
function needsDecryptBeforePlay(song) {
  const name = String((song && song.filename) || '');
  if (!/\.ts$/i.test(name)) return false;
  // 曲库来的（source=muse）都是 maidong 的加密片源；本地导入的 .ts 走 ensureDecrypted 兜底
  return true;
}

/**
 * 播放本地文件前确保它是**明文 TS**。
 *
 * 三种情况：
 *   1. 有「已解密」标记 → 直接放行；
 *   2. 是迅雷加密文件 → 就地解密并打标记；
 *   3. **没标记、又不是加密文件** → 可疑。
 *      早期版本会把加密 TS 直接丢给 ffmpeg 重封装：容器变合法了（每 188 字节都是 0x47），
 *      但内容是密文 —— 解码错误、画面大片马赛克，而且光看文件头**分不出来**。
 *      这种情况返回 suspect，让上层重新下载。
 *
 * @returns {Promise<{ok:boolean, decrypted?:boolean, suspect?:boolean, error?:string}>}
 */
async function ensureDecrypted(filePath) {
  try {
    if (!/\.ts$/i.test(filePath)) return { ok: true };
    if (isPlainMarked(filePath)) return { ok: true };
    if (!isEncrypted(filePath)) return { ok: true, suspect: true };
    notify('正在解密片源…', 'ok');
    const r = await decryptInPlace(filePath);
    if (r.ok) {
      markPlain(filePath);
      clearMarks(filePath);            // 内容变了，旧的"已修复"标记不再适用
      if (r.decrypted) console.log('[player] 片源已解密:', path.basename(filePath));
      return { ok: true, decrypted: !!r.decrypted };
    }
    notify('片源解密失败：' + r.error, 'warn');
    return { ok: false, error: r.error };
  } catch (e) {
    console.warn('[player] 解密检查失败:', e.message);
    return { ok: false, error: e.message };
  }
}
function normalizeOnlineSong(item) {
  const id = String(item.id || '').startsWith('online:')
    ? String(item.id)
    : `online:${item.platform}:${item.id}`;
  const mode = item.playMode === 'mv' || item.playMode === 'audio' ? item.playMode : '';
  const mvId = mode === 'audio' ? null : (item.mvId || (mode === 'mv' ? item.id : null) || null);
  return {
    id,
    name: item.title || item.name || '在线歌曲',
    title: item.title || item.name || '在线歌曲',
    singer: item.artist || item.singer || '',
    artist: item.artist || item.singer || '',
    lang: item.lang || '',
    filename: null,
    accomp: 0,
    playSource: 'online',
    platform: item.platform,
    platformId: item.id,
    originPlatform: item.originPlatform || '',
    originId: item.originId ? String(item.originId) : '',
    mvId,
    playMode: mode || (mvId ? 'mv' : 'audio'),
    requiresVip: item.requiresVip === true,
    cover: item.cover || '',
    lyricUrl: item.lyricUrl || '',
    duration: Number(item.duration || 0),
    online: true,
  };
}

function normalizeOnlineTitle(text) {
  return String(text || '').toLowerCase().replace(/[\s()[\]【】（）_-]/g, '');
}

function safeOnlineId(value) {
  return String(value || 'song').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120);
}

/** 去掉曲库歌名里的 (HD)/(B)/(B)(HD) 这类版本后缀，方便和在线源标题比对。 */
function catalogBaseTitle(name) {
  let s = String(name || '').trim();
  let prev;
  do {
    prev = s;
    s = s.replace(/\s*[（(][^()（）]*[)）]\s*$/, '').trim();
  } while (s && s !== prev);
  return s || String(name || '').trim();
}

function singerTokens(singer) {
  return String(singer || '').split(/[、,，&/／\s]+/).map((x) => x.trim()).filter(Boolean);
}

function titleKey(s) {
  return catalogBaseTitle(s).toLowerCase().replace(/[\s·.,，。!！?？'"“”\-_]/g, '');
}

function artistKey(s) {
  return String(s || '').toLowerCase().replace(/[\s·.,，。&/／、'"“”\-_]/g, '');
}

/** 在线结果里明显的翻唱/伴奏/片段/DJ 版本不当作原曲匹配。 */
function isBadOnlineTitle(text) {
  return /cover|翻唱|伴奏|dj|片段|纯音乐|钢琴|演奏|铃声|remix|串烧|live|现场|版/i.test(String(text || ''));
}

/**
 * 把曲库歌曲（歌名 + 歌手）和在线搜索结果做严格匹配：
 * 标题必须一致（忽略括号后缀），且歌手必须命中，宁可不匹配也不播错歌。
 */
function matchOnlineCandidate(catalogSong, candidates) {
  const wantTitle = titleKey(catalogSong.name);
  const singers = singerTokens(catalogSong.singer);
  if (!wantTitle || !singers.length) return null;
  const scored = [];
  for (const c of candidates || []) {
    const t = titleKey(c.title || c.name);
    const a = artistKey(c.artist);
    const titleExact = t === wantTitle;
    const titleLoose = !titleExact && (t.includes(wantTitle) || wantTitle.includes(t))
      && Math.abs(t.length - wantTitle.length) <= 4;
    if (!titleExact && !titleLoose) continue;
    const artistHit = singers.some((sn) => {
      const k = artistKey(sn);
      return !!k && (a.includes(k) || k.includes(a));
    });
    if (!artistHit) continue;
    let score = (titleExact ? 60 : 35) + 30 + (c.mvId ? 5 : 0);
    if (isBadOnlineTitle((c.title || '') + ' ' + (c.artist || ''))) score -= 50;
    scored.push({ score, c });
  }
  scored.sort((x, y) => y.score - x.score);
  return scored.length && scored[0].score >= 70 ? scored[0].c : null;
}

/**
 * 曲库歌曲的在线兜底：未配置麦动取流服务时，用已登录的网易云 / 酷我按
 * 「歌名 + 歌手」严格匹配播放（优先网易云 MV，其次酷我音频）。
 * 匹配不到就给出可操作的提示，而不是只抛一句技术错误。
 */
/** 曲库歌曲没有取流服务时，找一条严格匹配的在线候选（播放和预下载共用同一套匹配） */
const catalogCandidateCache = new Map(); // songId -> { hit, at }

async function findCatalogOnlineCandidate(song) {
  const key = String(song?.id || song?.songId || '');
  const cached = catalogCandidateCache.get(key);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.hit;

  const baseTitle = catalogBaseTitle(song.name);
  const singer = singerTokens(song.singer)[0] || song.singer || '';
  const keyword = [baseTitle, singer].filter(Boolean).join(' ');
  let lastReason = '';
  const probe = async (picked, source) => {
    if (!picked) return null;
    const r = await resolveOnlineResourceCached(picked, { announce: false });
    if (r.ok) return { picked, source };
    lastReason = r.message || r.error || lastReason;
    return null;
  };

  let hit = null;
  // 1) 网易云：有 MV 优先 MV；没 MV 但已登录时取原唱音频
  try {
    const cookie = platformAuth ? await platformAuth.getCookieHeader('netease') : '';
    const ctx = { cookie, disableFallback: fallbacksDisabled(), preferHighBitrate: !!state.getSettings().preferHighBitrate };
    const res = await onlinePlatforms.searchPlatform('netease', keyword, { page: 1, pageSize: 10, onlyMv: false }, ctx);
    const match = res.ok ? matchOnlineCandidate(song, res.songs) : null;
    if (match && (match.mvId || cookie)) {
      hit = await probe(normalizeOnlineSong({
        platform: 'netease', id: match.id, mvId: match.mvId || null,
        title: match.title, artist: match.artist, cover: match.cover, duration: match.duration,
      }), match.mvId ? 'netease-mv' : 'netease-audio');
    }
  } catch (e) { console.warn('[fallback] 网易云匹配失败:', e.message); }

  // 2) 酷我：公开音频直链；严格匹配排除翻唱/片段
  if (!hit) {
    try {
      const res = await onlinePlatforms.searchPlatform('kuwo', keyword, { page: 1, pageSize: 10, onlyMv: false }, { disableFallback: fallbacksDisabled(), preferHighBitrate: !!state.getSettings().preferHighBitrate });
      const match = res.ok ? matchOnlineCandidate(song, res.songs) : null;
      if (match) {
        hit = await probe(normalizeOnlineSong({
          platform: 'kuwo', id: match.id, title: match.title, artist: match.artist, duration: match.duration,
        }), 'kuwo-audio');
      }
    } catch (e) { console.warn('[fallback] 酷我匹配失败:', e.message); }
  }

  // 3) QQ音乐：需要登录，版权曲还需会员
  if (!hit) {
    try {
      const cookie = platformAuth ? await platformAuth.getCookieHeader('qq') : '';
      if (cookie) {
        const ctx = { cookie, disableFallback: fallbacksDisabled(), preferHighBitrate: !!state.getSettings().preferHighBitrate };
        const res = await onlinePlatforms.searchPlatform('qq', keyword, { page: 1, pageSize: 10, onlyMv: false }, ctx);
        const match = res.ok ? matchOnlineCandidate(song, res.songs) : null;
        if (match) {
          hit = await probe(normalizeOnlineSong({
            platform: 'qq', id: match.id, mvId: match.mvId || null,
            title: match.title, artist: match.artist, cover: match.cover, duration: match.duration,
          }), 'qq');
        }
      }
    } catch (e) { console.warn('[fallback] QQ音乐匹配失败:', e.message); }
  }

  const result = hit || { lastReason };
  if (key) catalogCandidateCache.set(key, { hit: result, at: Date.now() });
  return result;
}

async function playCatalogSongViaOnline(song) {
  if (fallbacksDisabled()) {
    return {
      ok: false, reason: 'FALLBACK_DISABLED', song,
      message: `《${song.name}》无法播放：未配置麦动取流服务，且已禁用跨平台兜底。请配置取流服务或到「在线源」里选对应平台播放。`,
    };
  }
  const hit = await findCatalogOnlineCandidate(song);
  if (!hit?.picked) {
    currentSong = null;
    return {
      ok: false,
      reason: 'NO_PROVIDER',
      song,
      message: `《${song.name}》无法播放：未配置麦动取流服务，在线源也没有匹配到可播放的原曲`
        + (hit?.lastReason ? `（${hit.lastReason}）` : '') + '。可在 resources/config/providers.json 配置取流凭证，或切到「在线源」模式搜索播放。',
    };
  }
  const r = await resolveOnlineAndPlay(hit.picked);
  if (r.ok) {
    const label = { 'netease-mv': '网易云 MV', 'netease-audio': '网易云原唱音频', 'kuwo-audio': '酷我音频', qq: 'QQ音乐 原唱' }[hit.source] || hit.source;
    notify(`《${song.name}》未配置取流服务，已匹配${label}播放`, 'ok');
    return { ...r, fallback: hit.source };
  }
  currentSong = null;
  return r;
}

function onlineCacheCandidates(song) {
  const base = `online-${safeOnlineId(song.platform)}-${safeOnlineId(song.platformId || song.id)}`;
  return [
    { kind: 'mv', path: path.join(VIDEO_ROOT, base + '-mv.mp4') },
    { kind: 'audio', path: path.join(AUDIO_ROOT, base + '-audio.mp3') },
    { kind: 'audio', path: path.join(AUDIO_ROOT, base + '-audio.m4a') },
  ];
}

function isHlsUrl(url) {
  try { return /\.m3u8$/i.test(new URL(url).pathname); } catch { return /\.m3u8(?:\?|$)/i.test(String(url || '')); }
}

function onlineCacheMetaPath(filePath) { return filePath + '.json'; }

function readMediaMetaSafe(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath + '.json', 'utf8')); } catch { return null; }
}

/** 音高缓存目录：<dataRoot>/lyrics/pitch */
function pitchCacheDir() { return path.join(paths.P.dataRoot, 'lyrics', 'pitch'); }

/** 按 songId 删除音高缓存文件（与歌词缓存同生命周期） */
function deletePitchForIds(ids) {
  let removed = 0;
  const seen = new Set();
  for (const raw of ids || []) {
    const id = String(raw || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    // 该曲目正在后台分析：先停掉，避免分析完又把缓存写回来
    if (pitchJob && pitchJob.songId === id) {
      try { pitchJob.child?.kill(); } catch { /* 忽略 */ }
      pitchJob = null;
    }
    try {
      const p = pitchService.cachePath(paths.P.dataRoot, id);
      if (fs.existsSync(p)) { fs.rmSync(p, { force: true }); removed += 1; }
      try { fs.rmSync(p + '.tmp', { force: true }); } catch { /* 忽略 */ }
    } catch { /* 忽略 */ }
  }
  return removed;
}

/** 删除媒体文件时同步清掉它的音高缓存：在线歌曲按 sidecar 的 songId，本地曲目按文件路径稳定 id */
function deletePitchForMedia(filePath, meta = null) {
  const m = meta || readMediaMetaSafe(filePath);
  const ids = [];
  if (m?.songId) ids.push(m.songId);
  try { if (filePath) ids.push(stableId(path.resolve(String(filePath)))); } catch { /* 忽略 */ }
  return deletePitchForIds(ids);
}

/** 清空全部音高缓存（清除缓存 / 清空歌词缓存时调用） */
function clearAllPitchCache() {
  const dir = pitchCacheDir();
  let removed = 0;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    try { fs.rmSync(path.join(dir, name), { force: true }); removed += 1; } catch { /* 忽略 */ }
  }
  return removed;
}

/** 删除媒体文件时同步清掉它对应的歌词缓存与音高缓存 */
function deleteLyricsForMedia(filePath, meta = null) {
  if (!lyrics) return 0;
  const m = meta || readMediaMetaSafe(filePath);
  const stem = path.basename(String(filePath || '')).replace(/\.[^.]+$/, '');
  const targets = new Set();
  if (m?.songId) targets.add(m.songId);
  if (m?.title) targets.add({ id: m.songId || stem, title: m.title, artist: m.artist || m.singer || '' });
  if (stem) targets.add(stem);
  let removed = 0;
  for (const t of targets) {
    try { removed += Number(lyrics.deleteCache(t)?.removed || 0); } catch { /* 单个失败不影响删除 */ }
  }
  try { deletePitchForMedia(filePath, m); } catch { /* 音高缓存清理失败不影响主流程 */ }
  return removed;
}

function readOnlineCacheMeta(filePath) {
  try { return JSON.parse(fs.readFileSync(onlineCacheMetaPath(filePath), 'utf8')); } catch { return null; }
}

function parseMediaQualityFromStderr(err) {
  let video = '';
  const vm = String(err || '').match(/Video:.*?(\d{3,4})x(\d{3,4})/);
  if (vm) {
    const h = Number(vm[2]);
    video = h >= 2000 ? '4K' : h >= 1000 ? '1080P' : h >= 700 ? '720P' : h >= 460 ? '480P' : '360P';
  }
  let audio = '';
  const al = (String(err || '').split('\n').find((l) => /Stream.*Audio:/.test(l)) || '');
  const codec = (/Audio:\s*([a-z0-9_]+)/i.exec(al) || [])[1] || '';
  const kbps = (/,\s*(\d+)\s*kb\/s/i.exec(al) || [])[1];
  if (/flac/i.test(codec)) audio = /s32|24\s*bit/i.test(al) ? 'FLAC 24bit（Hi-Res）' : 'FLAC（Hi-Res）';
  else if (/aac/i.test(codec)) audio = kbps ? `AAC ${kbps}kbps` : 'AAC';
  else if (/mp3/i.test(codec)) audio = kbps ? `MP3 ${kbps}kbps` : 'MP3';
  else if (codec) audio = kbps ? `${codec.toUpperCase()} ${kbps}kbps` : codec.toUpperCase();
  return { video, audio };
}

/** 用 ffmpeg -i 探测缓存文件的真实视频清晰度与音频编码/码率 */
function probeMediaQuality(file) {
  return new Promise((resolve) => {
    try {
      const ff = separator.resolveFfmpeg();
      const p = spawn(ff, ['-hide_banner', '-i', file], { windowsHide: true });
      let err = '';
      p.stderr.on('data', (d) => { err += d.toString(); if (err.length > 200000) err = err.slice(-200000); });
      p.on('error', () => resolve(null));
      p.on('close', () => resolve(parseMediaQualityFromStderr(err)));
    } catch { resolve(null); }
  });
}

/** 在线 MV 还没缓存时，用 ffmpeg 远程探测真实视频分辨率 / 音频码率（最多等 7 秒） */
function probeRemoteMediaQuality(url, headers = {}) {
  return new Promise((resolve) => {
    if (!url) return resolve(null);
    try {
      const ff = separator.resolveFfmpeg();
      const args = ['-hide_banner', '-rw_timeout', '5000000'];
      if (headers['User-Agent']) args.push('-user_agent', headers['User-Agent']);
      if (headers.Referer) args.push('-referer', headers.Referer);
      const cookie = Object.entries(headers).find(([k]) => k.toLowerCase() === 'cookie');
      if (cookie) args.push('-headers', `Cookie: ${cookie[1]}\r\n`);
      args.push('-i', url);
      const p = spawn(ff, args, { windowsHide: true });
      let err = '';
      let done = false;
      const finish = (val) => { if (done) return; done = true; try { p.kill(); } catch { /* 忽略 */ } resolve(val); };
      const timer = setTimeout(() => finish(parseMediaQualityFromStderr(err)), 7000);
      p.stderr.on('data', (d) => { err += d.toString(); if (err.length > 200000) err = err.slice(-200000); });
      p.on('error', () => { clearTimeout(timer); finish(null); });
      p.on('close', () => { clearTimeout(timer); finish(parseMediaQualityFromStderr(err)); });
    } catch { resolve(null); }
  });
}

function looksLikeResolution(q) {
  return /^\d{3,4}$|\d{3,4}\s*[Pp]|4K|HDR|高清|超清|蓝光/i.test(String(q || ''));
}

/** 音频流没有直接返回码率时，用 Content-Length / 时长估算（拿不到就返回空） */
async function estimateAudioBitrate(url, durationSec, headers = {}) {
  const sec = Number(durationSec) || 0;
  if (!url || sec <= 0) return '';
  try {
    const head = await fetch(url, { method: 'HEAD', headers, signal: AbortSignal.timeout(5000) });
    const bytes = Number(head.headers.get('content-length') || 0);
    if (bytes > 0) return `${Math.round(bytes * 8 / sec / 1000)}kbps`;
  } catch { /* 拿不到就不显示 */ }
  return '';
}

/** 根据实际播放的音源推导歌词应该去哪个平台、用哪个 id 取（严格对齐，避免串版本） */
function onlineLyricInfo(song, resolved) {
  // 取流回退到别家时，解析结果可以明确指定歌词仍走原平台（例如 QQ 会员曲回退酷我试听）
  if (resolved?.lyricPlatform && resolved?.lyricId) {
    return { lyricPlatform: String(resolved.lyricPlatform), lyricId: String(resolved.lyricId), kuwoId: '' };
  }
  // 汽水等兼容通道：搜索结果里带着原始平台/id，歌词按原始平台取，保证逐字和封面一致
  if (song?.originPlatform && song?.originId) {
    return { lyricPlatform: String(song.originPlatform), lyricId: String(song.originId), kuwoId: '' };
  }
  const fb = resolved?.fallbackPlatform || resolved?.sourcePlatform || '';
  if (fb === 'kuwo' && resolved?.kuwoId) {
    return { lyricPlatform: 'kuwo', lyricId: String(resolved.kuwoId), kuwoId: String(resolved.kuwoId) };
  }
  if (fb === 'netease' && resolved?.neteaseSongId) {
    return { lyricPlatform: 'netease', lyricId: String(resolved.neteaseSongId), kuwoId: '' };
  }
  const plat = String(song?.platform || '');
  const id = String(song?.platformId || song?.id || '').replace(/^online:[^:]+:/, '');
  return { lyricPlatform: plat, lyricId: id, kuwoId: '' };
}

function writeOnlineCacheMeta(filePath, song, resolved, kind) {
  try {
    const lyric = onlineLyricInfo(song, resolved);
    // QQ→酷我→B站这种多级兜底：source 要写成完整链，platform 才是最终真正出音频的平台
    const finalPlatform = resolved?.platform || resolved?.fallbackPlatform || resolved?.sourcePlatform || song.platform || '';
    const chain = resolved?.source && finalPlatform && finalPlatform !== resolved?.fallbackPlatform
      ? `${resolved.source}-${finalPlatform}` : (resolved?.source || '');
    fs.writeFileSync(onlineCacheMetaPath(filePath), JSON.stringify({
      songId: song.id, platform: song.platform, sourcePlatform: resolved?.fallbackPlatform || resolved?.sourcePlatform || song.platform,
      audioPlatform: finalPlatform,
      source: chain, audioTitle: resolved?.fallbackTitle || '',
      quality: resolved?.quality || '',
      audioQuality: resolved?.audioQuality || '',
      videoQuality: resolved?.videoQuality || (kind === 'mv' ? (resolved?.quality || '') : ''),
      durationDelta: (resolved?.duration && song.duration)
        ? Math.round(Number(resolved.duration) - Number(song.duration)) : 0,
      kind,
      title: song.title || song.name || '', artist: song.artist || song.singer || '',
      originPlatform: song.originPlatform || '', originId: song.originId || '',
      lyricUrl: song.lyricUrl || '',
      name: song.name || song.title || '', singer: song.singer || song.artist || '',
      lyricPlatform: lyric.lyricPlatform, lyricId: lyric.lyricId, kuwoId: lyric.kuwoId || '',
      savedAt: Date.now(),
    }, null, 2), 'utf8');
  } catch { /* 元数据失败不影响播放 */ }
}

/** 生成可作 Windows 文件名的歌名（去掉非法字符、限制长度） */
function safeMediaBaseName(text) {
  let s = String(text || '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '');
  if (s.length > 80) s = s.slice(0, 80).trim();
  return s || '在线歌曲';
}

/** 在线缓存文件名：用「歌名 - 歌手」，不再用内部 id */
function onlineCacheDisplayBase(song) {
  const title = song?.title || song?.name || '在线歌曲';
  const artist = song?.artist || song?.singer || '';
  return safeMediaBaseName(artist ? `${title} - ${artist}` : title);
}

/** 选一个不冲突的缓存文件路径；同名文件如果属于同一首歌就复用 */
function pickOnlineCachePath(song, ext, kind) {
  const root = onlineRootFor(kind);
  const base = onlineCacheDisplayBase(song);
  for (let i = 1; i <= 99; i++) {
    const name = i === 1 ? `${base}${ext}` : `${base} (${i})${ext}`;
    const p = path.join(root, name);
    if (!fs.existsSync(p)) return p;
    const meta = readOnlineCacheMeta(p);
    if (meta && meta.songId === song.id && (meta.kind || 'audio') === kind) return p;
  }
  return path.join(root, `${base} (${Date.now()})${ext}`);
}

function purgeLegacyQqFallbackCaches() {
  for (const root of mediaRoots()) {
    try {
      for (const name of fs.readdirSync(root)) {
        if (!/^online-qq-.*-mv\.mp4$/i.test(name)) continue;
        const full = path.join(root, name);
        if (fs.existsSync(onlineCacheMetaPath(full))) continue;
        try { fs.rmSync(full, { force: true }); } catch { /* 忽略 */ }
      }
    } catch { /* 目录不存在 */ }
  }
}

function findOnlineCache(song) {
  // 高码率是"优先"不是硬门槛：已缓存的文件直接命中，不能因为码率低于 320 就丢掉重解析。
  // 新缓存按「歌名 - 歌手」命名，不再包含内部 id：通过同名 .json 元数据里的 songId 找回
  const hits = [];
  for (const root of mediaRoots()) {
    try {
      for (const name of fs.readdirSync(root)) {
        if (!name.endsWith('.json')) continue;
        const p = path.join(root, name.slice(0, -5));
        const meta = readOnlineCacheMeta(p);
        if (meta && meta.songId === song.id) hits.push({ meta, path: p });
      }
    } catch { /* 目录不存在 */ }
  }
  // 搜歌（音频）和搜 MV 必须严格分开：音频请求绝不能命中 MV 缓存，反之亦然
  const wantKind = song.mvId ? 'mv' : 'audio';
  for (const m of hits) {
    if ((m.meta.kind || 'audio') !== wantKind) continue;
    try {
      if (fs.statSync(m.path).size > 0) {
        return { kind: wantKind, path: m.path, filename: path.basename(m.path) };
      }
    } catch { /* 文件被删了 */ }
  }
  // 兼容旧缓存（online-平台-id-kind 命名）
  for (const item of onlineCacheCandidates(song)) {
    if (item.kind !== wantKind) continue;
    try {
      if (fs.statSync(item.path).size <= 0) continue;
      const meta = readOnlineCacheMeta(item.path);
      // 旧版本把“QQ 抓流失败后的网易回退 MP4”缓存成了 online-qq-*.mp4。
      // 这种文件不能再当成 QQ 原生 MV 使用，否则会一直播网易。
      if (song.platform === 'qq' && /\.mp4$/i.test(item.path) && (!meta || meta.sourcePlatform !== 'qq')) continue;
      return item;
    } catch { /* 不存在 */ }
  }
  return null;
}

/** 旧缓存（online-xxx-id-kind.ext）补歌名并重命名为「歌名 - 歌手.ext」 */
async function fetchOnlineCacheTitle(songId, platform) {
  const m = /^online:([^:]+):(.+)$/.exec(String(songId || ''));
  if (!m) return null;
  const plat = platform || m[1];
  const id = m[2];
  try {
    if (plat === 'netease') {
      const res = await fetch(`https://music.163.com/api/song/detail?ids=%5B${encodeURIComponent(id)}%5D`, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://music.163.com/' }, signal: AbortSignal.timeout(8000),
      });
      const j = await res.json();
      const s = j?.songs?.[0];
      if (s?.name) return { title: s.name, artist: (s.artists || []).map((a) => a.name).filter(Boolean).join('/') };
    } else if (plat === 'bilibili') {
      const res = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(id)}`, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.bilibili.com/' }, signal: AbortSignal.timeout(8000),
      });
      const j = await res.json();
      const d = j?.data;
      if (d?.title) return { title: d.title, artist: d.owner?.name || '' };
    }
  } catch { /* 网络失败保持原名 */ }
  return null;
}

let cacheNameMigrating = false;
async function migrateOnlineCacheNames() {
  if (cacheNameMigrating) return;
  cacheNameMigrating = true;
  try {
    for (const root of mediaRoots()) {
      let names = [];
      try { names = fs.readdirSync(root); } catch { continue; }
      for (const name of names) {
        if (!/^online-[a-z0-9]+-.+-(mv|audio)\.(mp4|mp3|m4a|mkv|ts)$/i.test(name)) continue;
        const oldPath = path.join(root, name);
        const meta = readOnlineCacheMeta(oldPath);
        if (!meta?.songId) continue;
        let title = meta.title || meta.name || '';
        let artist = meta.artist || meta.singer || '';
        if (!title) {
          const info = await fetchOnlineCacheTitle(meta.songId, meta.platform);
          if (!info) continue;
          title = info.title; artist = info.artist || '';
        }
        const ext = path.extname(name);
        const base = safeMediaBaseName(artist ? `${title} - ${artist}` : title);
        let newPath = path.join(root, base + ext);
        for (let i = 2; fs.existsSync(newPath) && newPath !== oldPath && i < 50; i++) {
          newPath = path.join(root, `${base} (${i})${ext}`);
        }
        const newMeta = { ...meta, title, artist, name: title, singer: artist };
        if (newPath === oldPath) {
          try { fs.writeFileSync(onlineCacheMetaPath(oldPath), JSON.stringify(newMeta, null, 2), 'utf8'); } catch { /* 忽略 */ }
          continue;
        }
        try {
          fs.renameSync(oldPath, newPath);
          try { fs.rmSync(onlineCacheMetaPath(oldPath), { force: true }); } catch { /* 忽略 */ }
          fs.writeFileSync(onlineCacheMetaPath(newPath), JSON.stringify(newMeta, null, 2), 'utf8');
          // 同名 AI 伴奏文件跟着改名
          const oldStem = name.replace(/\.[^.]+$/, '');
          const newStem = path.basename(newPath).replace(/\.[^.]+$/, '');
          try {
            for (const n of names) {
              if (!n.startsWith(oldStem + '.accomp')) continue;
              fs.renameSync(path.join(root, n), path.join(root, newStem + n.slice(oldStem.length)));
            }
          } catch { /* 伴奏改名失败不影响主文件 */ }
          // 明文标记也跟着改名（否则已有伴奏会被当成未标记而重新分离）
          try {
            const markDir = path.join(root, 'decrypt-marks');
            const oldMark = path.join(markDir, name + '.plain');
            if (fs.existsSync(oldMark)) fs.renameSync(oldMark, path.join(markDir, path.basename(newPath) + '.plain'));
          } catch { /* 忽略 */ }
          console.log('[cache] 缓存重命名:', name, '->', path.basename(newPath));
        } catch (e) {
          console.warn('[cache] 缓存重命名失败:', name, e.message);
        }
      }
    }
  } catch { /* 目录不存在等 */ } finally {
    cacheNameMigrating = false;
  }
}

function mediaHeaders(platform, cookie = '') {
  const referers = { qq: 'https://y.qq.com', kugou: 'https://www.kugou.com', migu: 'https://music.migu.cn', netease: 'https://music.163.com', kuwo: 'https://kuwo.cn', bilibili: 'https://www.bilibili.com/' };
  const headers = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', Referer: referers[platform] || referers.netease };
  if (cookie) headers.Cookie = cookie;
  return headers;
}

/** 下载/探测媒体时按“实际出流平台”取 Cookie 和 Referer，跨平台兜底（QQ→B站等）不能用选曲平台的请求头 */
async function resolvedMediaHeaders(song, resolved) {
  const platform = resolved?.platform || resolved?.fallbackPlatform || resolved?.sourcePlatform || song.originPlatform || song.platform;
  const cookie = platformAuth ? await platformAuth.getCookieHeader(platform) : '';
  const headers = mediaHeaders(platform, cookie);
  if (resolved?.referrer) headers.Referer = resolved.referrer;
  if (resolved?.userAgent) headers['User-Agent'] = resolved.userAgent;
  return headers;
}

/**
 * 下载 HLS（m3u8 分段）并合并成本地可播放文件。
 * - TS 分片直接按顺序拼接为 .ts；fMP4 则 init 段 + m4s 分片拼成 .mp4
 * - 支持 AES-128 加密分片（QQ MV 常见）；遇到不支持的加密方式会失败回退在线播放
 */
async function downloadHlsMedia(song, resolved, kind) {
  const headers = await resolvedMediaHeaders(song, resolved);
  try {
    const { url: playlistUrl, text: playlistText } = await hlsCache.fetchHlsPlaylist(resolved.url, headers);
    const { segments, mapUrl } = hlsCache.parseHlsMediaPlaylist(playlistText, playlistUrl);
    if (!segments.length) throw new Error('HLS 清单里没有分片');
    const fmp4 = hlsCache.hlsIsFmp4(playlistText, segments, mapUrl);
    const ext = fmp4 ? '.mp4' : '.ts';
    const finalPath = pickOnlineCachePath(song, ext, kind);
    const filename = path.basename(finalPath);
    try {
      if (fs.statSync(finalPath).size > 0 && readOnlineCacheMeta(finalPath)?.songId === song.id) {
        updateOnlineTask(song, { phase: 'done', percent: 100, filename, kind, cached: true, error: '' });
        if (!fs.existsSync(onlineCacheMetaPath(finalPath))) writeOnlineCacheMeta(finalPath, song, resolved, kind);
        return { ok: true, path: finalPath, filename, kind };
      }
    } catch { /* 下载 */ }
    fs.mkdirSync(onlineRootFor(kind), { recursive: true });
    const partPath = `${finalPath}.${process.pid}.${Date.now().toString(36)}.part`;
    updateOnlineTask(song, { phase: 'downloading', filename, kind, received: 0, total: 0, percent: 0, error: '' });
    win?.webContents?.send('downloads:progress', { filename, name: song.name || filename, state: 'downloading', received: 0, total: 0 });
    let lastSent = 0;
    const { bytes } = await hlsCache.downloadHlsSegments({
      playlistUrl, playlistText, headers, partPath,
      onProgress: ({ received, percent, index, count }) => {
        const now = Date.now();
        if (index !== count - 1 && now - lastSent < 150) return;
        lastSent = now;
        updateOnlineTask(song, { phase: 'downloading', filename, kind, received, total: 0, percent, error: '' });
        win?.webContents?.send('downloads:progress', { filename, name: song.name || filename, state: 'downloading', received, total: 0 });
      },
    });
    fs.renameSync(partPath, finalPath);
    writeOnlineCacheMeta(finalPath, song, resolved, kind);
    updateOnlineTask(song, { phase: 'done', filename, kind, received: bytes, total: bytes, percent: 100, cached: true, error: '' });
    win?.webContents?.send('downloads:progress', { filename, name: song.name || filename, state: 'done', received: bytes, total: bytes });
    return { ok: true, path: finalPath, filename, kind };
  } catch (e) {
    updateOnlineTask(song, { phase: 'failed', kind, error: e.message || 'HLS 缓存失败' });
    win?.webContents?.send('downloads:progress', { filename: '', name: song.name || '', state: 'failed', received: 0, total: 0, error: e.message });
    throw e;
  }
}

/** B站 4K / Hi-Res：DASH 视频流 + 音频流分别下载，再用 ffmpeg 无损合流成 mp4 */
async function downloadDashMedia(song, resolved, kind, signal) {
  // DASH 合流统一用 mkv 容器：无损封装视频流+音频流，兼容 FLAC / AAC / 杜比
  const ac = new AbortController();
  const abortTimer = setTimeout(() => ac.abort(), 600000);
  const onExternalAbort = () => ac.abort();
  if (signal) {
    if (signal.aborted) ac.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  let ffProc = null;
  const finalPath = pickOnlineCachePath(song, '.mkv', kind);
  const filename = path.basename(finalPath);
  try {
    if (fs.statSync(finalPath).size > 0 && readOnlineCacheMeta(finalPath)?.songId === song.id) {
      updateOnlineTask(song, { phase: 'done', percent: 100, filename, kind, cached: true, error: '' });
      if (!fs.existsSync(onlineCacheMetaPath(finalPath))) writeOnlineCacheMeta(finalPath, song, resolved, kind);
      return { ok: true, path: finalPath, filename, kind };
    }
  } catch { /* 下载 */ }
  fs.mkdirSync(onlineRootFor(kind), { recursive: true });
  const stamp = `${process.pid}.${Date.now().toString(36)}`;
  const vPart = `${finalPath}.${stamp}.video.part`;
  const aPart = `${finalPath}.${stamp}.audio.part`;
  const muxPart = `${finalPath}.${stamp}.mux.part`;
  updateOnlineTask(song, { phase: 'downloading', filename, kind, received: 0, total: 0, percent: 0, error: '' });
  win?.webContents?.send('downloads:progress', { filename, name: song.name || filename, state: 'downloading', received: 0, total: 0 });
  try {
    const headers = await resolvedMediaHeaders(song, resolved);
    const totals = { video: 0, audio: 0, got: 0 };
    const emit = () => {
      const total = totals.video + totals.audio;
      const percent = total > 0 ? Math.min(95, Math.floor(totals.got / total * 90)) : 0;
      updateOnlineTask(song, { phase: 'downloading', filename, kind, received: totals.got, total, percent, error: '' });
      win?.webContents?.send('downloads:progress', { filename, name: song.name || filename, state: 'downloading', received: totals.got, total });
    };
    const fetchPart = async (url, dest, slot) => {
      const res = await fetch(url, { headers, signal: ac.signal });
      if (!res.ok || !res.body) throw new Error('缓存下载失败 HTTP ' + res.status);
      const total = Number(res.headers.get('content-length')) || 0;
      totals[slot] = total;
      const reader = res.body.getReader();
      const fd = fs.openSync(dest, 'w');
      let received = 0;
      let lastTick = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || !value.length) continue;
          const buf = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          let off = 0;
          while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
          received += buf.length;
          totals.got += buf.length;
          const now = Date.now();
          if (now - lastTick > 150) { lastTick = now; emit(); }
        }
      } finally {
        try { fs.fsyncSync(fd); } catch { /* 忽略 */ }
        fs.closeSync(fd);
      }
      if (total > 0 && received !== total) throw new Error(`缓存不完整: ${received}/${total}`);
    };
    if (signal?.aborted) throw new Error('下载已取消');
    await fetchPart(resolved.dashVideoUrl, vPart, 'video');
    if (signal?.aborted) throw new Error('下载已取消');
    await fetchPart(resolved.dashAudioUrl, aPart, 'audio');
    if (signal?.aborted) throw new Error('下载已取消');
    updateOnlineTask(song, { phase: 'downloading', filename, kind, received: totals.got, total: totals.video + totals.audio, percent: 95, error: '' });
    const ff = separator.resolveFfmpeg();
    await new Promise((resolve, reject) => {
      const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', vPart, '-i', aPart,
        '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-f', 'matroska', muxPart];
      const p = spawn(ff, args, { windowsHide: true });
      ffProc = p;
      if (signal) signal.addEventListener('abort', () => { try { p.kill(); } catch { /* 忽略 */ } }, { once: true });
      let err = '';
      p.stderr.on('data', (d) => { err += d.toString(); if (err.length > 20000) err = err.slice(-20000); });
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve() : reject(new Error('音视频合流失败: ' + (err.trim().split('\n').pop() || ('ffmpeg exit ' + code))))));
    });
    fs.renameSync(muxPart, finalPath);
    for (const f of [vPart, aPart]) { try { fs.rmSync(f, { force: true }); } catch { /* 忽略 */ } }
    writeOnlineCacheMeta(finalPath, song, resolved, kind);
    const total = totals.video + totals.audio || totals.got;
    clearTimeout(abortTimer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    updateOnlineTask(song, { phase: 'done', filename, kind, received: total, total, percent: 100, cached: true, error: '' });
    win?.webContents?.send('downloads:progress', { filename, name: song.name || filename, state: 'done', received: total, total });
    return { ok: true, path: finalPath, filename, kind };
  } catch (e) {
    clearTimeout(abortTimer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    try { ffProc?.kill(); } catch { /* 忽略 */ }
    for (const f of [vPart, aPart, muxPart]) { try { fs.rmSync(f, { force: true }); } catch { /* 忽略 */ } }
    const cancelled = !!signal?.aborted;
    if (cancelled) {
      updateOnlineTask(song, { phase: 'queued', filename, kind, error: '' });
      win?.webContents?.send('downloads:progress', { filename, name: song.name || filename, state: 'queued', received: 0, total: 0, error: '' });
    } else {
      updateOnlineTask(song, { phase: 'failed', filename, kind, received: 0, total: 0, error: e.message });
      win?.webContents?.send('downloads:progress', { filename, name: song.name || filename, state: 'failed', received: 0, total: 0, error: e.message });
    }
    throw e;
  }
}

async function downloadOnlineMedia(song, resolved, kind, signal) {
  if (resolved?.needsMerge && resolved.dashVideoUrl && resolved.dashAudioUrl) {
    return downloadDashMedia(song, resolved, kind, signal);
  }
  // HLS（m3u8 分段）：缓存开启时下载分片并合并成本地文件；关闭时交给播放器在线播。
  if (isHlsUrl(resolved.url)) {
    if (!isKindCacheEnabled(kind, state.getSettings())) {
      updateOnlineTask(song, { phase: 'hls', percent: 0, kind, error: '' });
      return { ok: true, stream: true, skipped: true, url: resolved.url, kind };
    }
    return downloadHlsMedia(song, resolved, kind);
  }
  const extFromUrl = (() => { try { const e = path.extname(new URL(resolved.url).pathname).toLowerCase(); return e && e.length <= 6 ? e : ''; } catch { return ''; } })();
  // B站 DASH 音频是 .m4s（fMP4），缓存成标准 .m4a 扩展名方便识别
  const ext = (extFromUrl === '.m4s' ? (kind === 'mv' ? '.mp4' : '.m4a') : extFromUrl) || (kind === 'mv' ? '.mp4' : '.mp3');
  // 缓存文件用「歌名 - 歌手」命名（和本地文件列表显示一致），内部 id 只记在 .json 元数据里
  const finalPath = pickOnlineCachePath(song, ext, kind);
  const filename = path.basename(finalPath);
  // 每次下载用独立临时文件，避免并发任务写同一个 .part 导致文件内容错位损坏
  const partPath = `${finalPath}.${process.pid}.${Date.now().toString(36)}.part`;
  try {
    if (fs.statSync(finalPath).size > 0 && readOnlineCacheMeta(finalPath)?.songId === song.id) {
      updateOnlineTask(song, { phase: 'done', percent: 100, filename, kind, cached: true, error: '' });
      if (!fs.existsSync(onlineCacheMetaPath(finalPath))) writeOnlineCacheMeta(finalPath, song, resolved, kind);
      return { ok: true, path: finalPath, filename, kind };
    }
  } catch { /* 下载 */ }
  fs.mkdirSync(onlineRootFor(kind), { recursive: true });
  updateOnlineTask(song, { phase: 'downloading', filename, kind, received: 0, total: 0, percent: 0, error: '' });
  win?.webContents?.send('downloads:progress', { filename, name: song.name || filename, state: 'downloading', received: 0, total: 0 });
  let received = 0;
  let total = 0;
  let fd = null;
  try {
    const headers = await resolvedMediaHeaders(song, resolved);
    const res = await fetch(resolved.url, { headers, signal: AbortSignal.timeout(180000) });
    if (!res.ok || !res.body) throw new Error('缓存下载失败 HTTP ' + res.status);
    total = Number(res.headers.get('content-length')) || 0;
    // 逐块读取 + 同步写入：不用 Readable.fromWeb + pipeline + data 监听（在 Electron 主进程里
    // 那套组合会出现落盘内容与收到的流不一致，缓存文件被写坏 → 播放时声音乱跳/解码报错）。
    const reader = res.body.getReader();
    fd = fs.openSync(partPath, 'w');
    let lastTick = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.length) continue;
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      let off = 0;
      while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
      received += buf.length;
      const now = Date.now();
      if (now - lastTick > 120 || (total > 0 && received >= total)) {
        lastTick = now;
        const percent = total > 0 ? Math.min(99, Math.floor(received / total * 100)) : 0;
        updateOnlineTask(song, { phase: 'downloading', filename, kind, received, total, percent, error: '' });
        win?.webContents?.send('downloads:progress', { filename, name: song.name || filename, state: 'downloading', received, total });
      }
    }
    try { fs.fsyncSync(fd); } catch { /* 某些文件系统不支持 fsync，忽略 */ }
    fs.closeSync(fd);
    fd = null;
    if (total > 0 && received !== total) throw new Error(`缓存不完整: ${received}/${total}`);
    if (fs.statSync(partPath).size !== received) throw new Error('缓存写入不完整');
    fs.renameSync(partPath, finalPath);
    writeOnlineCacheMeta(finalPath, song, resolved, kind);
    updateOnlineTask(song, { phase: 'done', filename, kind, received, total: total || received, percent: 100, cached: true, error: '' });
    win?.webContents?.send('downloads:progress', { filename, name: song.name || filename, state: 'done', received, total: total || received });
    return { ok: true, path: finalPath, filename, kind };
  } catch (e) {
    if (fd != null) { try { fs.closeSync(fd); } catch { /* 忽略 */ } }
    try { fs.rmSync(partPath, { force: true }); } catch { /* 清理失败不影响原错误 */ }
    updateOnlineTask(song, { phase: 'failed', filename, kind, received, total, error: e.message });
    win?.webContents?.send('downloads:progress', { filename, name: song.name || filename, state: 'failed', received, total, error: e.message });
    throw e;
  }
}
async function selectHlsVariant(url, quality = 'auto') {
  if (!url) return { url, quality: 'auto' };
  try {
    const res = await fetch(url, { headers: { Referer: 'https://y.qq.com/', 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return { url, quality: 'auto' };
    const lines = (await res.text()).split(/\r?\n/);
    const auto = !quality || quality === 'auto';
    const target = Number(quality) || 0;
    let best = null;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
      const m = line.match(/RESOLUTION=(\d+)x(\d+)/i);
      const next = (lines[i + 1] || '').trim();
      if (!m || !next || next.startsWith('#')) continue;
      const height = Number(m[2]) || 0;
      // auto 也要把实际选中的 HLS 变体分辨率回报出来，否则悬停只显示 auto
      const score = auto ? -height : (height === target ? 0 : height < target ? (target - height) + 1000 : (height - target) + 2000);
      if (!best || score < best.score) best = { score, url: new URL(next, url).href, quality: String(height) };
    }
    return best || { url, quality: 'auto' };
  } catch { return { url, quality: 'auto' }; }
}

/** QQ MV 官方接口：直接拿到 mp4 各清晰度档位（filetype 10=480 / 20=720 / 30=1080），比网页抓流可靠 */
async function resolveQqMvViaApi(mvId, quality = 'auto', cookie = '') {
  if (!mvId) return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: '缺少 QQ MV id' };
  try {
    const uinMatch = String(cookie || '').match(/(?:^|;\s*)uin=([^;]+)/);
    const uin = uinMatch ? decodeURIComponent(uinMatch[1]) : '0';
    const body = {
      comm: { ct: 24, cv: 0, uin, format: 'json' },
      getMVUrl: {
        module: 'gosrf.Stream.MvUrlProxy', method: 'GetMvUrls',
        param: { vids: [String(mvId)], from: 'h5.playsong' }, request_typet: 10001,
      },
    };
    const res = await fetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        Referer: 'https://y.qq.com/', 'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12000),
    });
    const json = await res.json();
    const data = json?.getMVUrl?.data?.[String(mvId)];
    // 实测 QQ MV filetype：10=640x360、20=848x476、30=1280x720；40/50 预留更高档
    const heightOf = (ft) => ({ 10: 360, 20: 480, 30: 720, 40: 1080, 50: 2160 }[Number(ft)] || 0);
    const items = (data?.mp4 || []).map((m) => {
      const ff = Array.isArray(m.freeflow_url) ? m.freeflow_url : [];
      const url = ff.find((x) => /^https:/i.test(String(x || ''))) || ff.find((x) => /^http:/i.test(String(x || ''))) || '';
      return { url, height: heightOf(m.filetype), code: m.code };
    }).filter((m) => m.code === 0 && m.url && m.height > 0);
    if (!items.length) return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: 'QQ MV 接口没有返回可播放档位' };
    const target = Number(quality) || 0;
    items.sort((a, b) => {
      if (!target) return b.height - a.height;
      const sa = a.height === target ? 0 : Math.abs(a.height - target) + (a.height > target ? 0.5 : 0);
      const sb = b.height === target ? 0 : Math.abs(b.height - target) + (b.height > target ? 0.5 : 0);
      return sa - sb;
    });
    const picked = items[0];
    const label = picked.height >= 2160 ? '4K' : picked.height >= 1440 ? '2K' : `${picked.height}P`;
    return {
      ok: true, url: picked.url, quality: label, source: 'qq-api',
      referrer: 'https://y.qq.com/', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
    };
  } catch (e) {
    return { ok: false, reason: 'PLATFORM_UNAVAILABLE', error: 'QQ MV 接口解析失败: ' + e.message };
  }
}

async function resolveQqMvViaWeb(mvId, quality = 'auto') {
  if (!mvId || !BrowserWindow) return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: '缺少 QQ MV id' };
  const loginWin = new BrowserWindow({
    show: false,
    width: 1180, height: 760,
    webPreferences: {
      partition: 'persist:ktv-auth-qq',
      contextIsolation: true,
      nodeIntegration: false,
      // ⚠️ 不能开 Chromium sandbox：部分 Windows 环境下沙盒进程起不来，
      // 页面直接 ERR_FAILED(-2)，QQ MV 永远解析失败 → 每次都回退到网易云。
      // 这里只是加载 QQ 公开 MV 页并拦截媒体请求，保持 contextIsolation/no nodeIntegration 即可。
      sandbox: false,
      backgroundThrottling: true,
    },
  });
  try { loginWin.setSkipTaskbar(true); } catch { /* 忽略 */ }
  let captured = '';
  const capture = (url) => {
    if (!captured && /^https?:\/\/mv\d*\.music\.tc\.qq\.com\/.+\/qmmv_/i.test(String(url || ''))) captured = url;
  };
  const qqSession = session.fromPartition('persist:ktv-auth-qq');
  const onBeforeRequest = (details, callback) => {
    capture(details?.url || '');
    callback({});
  };
  try {
    try { loginWin.webContents.setAudioMuted(true); } catch { /* 忽略 */ }
    qqSession.webRequest.onBeforeRequest({ urls: ['*://*.qq.com/*', '*://*.tc.qq.com/*'] }, onBeforeRequest);

    // 不能 await loadURL：QQ 页面会长期保持连接，实测 loadURL 可以永远不 resolve。
    try { loginWin.loadURL('https://y.qq.com/n/ryqq/mv/' + encodeURIComponent(mvId)).catch(() => {}); } catch { /* 忽略 */ }
    await Promise.race([
      new Promise((resolve) => {
        loginWin.webContents.once('dom-ready', resolve);
        loginWin.webContents.once('did-fail-load', resolve);
      }),
      sleep(6000),
    ]);
    await sleep(1000);

    // 隐藏页面不会自动播放。反复尝试点播放器 / play() 触发真实媒体请求；
    // QQ 页面首次点击可能只加载播放器，要等到下一次才真正请求 m3u8，所以给多次机会。
    const trigger = '(() => {'
      + 'const v=document.querySelector("video");'
      + 'if(v){v.muted=true;try{const p=v.play();if(p&&p.catch)p.catch(()=>{});}catch{}}'
      + 'const nodes=[...document.querySelectorAll("button,a,[class*=play],[class*=Play]")];'
      + 'const b=nodes.find((x)=>/播放|play/i.test((x.textContent||"")+" "+String(x.className)));'
      + 'if(b){try{b.click();}catch{}}'
      + 'return v?(v.currentSrc||v.src||""):"";'
      + '})()';
    const deadline = Date.now() + 10000;
    for (let attempt = 0; attempt < 6 && !captured && Date.now() < deadline; attempt++) {
      const src = await Promise.race([
        loginWin.webContents.executeJavaScript(trigger).catch(() => ''),
        sleep(1500).then(() => ''),
      ]);
      capture(src);
      if (captured) break;
      // 等媒体请求发出（每次最多 1.6 秒）
      const waitUntil = Date.now() + 1600;
      while (!captured && Date.now() < waitUntil) await sleep(150);
    }
    if (!captured) return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: 'QQ 网页播放器没有返回视频地址' };
    const selected = await selectHlsVariant(captured, quality);
    return { ok: true, url: selected.url, quality: selected.quality, source: 'qq-web', referrer: 'https://y.qq.com/', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36' };
  } catch (e) {
    return { ok: false, reason: 'PLATFORM_UNAVAILABLE', error: 'QQ MV 网页解析失败: ' + e.message };
  } finally {
    try { qqSession.webRequest.onBeforeRequest(null); } catch { /* 忽略 */ }
    if (!loginWin.isDestroyed()) loginWin.destroy();
  }
}/**
 * 酷我 MV：平台适配层当前只提供音频，但酷我网页 MV 页里有官方 mp4。
 * 从 mvplay 页拿 vid，再调 openapi/v1/www/video/playUrl 取直链。
 */
async function resolveKuwoMvViaWeb(mvId, quality = 'auto') {
  if (!mvId) return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: '缺少酷我 MV id' };
  try {
    const cookie = platformAuth ? await platformAuth.getCookieHeader('kuwo') : '';
    const headers = mediaHeaders('kuwo', cookie);
    const pageUrl = 'https://www.kuwo.cn/mvplay/' + encodeURIComponent(mvId);
    const page = await fetch(pageUrl, { headers, signal: AbortSignal.timeout(15000) });
    if (!page.ok) return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: '酷我 MV 页面 HTTP ' + page.status };
    const html = await page.text();
    const m = /mvpayinfo:\{[^}]*vid:(\d+)/.exec(html) || /vid:(\d+)/.exec(html);
    if (!m) return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: '酷我 MV 页面没有返回视频 vid' };
    const api = `https://www.kuwo.cn/openapi/v1/www/video/playUrl?vid=${m[1]}&httpsStatus=1&plat=web_www&from=web`;
    const r = await fetch(api, {
      headers: { ...headers, Referer: pageUrl },
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => null);
    const url = j?.data?.url;
    if (!url) return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: j?.msg || '酷我没有返回 MV 播放地址' };
    return {
      ok: true, url, quality: j.data.quality || 'MP4', source: 'kuwo-web',
      referrer: 'https://www.kuwo.cn/',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
    };
  } catch (e) {
    return { ok: false, reason: 'PLATFORM_UNAVAILABLE', error: '酷我 MV 网页解析失败: ' + e.message };
  }
}

/** 去掉歌名里的括号补充说明（(HD)/(Live)/(cover: xxx)/（片段）等），只留主体。 */
function stripTitleBrackets(text) {
  let s = String(text || '').trim();
  let prev;
  do {
    prev = s;
    s = s.replace(/\s*[（(【\[][^()（）【】\[\]]*[)）】\]]\s*/g, ' ').trim();
  } while (s && s !== prev);
  return s;
}

function kuwoTitleKey(text) {
  return stripTitleBrackets(text).toLowerCase().replace(/[\s·.,，。!！?？'"“”\-_~～:：;；]/g, '');
}

function kuwoArtistKey(text) {
  return String(text || '').toLowerCase().replace(/[\s·.,，。&/／、'"“”\-_]/g, '');
}

/** 明显不是原曲完整版的标记：片段、翻唱、伴奏、DJ、现场、试听等。 */
const KUWO_BAD_VERSION = /(片段|cover|翻唱|伴奏|dj|纯音乐|钢琴|吉他|弹唱|铃声|remix|串烧|live|现场|清唱|demo|抖音|变速|降调|加速|试听)/i;
/** 这些是硬淘汰：没有原唱人声或不是完整原曲，绝不能拿来顶替 */
const KUWO_NONVOCAL_RE = /(伴奏|纯音乐|和声|无人声|inst(?:rumental)?|karaoke|cover|翻唱|片段|试听|清唱|demo|铃声|串烧)/i;

/**
 * 给酷我搜索候选打分：标题主体必须一致；歌手命中加分、时长接近原曲加分，
 * 片段/翻唱/现场/DJ 版扣分，时长差太多的直接淘汰（之前只按标题包含匹配，
 * 结果给《天龙八部之宿敌》配了 111 秒翻唱、《연애의 조건》配了 25 秒片段，
 * 歌词时间轴自然完全对不上）。
 */
function scoreKuwoAudioCandidate(song, c) {
  const targetTitle = kuwoTitleKey(song.name || song.title);
  const candTitle = kuwoTitleKey(c.title);
  if (!targetTitle || candTitle !== targetTitle) return -1;
  if (KUWO_NONVOCAL_RE.test(String(c.title || '') + ' ' + String(c.artist || ''))) return -1;

  const singers = String(song.singer || song.artist || '').split(/[、,，&/／\s]+/).map(kuwoArtistKey).filter(Boolean);
  const candArtist = kuwoArtistKey(c.artist);
  const artistHit = singers.some((s) => s && (candArtist.includes(s) || s.includes(candArtist)));

  const dur = Number(c.duration) || 0;
  const wantDur = Number(song.duration) || 0;
  let score = 50;                       // 标题主体完全一致
  if (artistHit) score += 60;
  if (wantDur > 0 && dur > 0) {
    const diff = Math.abs(dur - wantDur);
    if (diff <= 2) score += 50;
    else if (diff <= 5) score += 40;
    else if (diff <= 10) score += 25;
    else if (diff <= 20) score += 10;
    else if (diff > Math.max(30, wantDur * 0.25)) return -1;  // 时长差太多：片段/串烧/别的版本
  }
  if (KUWO_BAD_VERSION.test(String(c.title || '') + ' ' + String(c.artist || ''))) score -= 15;
  return score;
}

async function resolveKuwoAudioFallback(song) {
  if (fallbacksDisabled()) return { ok: false, reason: 'FALLBACK_DISABLED', error: '已禁用跨平台兜底' };
  const keyword = [stripTitleBrackets(song.name || song.title), song.singer || song.artist].filter(Boolean).join(' ');
  if (!keyword) return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: '没有可用于搜索音频的歌名' };
  const search = await onlinePlatforms.searchPlatform('kuwo', keyword, { page: 1, pageSize: 30 }, {});
  if (!search.ok || !search.songs?.length) return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: '没有找到可播放的音频' };
  const scored = search.songs
    .map((c) => ({ c, score: scoreKuwoAudioCandidate(song, c) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) {
    return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: '没有找到完整匹配的音频（只有翻唱/片段），可切到 QQ音乐/酷狗/咪咕 登录后播放' };
  }
  const ctx = {
    cookie: platformAuth ? await platformAuth.getCookieHeader('kuwo') : '',
    kuwoCookie: platformAuth ? await platformAuth.getCookieHeader('kuwo') : '',
    kugouCookie: platformAuth ? await platformAuth.getCookieHeader('kugou') : '',
    neteaseCookie: platformAuth ? await platformAuth.getCookieHeader('netease') : '',
    disableFallback: fallbacksDisabled(),
    preferHighBitrate: !!state.getSettings().preferHighBitrate,
  };
  let last = null;
  let bestLow = null;
  for (const { c: pick } of scored) {
    const r = await onlinePlatforms.resolveAudio(pick.id, 'kuwo',
      { title: pick.title || '', artist: pick.artist || '', duration: Number(pick.duration) || 0 }, ctx);
    if (!r.ok) { last = r; continue; }
    const checked = ctx.preferHighBitrate
      ? await enforceHighBitrate(r, Number(pick.duration) || 0)
      : r;
    if (checked.ok) {
      return { ...checked, fallbackPlatform: 'kuwo', kuwoId: pick.id, kuwoTitle: pick.title, kuwoArtist: pick.artist };
    }
    last = checked;
    if (!bestLow || audioBitrateScore(r) > audioBitrateScore(bestLow.r)) bestLow = { r, pick };
  }
  // 优先高码率是"优先"，不是"必须"：没有 >=320 时退回已拿到的最佳可用音源
  if (bestLow) {
    return { ...bestLow.r, fallbackPlatform: 'kuwo', kuwoId: bestLow.pick.id, kuwoTitle: bestLow.pick.title, kuwoArtist: bestLow.pick.artist };
  }
  return last || { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: '酷我没有找到可播的原唱音频' };
}

/** 轻量探测直链是否真的可播：QQ 的 vkey 有时会返回 404，不能只看 resolveAudio 的 ok。 */
async function probeMediaUrl(url, headers = {}) {
  if (!/^https?:\/\//i.test(String(url || ''))) return false;
  try {
    const h = { Range: 'bytes=0-0' };
    if (headers.referrer) h.Referer = headers.referrer;
    if (headers.userAgent) h['User-Agent'] = headers.userAgent;
    const res = await fetch(url, { headers: h, signal: AbortSignal.timeout(6000) });
    try { await res.body?.cancel?.(); } catch { /* 忽略 */ }
    return res.ok || res.status === 206;
  } catch { return null; }   // null = 探测失败（网络/超时），不据此否定直链
}

/** 估算候选音源的码率分数：无损/FLAC 最高，其余按 kbps 数值比较 */
function audioBitrateScore(r) {
  const br = onlinePlatforms.parseAudioBitrate(r);
  if (br === Infinity) return 100000;
  if (br != null) return Number(br);
  const n = Number(r?.bitrate);
  return Number.isFinite(n) ? n : 0;
}

/** 结果实际来自 B站（包括 QQ/酷我 内部兜底到 B站），按实际音轨播放，不套 320k 门槛 */
function isBiliAudioResult(r) {
  return r?.platform === 'bilibili'
    || /^bilibili/i.test(String(r?.source || ''))
    || /(bilivideo|biliapi|bilibili)/i.test(String(r?.url || ''));
}

/**
 * 「优先高码率」硬门槛：音源必须明确 >=320kbps（或无损）。
 * 平台没给码率标签时用 Content-Length / 时长估算；估算不出来就不采用。
 */
async function enforceHighBitrate(r, duration = 0) {
  if (!r?.ok || !state?.getSettings?.().preferHighBitrate) return r;
  if (onlinePlatforms.isHighBitrateAudio(r)) return r;
  let br = null;
  try {
    const res = await fetch(r.url, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
    const bytes = Number(res.headers.get('content-length') || 0);
    if (bytes > 0 && Number(duration) > 0) br = (bytes * 8 / Number(duration) / 1000);
  } catch { /* 估算失败按不合格处理 */ }
  if (br != null && br >= 320) {
    return { ...r, quality: r.quality || `${Math.round(br)}kbps`, audioQuality: r.audioQuality || `${Math.round(br)}kbps` };
  }
  return {
    ok: false, reason: 'LOW_BITRATE', bitrate: br,
    error: `已开启「优先高码率」，该音源${br != null ? `约 ${Math.round(br)}kbps` : '未标明码率'}，低于 320kbps，已跳过`,
  };
}

/** QQ 直链不可用时的 B站兜底音频（按歌名+时长严格匹配） */
async function resolveBiliAudioFallback(song) {
  if (fallbacksDisabled()) return { ok: false, reason: 'FALLBACK_DISABLED', error: '已禁用跨平台兜底' };
  const title = stripTitleBrackets(song.name || song.title || '');
  const singer = song.singer || song.artist || '';
  const keyword = [title, singer].filter(Boolean).join(' ');
  if (!title) return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: '没有可用于搜索音频的歌名' };
  let search;
  try {
    search = await onlinePlatforms.searchPlatform('bilibili', keyword, { page: 1, pageSize: 10 }, {});
  } catch (e) { return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: e.message }; }
  if (!search.ok || !search.songs?.length) return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: 'B站没有找到同曲音频' };
  const want = Number(song.duration) || 0;
  const candidates = (search.songs || [])
    .filter((s) => {
      const t = String(s.title || '').normalize('NFKC');
      return (t.includes(title) || title.includes(t))
        && onlinePlatforms.hasVocals(t)
        && onlinePlatforms.durationClose(s.duration, want);
    })
    .sort((a, b) => onlinePlatforms.biliCandidateScore(b.title, b.duration, want)
      - onlinePlatforms.biliCandidateScore(a.title, a.duration, want)
      || Math.abs((Number(a.duration) || 0) - want) - Math.abs((Number(b.duration) || 0) - want));
  const ctx = {
    cookie: platformAuth ? await platformAuth.getCookieHeader('bilibili') : '',
    biliQuality: state.getSettings().biliQuality || '1080',
    preferHighBitrate: !!state.getSettings().preferHighBitrate,
    biliHires: state.getSettings().biliHires !== false,
    disableFallback: fallbacksDisabled(),
  };
  for (const hit of candidates) {
    try {
      const r = await onlinePlatforms.resolveAudio(hit.id, 'bilibili', {}, ctx);
      if (r.ok && onlinePlatforms.durationClose(r.duration || hit.duration, want)) {
        return { ...r, fallbackPlatform: 'bilibili', source: 'qq-bilibili', fallbackTitle: String(hit.title || '') };
      }
    } catch { /* 换下一个候选 */ }
  }
  return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: 'B站没有找到时长匹配的同曲音频' };
}

/** 搜歌模式的统一兜底顺序（B站是最后兜底，不展开分析） */
const AUDIO_FALLBACK_ORDER = ['kuwo', 'kugou', 'netease', 'bilibili'];
const FALLBACK_LABELS = { kuwo: '酷我', kugou: '酷狗', netease: '网易云', bilibili: 'B站' };

/** 主路径已经内部兜底过时就从下一个平台继续，避免重复搜同一家 */
function fallbackStartIndex(result) {
  const fp = String(result?.fallbackPlatform || (String(result?.source || '').split('-')[1] || ''));
  const idx = AUDIO_FALLBACK_ORDER.indexOf(fp);
  return idx >= 0 ? idx + 1 : 0;
}

/** 从指定平台按同曲+时长找可播音频 */
async function resolveAudioFromPlatform(song, platform, ctx, onLowBitrate) {
  const title = normalizeOnlineTitle(stripTitleBrackets(song.name || song.title || ''));
  const singer = String(song.singer || song.artist || '').trim();
  const want = Number(song.duration) || 0;
  if (!title) return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: '没有可用于搜索的歌名' };
  const keyword = [title, singer].filter(Boolean).join(' ');
  // 兜底平台的 Cookie 不能用主平台的：B站 Hi-Res FLAC 只有在带自己登录态时才返回
  const cookieField = { kuwo: 'kuwoCookie', kugou: 'kugouCookie', netease: 'neteaseCookie', bilibili: 'biliCookie' }[platform];
  // 外层统一兜底已经会遍历所有平台：关掉 provider 内部再嵌套兜底，避免同一平台被重复搜好几遍
  const callCtx = { ...ctx, cookie: cookieField ? (ctx[cookieField] || '') : (ctx.cookie || ''), disableFallback: true };
  // B站搜索接口带登录 Cookie 容易 412 风控，搜索走匿名，取流才用自己的 Cookie
  const searchCtx = platform === 'bilibili' ? { ...ctx, cookie: '' } : callCtx;
  let search;
  try { search = await onlinePlatforms.searchPlatform(platform, keyword, { page: 1, pageSize: 12 }, searchCtx); }
  catch (e) { return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: e.message }; }
  if (!search?.ok || !search.songs?.length) return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: `${FALLBACK_LABELS[platform]}没有找到同曲` };
  const singerNorm = normalizeOnlineTitle(singer);
  const candidates = (search.songs || [])
    .filter((s) => {
      const t = normalizeOnlineTitle(String(s.title || ''));
      // B站标题常带【MV首播】/《》前缀，uploader 也不是歌手；按完整标题包含关系匹配
      const titleHit = platform === 'bilibili'
        ? (t.includes(title) || title.includes(t))
        : onlinePlatforms.sameSongTitle(t, title);
      // 歌名和歌手都必须对齐：宁可返回原错误，也绝不用翻唱/同名其他歌手的版本顶替
      const artistHit = !singer || (platform === 'bilibili'
        ? (String(s.artist || '').includes(singer.slice(0, 2)) || t.includes(singerNorm) || t.includes(singer.slice(0, 2)))
        : String(s.artist || '').includes(singer.slice(0, 2)));
      // 所有平台都要排除伴奏/纯音乐/翻唱，不能拿「只有伴奏没有人声」的版本顶替
      const vocalHit = onlinePlatforms.hasVocals(t);
      const durHit = !want || onlinePlatforms.durationClose(s.duration, want);
      return titleHit && artistHit && vocalHit && durHit;
    })
    .sort((a, b) => {
      if (platform === 'bilibili') {
        return onlinePlatforms.biliCandidateScore(b.title, b.duration, want)
          - onlinePlatforms.biliCandidateScore(a.title, a.duration, want);
      }
      return Math.abs((Number(a.duration) || 0) - want) - Math.abs((Number(b.duration) || 0) - want);
    });
  let bestLow = null;   // 没有 >=320 时退回的最佳可用音源，而不是直接报错
  let biliAacFallback = null;
  const rememberLow = (r, hit) => {
    const cand = { ...r, fallbackTitle: String(r.fallbackTitle || hit.title || '') };
    if (!bestLow || audioBitrateScore(cand) > audioBitrateScore(bestLow)) bestLow = cand;
  };
  for (const hit of candidates) {
    try {
      const opts = platform === 'netease'
        ? { level: ctx.preferHighBitrate ? 'exhigh' : 'standard' }
        : { duration: Number(hit.duration) || want, title: String(hit.title || title), artist: String(hit.artist || singer), requiresVip: false };
      const r = await onlinePlatforms.resolveAudio(hit.id, platform, opts, callCtx);
      if (!r?.ok || (want && !onlinePlatforms.durationClose(r.duration || hit.duration, want))) continue;
      // B站按接口实际返回的音轨播放；勾了 Hi-Res 时继续找真正返回 FLAC/杜比的版本
      if (platform === 'bilibili') {
        const q = String(r.audioQuality || r.quality || '');
        if (callCtx.biliHires && !/FLAC|杜比|Hi-Res/i.test(q)) {
          biliAacFallback = { ...r, fallbackTitle: String(hit.title || '') };
          rememberLow(r, hit);
          continue;
        }
        return { ...r, fallbackTitle: String(hit.title || '') };
      }
      if (!ctx?.preferHighBitrate) return { ...r, fallbackTitle: String(hit.title || '') };
      const checked = await enforceHighBitrate(r, Number(hit.duration) || want);
      if (checked.ok) return { ...checked, fallbackTitle: String(checked.fallbackTitle || hit.title || '') };
      onLowBitrate?.(checked);
      rememberLow(r, hit);
      // 不在这里放弃：继续试下一个候选，全部没有高码率再退回最佳低码率
    } catch { /* 换下一个候选 */ }
  }
  if (bestLow) return bestLow;
  if (biliAacFallback) return biliAacFallback;
  return { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: `${FALLBACK_LABELS[platform]}没有找到时长匹配的同曲` };
}

/**
 * 搜歌模式统一兜底：主平台 → 酷我 → 酷狗 → 网易云 → B站。
 * 已内部兜底过的结果从下一家继续，不重复搜；直链探测明确 404/403 才换下一家。
 */
async function resolveAudioWithFullFallback(song, primary, ctx) {
  if (fallbacksDisabled()) return primary;
  const labels = FALLBACK_LABELS;
  const preferHigh = !!ctx?.preferHighBitrate;
  const lyricPlatform = song.lyricPlatform || song.platform || '';
  const lyricId = song.lyricId || song.platformId || song.id || '';
  let lowBitrateSeen = false;
  let bestLow = null;   // 优先高码率找不到 >=320 时，退回这里记录的最佳可用原唱
  const noteLowBitrate = (x) => {
    if (x?.reason === 'LOW_BITRATE') lowBitrateSeen = true;
  };
  const actualPlatformOf = (r, hint = '') => String(
    r?.fallbackPlatform
    || (String(r?.source || '').includes('-') ? String(r.source).split('-')[1] : '')
    || hint || song.platform || ''
  );
  const considerLow = (r, hint = '') => {
    if (!r?.ok) return;
    const actual = actualPlatformOf(r, hint);
    const cand = {
      ...r,
      fallbackPlatform: actual || r.fallbackPlatform,
      fallbackTitle: String(r.fallbackTitle || r.audioTitle || ''),
    };
    if (!bestLow || audioBitrateScore(cand) > audioBitrateScore(bestLow)) bestLow = cand;
  };
  const decorate = (r, hint = '') => {
    const actual = actualPlatformOf(r, hint);
    const switched = actual && actual !== (song.platform || '');
    return {
      ...r,
      source: `${song.platform || 'online'}-${actual || hint || 'online'}`,
      fallbackPlatform: actual || r.fallbackPlatform,
      fallbackTitle: String(r.fallbackTitle || r.audioTitle || ''),
      lyricPlatform,
      lyricId,
      ...(switched ? {
        warning: `已自动切换到${labels[actual] || FALLBACK_LABELS[actual] || actual}的同曲可播版本；歌词仍按${labels[song.platform] || '选曲平台'}原曲加载。`,
      } : {}),
    };
  };

  let start = 0;
  const primaryIsBili = isBiliAudioResult(primary) || song.platform === 'bilibili';
  if (primary?.ok) {
    const primaryActual = actualPlatformOf(primary);
    let primaryReady = primary;
    let needFallback = false;
    if (preferHigh && !primaryIsBili) {
      const checked = await enforceHighBitrate(primary, Number(song.duration) || 0);
      if (!checked.ok) {
        noteLowBitrate(checked);
        considerLow(primary, primaryActual);
        needFallback = true;
      } else {
        primaryReady = checked;
      }
    } else if (preferHigh && primaryIsBili && song.platform !== 'bilibili' && audioBitrateScore(primary) < 320) {
      // 兜底拿到的 B站 AAC 也先记为候选，继续试其他平台；都没有 >=320 再退回它
      considerLow(primary, primaryActual);
      needFallback = true;
    }
    if (!needFallback) {
      const playable = await probeMediaUrl(primaryReady.url, { referrer: primaryReady.referrer, userAgent: primaryReady.userAgent });
      if (playable !== false) return primaryReady;
      notify(`${labels[primaryActual] || labels[song.platform] || '当前平台'}音频直链不可用，正在尝试其他平台…`, 'warn');
      start = fallbackStartIndex(primary);
    } else {
      start = fallbackStartIndex(primary);
    }
  } else {
    start = fallbackStartIndex(primary);
  }

  // 兜底平台并发解析：谁先拿到合格高码率就直接用，不再一家一家串行等
  const platforms = AUDIO_FALLBACK_ORDER.filter((p) => p !== song.platform);
  const runPlatform = async (platform) => {
    const alt = await resolveAudioFromPlatform(song, platform, ctx, noteLowBitrate);
    if (!alt?.ok) return null;
    if (preferHigh && platform !== 'bilibili') {
      const checkedAlt = await enforceHighBitrate(alt, Number(song.duration) || 0);
      if (!checkedAlt.ok) {
        noteLowBitrate(checkedAlt);
        return { low: alt, platform };
      }
      const playable = await probeMediaUrl(checkedAlt.url, { referrer: checkedAlt.referrer, userAgent: checkedAlt.userAgent });
      if (playable === false) return null;
      return { high: checkedAlt, platform };
    }
    const playable = await probeMediaUrl(alt.url, { referrer: alt.referrer, userAgent: alt.userAgent });
    if (playable === false) return null;
    if (preferHigh && platform === 'bilibili' && audioBitrateScore(alt) < 320) {
      return { low: alt, platform };
    }
    return { high: alt, platform };
  };
  const withTimeout = (p, ms) => Promise.race([
    p,
    new Promise((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
  const tasks = platforms.map((p) => withTimeout(runPlatform(p).catch(() => null), 7000));
  const winner = await new Promise((resolve) => {
    let remaining = tasks.length;
    if (!remaining) return resolve(null);
    let done = false;
    let lowTimer = null;
    const finish = (res) => {
      if (done) return;
      done = true;
      if (lowTimer) clearTimeout(lowTimer);
      resolve(res);
    };
    for (const t of tasks) {
      t.then((res) => {
        if (res?.low) {
          considerLow(res.low, res.platform);
          // 已有可用低码率音源时只再等高码率 1.2 秒，别让慢平台（B站风控重试等）拖住起播
          if (!lowTimer) lowTimer = setTimeout(() => finish(null), 1200);
        }
        if (res?.high) return finish(res);
        remaining -= 1;
        if (remaining === 0) finish(null);
      }).catch(() => {
        remaining -= 1;
        if (remaining === 0) finish(null);
      });
    }
  });
  if (winner?.high) return decorate(winner.high, winner.platform);

  // 没有任何 >=320kbps 的音源：优先高码率是"优先"不是"必须"，直接播最佳可用原唱
  if (bestLow) return decorate(bestLow, bestLow.fallbackPlatform || '');
  if (primary?.reason === 'AUTH_REQUIRED' || primary?.reason === 'AUTH_EXPIRED') return primary;
  const msg = primary?.ok
    ? '所选平台音频直链不可用，其他平台也没有找到歌名/歌手匹配的原唱版本；未使用翻唱替代。'
    : `所选平台无法播放（${primary?.error || '无可用音源'}），其他平台也没有找到歌名/歌手匹配的原唱版本；未使用翻唱替代。`;
  return { ...(primary || {}), ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: msg, message: msg };
}

function onlineJobKey(song) {
  return safeOnlineId(song.platform) + ':' + safeOnlineId(song.platformId || song.id);
}

function onlineTaskSnapshot() {
  const out = {};
  for (const [songId, task] of onlineTaskStates) out[songId] = { ...task };
  return out;
}

function updateOnlineTask(song, patch = {}, opts = {}) {
  if (!song?.id) return null;
  const prev = onlineTaskStates.get(song.id) || {
    songId: song.id, name: song.name || song.title || '', phase: 'queued',
    received: 0, total: 0, percent: 0, error: '', updatedAt: Date.now(),
  };
  const next = {
    ...prev, ...patch, songId: song.id,
    name: song.name || song.title || prev.name || '',
    updatedAt: Date.now(),
  };
  if (next.percent == null || Number.isNaN(Number(next.percent))) {
    next.percent = next.total > 0
      ? Math.max(0, Math.min(100, Math.round((next.received || 0) / next.total * 100)))
      : 0;
  }
  onlineTaskStates.set(song.id, next);
  return next;
}

function runOnlineJob(map, key, factory) {
  const existing = map.get(key);
  if (existing) return existing;
  const job = Promise.resolve()
    .then(factory)
    .finally(() => { if (map.get(key) === job) map.delete(key); });
  map.set(key, job);
  return job;
}

function cacheOnlineMedia(song, resolved, kind) {
  if (!isKindCacheEnabled(kind, state.getSettings())) {
    return Promise.resolve({ ok: true, stream: true, skipped: true, kind, url: resolved?.url || '' });
  }
  // key 带上 kind：同一首歌的 MV 和音频是两份不同文件，不能互相顶替
  const key = onlineJobKey(song) + ':' + kind;
  // 已有任务直接复用同一个 job/controller，不能覆盖 abort 句柄
  if (onlineDownloadJobs.has(key)) return onlineDownloadJobs.get(key);
  const controller = new AbortController();
  onlineDownloadControllers.set(key, controller);
  return runOnlineJob(onlineDownloadJobs, key, () => downloadOnlineMedia(song, resolved, kind, controller.signal))
    .then((r) => { if (r?.ok) invalidateCacheStats(); return r; })
    .catch((e) => {
      if (!controller.signal.aborted) updateOnlineTask(song, { phase: 'failed', error: e.message || '缓存失败' });
      throw e;
    })
    .finally(() => {
      if (onlineDownloadControllers.get(key) === controller) onlineDownloadControllers.delete(key);
    });
}

/** 取消当前曲目正在进行的在线下载/合流，让切歌/立即唱能立刻生效 */
function cancelCurrentOnlinePreparation() {
  const song = preparingSong || currentSong;
  if (!song) return false;
  const kind = cacheKindForSong(song);
  const key = onlineJobKey(song) + ':' + kind;
  const ctrl = onlineDownloadControllers.get(key);
  if (!ctrl || ctrl.signal.aborted) return false;
  ctrl.abort();
  updateOnlineTask(song, { phase: 'queued', filename: '', kind, error: '' });
  return true;
}

/**
 * 后台缓存完成后，如果当前歌还在播在线流，无缝切到本地文件。
 * 这样「边下边播」的这一遍也能吃到缓存，不用等下次播放。
 */
async function switchCurrentToLocalCache(song, cached) {
  try {
    if (!currentSong || currentSong.id !== song.id) return false;
    if (!cached?.path || player.filePath === cached.path) return false;
    if (!player.isStream) return false;
    const pos = Number(player.currentTime?.() || 0);
    const wasPlaying = !!player.isPlayingNow?.();
    switchingSource = true;
    endedDuringSwitch = false;
    await player.load(cached.path, {
      accomp: Number(currentSong.accomp) || 0,
      isStream: false,
      online: true,
      keepSubtitles: true,
    });
    if (wasPlaying) player.play();
    if (pos > 1000) {
      if (typeof player.waitForLoaded === 'function') await player.waitForLoaded(15000);
      else {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline && player.currentTime() < 200) await sleep(200);
      }
      let dur = 0;
      try { dur = Number(player.getStatus().duration) || 0; } catch { /* 忽略 */ }
      player.seek(Math.max(0, dur > 1000 ? Math.min(pos, dur - 500) : pos));
    }
    currentSong = { ...currentSong, cachedFile: path.basename(cached.path) };
    supervisor.setSong(currentSong);
    pushStatus();
    notify('已切换到本地缓存播放', 'ok');
    return true;
  } catch (e) {
    console.warn('[online-cache] 切到本地缓存失败:', e.message);
    return false;
  } finally {
    switchingSource = false;
    endedDuringSwitch = false;
  }
}

/**
 * 只解析在线媒体地址，不下载。
 * 播放链路等待这一步即可起播；QQ 网页抓流可能慢，所以调用方必须先向界面反馈“准备中”。
 */
async function resolveOnlineResource(song, opts = {}) {
  const effectivePlatform = song.originPlatform || song.platform;
  // 设置页的 MV 清晰度同时传给各平台 provider：B站用 qn=116 优先 1080P
  const quality = state.getSettings().onlineMvQuality || '1080';
  const preferHighBitrate = !!state.getSettings().preferHighBitrate;
  const ctx = {
    cookie: platformAuth ? await platformAuth.getCookieHeader(effectivePlatform) : '',
    // 跨平台兜底由 resolveAudioWithFullFallback 统一并发处理，provider 内部不再嵌套兜底
    disableFallback: true,
    preferHighBitrate,
    quality,
    biliQuality: state.getSettings().biliQuality || '1080',
    biliHires: state.getSettings().biliHires !== false,
  };
  if (platformAuth) ctx.kuwoCookie = await platformAuth.getCookieHeader('kuwo');
  if (platformAuth) ctx.kugouCookie = await platformAuth.getCookieHeader('kugou');
  if (platformAuth) ctx.neteaseCookie = await platformAuth.getCookieHeader('netease');
  if (platformAuth) ctx.biliCookie = await platformAuth.getCookieHeader('bilibili');
  let r = null;
  let kind = 'audio';
  if (song.mvId) {
    if (song.platform === 'qq') {
      if (opts.announce) notify('正在解析 QQ 音乐 MV…', 'ok');
      // 优先走官方 GetMvUrls 接口，能拿到 480/720/1080 多档；失败再退回网页抓流
      r = await resolveQqMvViaApi(song.mvId, quality, ctx.cookie);
      if (!r?.ok) r = await resolveQqMvViaWeb(song.mvId, quality);
      // 接口返回 ok 不代表直链可播：QQ 的 MV vkey 也会偶发 403/404。
      // 这里探测一次，失效就如实报错；MV 不做跨平台兜底，各源只用自己的结果。
      if (r?.ok) {
        const playable = await probeMediaUrl(r.url, { referrer: r.referrer, userAgent: r.userAgent });
        if (playable === false) r = { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: 'QQ MV 直链不可用' };
      }
    } else if (song.platform === 'kuwo') {
      // 酷我适配层只提供音频；MV 走网页 openapi 取官方 mp4
      if (opts.announce) notify('正在解析酷我 MV…', 'ok');
      r = await resolveKuwoMvViaWeb(song.mvId, quality);
    } else {
      // B站走平台账号里的专项清晰度（4K/1080P+/1080P…），其余平台仍用通用 MV 清晰度
      const mvQuality = song.platform === 'bilibili' ? ctx.biliQuality : quality;
      r = await onlinePlatforms.resolveMv(song.mvId, song.platform, { quality: mvQuality }, ctx);
    }
    if (r.ok) kind = 'mv';
    else if (r.reason === 'AUTH_REQUIRED' || r.reason === 'AUTH_EXPIRED') return r;
    else if (song.platform === 'bilibili') {
      // B站视频解析失败时退回它自己的纯音频流（同源，不是跨平台兜底）
      const audio = await onlinePlatforms.resolveAudio(song.mvId || song.id, 'bilibili', {}, ctx);
      if (audio.ok) { r = audio; kind = 'audio'; }
    }
    // MV 不做跨平台兜底：解析失败就如实报错，由用户换平台/换歌
  }
  if (!r?.ok) {
    if (song.mvId) return r || { ok: false, reason: 'NO_PLAYABLE_RESOURCE', error: 'MV 地址获取失败' };
    if (song.platform === 'netease') {
      // 已登录网易云：优先取网易云自己的音频直链（原唱，且和网易云歌词时间轴一致）
      if (ctx.cookie) {
        const own = await onlinePlatforms.resolveAudio(song.platformId || song.id, 'netease', {
          level: ctx.preferHighBitrate ? 'exhigh' : 'standard',
        }, ctx);
        if (own.ok) { r = own; kind = 'audio'; }
      }
    } else {
      r = await onlinePlatforms.resolveAudio(song.platformId || song.id, song.platform,
        {
          duration: Number(song.duration) || 0, requiresVip: song.requiresVip === true,
          title: song.title || song.name || '', artist: song.singer || song.artist || '',
        }, ctx);
      kind = 'audio';
    }
    // 统一兜底链：主平台 → 酷我 → 酷狗 → 网易云 → B站（高码率优先由兜底链内部判定）
    r = await resolveAudioWithFullFallback(song, r, ctx);
    if (r?.ok) kind = 'audio';
  }
  return r?.ok ? { ok: true, resolved: r, kind } : r;
}

function resolveOnlineResourceCached(song, opts = {}) {
  const key = onlineJobKey(song);
  return runOnlineJob(onlineResolveJobs, key, () => resolveOnlineResource(song, opts));
}

/**
 * 预缓存一首在线歌曲。这个函数只被后台调用，绝不能阻塞点歌 IPC。
 */
async function prefetchOnlineItem(song) {
  const hintKind = cacheKindForSong(song);
  if (!isKindCacheEnabled(hintKind, state.getSettings())) {
    updateOnlineTask(song, { phase: hintKind === 'mv' ? 'hls' : 'streaming', percent: 0, kind: hintKind, error: '' });
    return { ok: true, stream: true, skipped: true, kind: hintKind };
  }
  const cached = findOnlineCache(song);
  if (cached) {
    updateOnlineTask(song, { phase: 'done', percent: 100, kind: cached.kind, cached: true, error: '' });
    return { ok: true, cached: true, path: cached.path, kind: cached.kind };
  }
  updateOnlineTask(song, { phase: 'resolving', percent: 0, error: '' });
  const prepared = await resolveOnlineResourceCached(song, { announce: false });
  if (!prepared.ok) {
    const message = prepared.message || prepared.error || '在线地址解析失败';
    updateOnlineTask(song, { phase: 'failed', error: message });
    return { ...prepared, message };
  }
  if (!isKindCacheEnabled(prepared.kind, state.getSettings())) {
    updateOnlineTask(song, { phase: isHlsUrl(prepared.resolved.url) ? 'hls' : 'streaming', percent: 0, kind: prepared.kind, error: '' });
    return { ok: true, stream: true, skipped: true, url: prepared.resolved.url, kind: prepared.kind };
  }
  if (isHlsUrl(prepared.resolved.url)) {
    updateOnlineTask(song, { phase: 'downloading', percent: 0, kind: prepared.kind, error: '' });
    return cacheOnlineMedia(song, prepared.resolved, prepared.kind);
  }
  updateOnlineTask(song, { phase: 'downloading', percent: 0, kind: prepared.kind, error: '' });
  return cacheOnlineMedia(song, prepared.resolved, prepared.kind);
}

/**
 * 预缓存已点列表里接下来要唱的在线歌曲。
 * 用户点歌后立即返回，下载在后台进行；轮到它时优先命中本地缓存。
 */
/** 预下载深度：-1 = 不限制（所有等待曲目）；否则取等待队列最前面的 N 首 */
function prefetchLimit(settings) {
  const raw = Number(settings?.prefetchDepth);
  if (raw < 0) return Infinity;
  return Math.max(0, Math.floor(raw || 0));
}

function prefetchOnlineQueue() {
  if (!state || !platformAuth) return { queued: 0 };
  const settings = state.getSettings();
  // 队列预下载与「起播方式」无关：即使选了「立刻播」，等待中的歌也要后台缓存。
  const depth = prefetchLimit(settings);
  if (!depth) return { queued: 0 };
  const waiting = state.getQueue()
    .filter((q) => q.status === 'waiting' && (q.online || q.playSource === 'online' || q.platform))
    .map((q) => {
      const song = {
        id: q.songId, name: q.name, title: q.title || q.name, singer: q.singer,
        artist: q.artist || q.singer, lang: q.lang, playSource: 'online', online: true,
        platform: q.platform, platformId: q.platformId, mvId: q.mvId, playMode: q.playMode,
        cover: q.cover, duration: q.duration,
      };
      const kind = cacheKindForSong(q);
      return { song, kind, key: onlineJobKey(song) + ':' + kind };
    });
  // "接下来 N 首" = 等待队列最前面的 N 首（已缓存的也算名额）；"不限制" = 全部等待曲目
  const scope = depth === Infinity ? waiting : waiting.slice(0, depth);
  let queued = 0;
  for (const item of scope) {
    if (!isKindCacheEnabled(item.kind, settings)) continue;
    if (findOnlineCache(item.song)) continue;
    if (prefetchingOnline.has(item.key) || onlineDownloadJobs.has(item.key)) continue;
    prefetchingOnline.add(item.key);
    queued += 1;
    prefetchOnlineItem(item.song).catch((e) => {
      console.warn('[online-cache] 预缓存失败:', item.song.name, e.message);
    }).finally(() => {
      prefetchingOnline.delete(item.key);
      // 只补同一范围内未完成的；不会越过"接下来 N 首"去缓存后面的歌
      setTimeout(() => prefetchOnlineQueue(), 0);
    });
  }
  return { queued };
}

/**
 * 在线播放。
 *
 * 关键时序：
 *   1. 有本地缓存 -> 直接播本地；
 *   2. 没有缓存 -> 只等“取地址”这一步，立刻起播在线流；
 *   3. 整段缓存交给后台，绝不 await 下载完成。
 *
 * 这样首次播放响应快，第二次点同一首时缓存已经落盘；同时点歌入队会提前触发预缓存。
 */
/**
 * 酷我会员曲：先核对登录账号权益，再决定能不能播。
 * convert_url3 对会员曲未登录时也会返回 200，但给的是十几秒试听，不能当完整可播。
 */
async function ensureKuwoVipPermission(song) {
  if (song?.platform !== 'kuwo') return { ok: true };
  let needVip = song.requiresVip === true;
  if (!needVip && (song.title || song.name)) {
    try {
      const kw = [song.title || song.name, song.singer || song.artist].filter(Boolean).join(' ');
      const r = await ktvApi.onlinePlatforms.searchPlatform('kuwo', kw, { page: 1, pageSize: 20 }, {});
      const hit = (r.songs || []).find((x) => String(x.id) === String(song.platformId || song.id));
      needVip = hit?.requiresVip === true;
    } catch { /* 查不到就按非会员曲处理 */ }
  }
  if (!needVip) return { ok: true };
  const cookie = platformAuth ? await platformAuth.getCookieHeader('kuwo') : '';
  let vip = { ok: false, loggedIn: false, vip: false, error: '未登录酷我账号' };
  try { vip = await ktvApi.onlinePlatforms.checkKuwoVip({ cookie }); } catch { /* 用默认拒绝 */ }
  if (vip.vip === true) return { ok: true, vip: true };
  // 酷我网页权益接口经常拒绝第三方请求（The request is illegal!）：
  // 这种"未确认"不要直接拦，交给后面的试听片段检测来核对真实权限。
  if (vip.ok === false && vip.loggedIn !== false) return { ok: true, vipUnknown: true };
  const title = song.title || song.name || '这首歌';
  const artist = song.singer || song.artist || '';
  const msg = vip.loggedIn
    ? `《${title}${artist ? ' - ' + artist : ''}》是酷我会员歌曲，当前登录账号没有会员权限，只能试听片段。请用有会员的酷我账号登录，或换其他平台播放。`
    : `《${title}${artist ? ' - ' + artist : ''}》是酷我会员歌曲，当前未登录酷我账号，只能试听片段。请登录有会员的酷我账号，或换其他平台播放。`;
  // 只提示，不拦截：没有会员时也照常播放试听片段，歌词/封面照常加载
  notify(msg, 'warn');
  return { ok: true, preview: true, warning: msg };
}

async function resolveOnlineAndPlay(song) {
  try {
    const vipCheck = await ensureKuwoVipPermission(song);
    if (!vipCheck.ok) return vipCheck;
    // 搜索结果/历史可能没带封面：按选曲平台 id 精确补，避免封面服务按歌名猜错版本
    if ((song.playSource === 'online' || song.online) && !(song.coverRemote || song.cover)) {
      const preciseCover = await fetchOnlineCoverForSong(song);
      if (preciseCover) song = { ...song, cover: preciseCover, coverRemote: preciseCover };
    }
    const cacheSettings = state.getSettings();
    let cached = findOnlineCache(song);
    // 关闭了这种媒体的本地缓存：不读取旧缓存，直接走在线流
    if (cached && !isKindCacheEnabled(cached.kind, cacheSettings)) cached = null;
    // 之前解析失败回退别的平台留下的缓存：不要让它继续冒充用户所选平台的原生音源。
    // 删掉后重新走一次原生解析（原生真不可用时还会再次回退并提示）。
    // 网易云→酷我是产品允许的音频兜底，所以这里只处理非网易云所选平台。
    if (cached && isForeignSourceCache(song, readOnlineCacheMeta(cached.path))) {
      try {
        fs.rmSync(cached.path, { force: true });
        fs.rmSync(onlineCacheMetaPath(cached.path), { force: true });
      } catch { /* 忽略 */ }
      cached = null;
    }
    // 旧版 B站兜底可能误选了「和声伴奏」视频，而且元数据没记标题。
    // 这类缓存必须重新解析：新逻辑会剔除伴奏/纯音乐候选，只挑有人声的版本。
    if (cached && cached.kind === 'audio') {
      const meta = readOnlineCacheMeta(cached.path);
      const title = String(meta?.audioTitle || '');
      const vocalLess = /(伴奏|纯音乐|和声|无人声|inst(?:rumental)?|karaoke|鼓谱|音高测量)/i.test(title);
      const srcParts = String(meta?.source || '').split('-');
      const fallbackLike = srcParts.length > 1 && AUDIO_FALLBACK_ORDER.includes(srcParts[1]) && srcParts[0] !== srcParts[1];
      // 旧逻辑兜底时没记 audioTitle，无法确认是不是人声版；宁可重解析，也不继续播可能是伴奏的旧缓存
      const staleFallback = (!meta?.audioPlatform && (meta?.source === 'kuwo-bilibili' || /^qq-kuwo/.test(String(meta?.source || ''))))
        || (fallbackLike && !meta?.audioTitle);
      if (staleFallback || ((meta?.source === 'kuwo-bilibili' || /^qq-kuwo-bilibili/.test(String(meta?.source || ''))) && vocalLess)) {
        const stalePath = cached.path;
        cached = null;
        try { fs.rmSync(stalePath, { force: true }); } catch { /* 正在播放就下次再清 */ }
        try { fs.rmSync(onlineCacheMetaPath(stalePath), { force: true }); } catch { /* 忽略 */ }
      }
    }
    // 酷我会员曲即使只给试听片段也照常播放，歌词/封面照常加载
    // 网易云已登录时：旧缓存如果来自酷我回退（翻唱/其他版本），丢弃并重新取网易云原唱
    if (cached && song.platform === 'netease' && cached.kind === 'audio') {
      const meta = readOnlineCacheMeta(cached.path);
      const cookie = platformAuth ? await platformAuth.getCookieHeader('netease') : '';
      if (cookie && meta && meta.source !== 'netease-audio') {
        try { fs.rmSync(cached.path, { force: true }); fs.rmSync(onlineCacheMetaPath(cached.path), { force: true }); } catch { /* 忽略 */ }
        cached = null;
      }
    }
    let resolved = null;
    let kind = cached?.kind || 'audio';
    if (cached) {
      updateOnlineTask(song, { phase: 'done', percent: 100, kind, cached: true, error: '' });
    } else {
      updateOnlineTask(song, { phase: 'resolving', percent: 0, error: '' });
      const prepared = await resolveOnlineResourceCached(song, { announce: true });
      if (!prepared.ok) {
        const message = prepared.message || prepared.error || '在线地址解析失败';
        if (prepared.reason === 'VIP_REQUIRED') notify(message, 'warn');
        updateOnlineTask(song, { phase: 'failed', error: message });
        currentSong = null;
        return { ...prepared, message };
      }
      resolved = prepared.resolved;
      if (resolved?.warning) notify(resolved.warning, 'warn');
      kind = prepared.kind;
      // 解析完成后缓存可能已被后台预缓存任务写好，再查一次避免白白走流。
      cached = findOnlineCache(song);
      if (cached && !isKindCacheEnabled(cached.kind, cacheSettings)) cached = null;
      if (cached) kind = cached.kind;
      // 起播方式：先缓存再播 → 在线源也等完整缓存落盘后再开始；立刻播 → 能直连就边下边播。
      // 4K/Hi-Res 合流以及 libVLC 不支持直连的片源仍然必须缓存后才能播。
      if (!cached && resolved) {
        const cacheEnabled = isKindCacheEnabled(kind, cacheSettings);
        const canStream = !resolved.needsMerge && !!(resolved.referrer && player.supportsStreamHeaders?.());
        const mustCache = resolved.needsMerge || (resolved.needsDownload && !canStream);
        if (cacheEnabled && (cacheSettings.cacheBeforePlay === true || mustCache)) {
          updateOnlineTask(song, { phase: 'downloading', percent: 0, kind, error: '' });
          try {
            // 走 cacheOnlineMedia 复用预缓存任务，避免预缓存和播放各下载一份
            const dl = await cacheOnlineMedia(song, resolved, kind);
            if (dl?.ok && dl.path) {
              cached = { kind: dl.kind || kind, path: dl.path, filename: dl.filename };
              kind = cached.kind;
            }
          } catch (e) {
            const message = '在线下载失败：' + e.message;
            updateOnlineTask(song, { phase: 'failed', error: message });
            currentSong = null;
            return { ok: false, message };
          }
        }
      }
    }
    const sourceUrl = cached ? cached.path : resolved.url;
    const cachedFile = cached ? path.basename(cached.path) : null;
    if (cached) {
      updateOnlineTask(song, { phase: 'done', percent: 100, kind, cached: true, error: '' });
    } else {
      updateOnlineTask(song, { phase: isHlsUrl(resolved.url) ? 'hls' : 'streaming', percent: 0, kind, error: '' });
    }
    // 歌词要对齐到「实际播放的音源」：网易云回退酷我 → 用酷我该曲目的歌词；QQ MV 回退网易云 → 用网易云那首的歌词
    const cachedMeta = cached ? readOnlineCacheMeta(cached.path) : null;
    const lyricInfo = (cachedMeta?.originPlatform && cachedMeta?.originId)
      ? { lyricPlatform: String(cachedMeta.originPlatform), lyricId: String(cachedMeta.originId), kuwoId: '' }
      : resolved
        ? onlineLyricInfo(song, resolved)
        : (cachedMeta?.lyricPlatform
        ? { lyricPlatform: cachedMeta.lyricPlatform, lyricId: cachedMeta.lyricId || '', kuwoId: cachedMeta.kuwoId || '' }
        : (cachedMeta?.sourcePlatform === 'kuwo'
          ? { lyricPlatform: 'kuwo', lyricId: cachedMeta.kuwoId || '', kuwoId: cachedMeta.kuwoId || '' }
          : onlineLyricInfo(song, null)));
    // 不自动加歌词偏移：时长差只作提示，逐歌偏移完全交给用户在播放界面手动调
    const finalAudioPlatform = resolved?.platform || cachedMeta?.audioPlatform || resolved?.fallbackPlatform || cachedMeta?.sourcePlatform || song.platform || '';
    const deltaSec = (resolved?.duration && song.duration)
      ? Math.round(Number(resolved.duration) - Number(song.duration))
      : Number(cachedMeta?.durationDelta || 0);
    let videoQuality = resolved?.videoQuality
      || (kind === 'mv' ? (resolved?.quality || cachedMeta?.videoQuality || cachedMeta?.quality || '') : '');
    let audioQuality = resolved?.audioQuality || cachedMeta?.audioQuality || '';
    if (kind === 'audio' && !audioQuality) {
      const q = resolved?.quality ?? cachedMeta?.quality;
      if (q !== null && q !== undefined && q !== '') {
        const s = String(q);
        audioQuality = /^\d+$/.test(s) ? `${s}kbps` : s;
      }
    }
    if (!audioQuality && kind === 'audio' && !cached && resolved?.url) {
      audioQuality = await estimateAudioBitrate(resolved.url, resolved.duration || song.duration, await resolvedMediaHeaders(song, resolved));
    }
    if (cached) {
      // 缓存命中：用 ffmpeg 探测文件真实视频清晰度 / 音频编码码率，并回写旧元数据
      const probed = await probeMediaQuality(cached.path);
      if (probed) {
        if (probed.video && kind === 'mv' && (finalAudioPlatform === 'bilibili' || !looksLikeResolution(videoQuality))) videoQuality = probed.video;
        if (probed.audio && !audioQuality) audioQuality = probed.audio;
        if (cachedMeta && ((videoQuality && cachedMeta.videoQuality !== videoQuality) || (audioQuality && cachedMeta.audioQuality !== audioQuality))) {
          try {
            fs.writeFileSync(onlineCacheMetaPath(cached.path), JSON.stringify({
              ...cachedMeta,
              quality: videoQuality || cachedMeta.quality || '',
              videoQuality: videoQuality || cachedMeta.videoQuality || '',
              audioQuality: audioQuality || cachedMeta.audioQuality || '',
            }));
          } catch { /* 忽略 */ }
        }
      }
    }
    const resolvedQuality = (kind === 'mv' ? videoQuality : (audioQuality || videoQuality)) || null;
    currentSong = {
      ...song, name: song.name || '在线歌曲', playSource: 'online',
      cover: bestCoverFor(song),
      coverRemote: /^https?:\/\//i.test(String(song.coverRemote || song.cover || '')) ? String(song.coverRemote || song.cover) : '',
      mediaKind: kind, cachedFile, quality: resolvedQuality,
      videoQuality: videoQuality || '', audioQuality: audioQuality || '',
      lyricUrl: song.lyricUrl || cachedMeta?.lyricUrl || '',
      lyricPlatform: lyricInfo.lyricPlatform, lyricId: lyricInfo.lyricId, kuwoId: lyricInfo.kuwoId || undefined,
      // 界面要显示“实际音频来自哪个平台”，而不是用户选的平台
      audioPlatform: finalAudioPlatform,
      audioSource: resolved?.source || cachedMeta?.source || '',
      audioTitle: resolved?.fallbackTitle || cachedMeta?.audioTitle
        || (finalAudioPlatform === 'bilibili' ? String(song.name || song.title || '') : ''),
      durationDelta: deltaSec || null,
    };
    supervisor.setSong(currentSong);
    const isStream = !cached;
    // online: true 让 mpv 知道这是在线源的立体声混音：伴唱走中置衰减（缓存前后都生效）
    // referrer/userAgent：B站 CDN 校验 Referer，按片源传给 mpv；其他源为空/默认 UA
    player.load(sourceUrl, {
      accomp: 0, isStream, online: true,
      referrer: resolved?.referrer || '', userAgent: resolved?.userAgent || '',
    });
    player.play();
    // MV 在线流：不阻塞起播，后台用 ffmpeg 探测真实分辨率/音频码率，拿到后刷新悬停提示
    if (kind === 'mv' && !cached && resolved?.url && (!audioQuality || !looksLikeResolution(videoQuality))) {
      (async () => {
        try {
          const probed = await probeRemoteMediaQuality(resolved.url, await resolvedMediaHeaders(song, resolved));
          if (!probed || currentSong?.id !== song.id) return;
          let changed = false;
          if (probed.video && !looksLikeResolution(currentSong.videoQuality)) { currentSong.videoQuality = probed.video; changed = true; }
          if (probed.audio && !currentSong.audioQuality) { currentSong.audioQuality = probed.audio; changed = true; }
          if (changed) {
            if (!currentSong.quality) currentSong.quality = currentSong.videoQuality || currentSong.audioQuality;
            pushStatus();
          }
        } catch { /* 探测失败保留原值 */ }
      })();
    }
    afterSourceReady(currentSong, sourceUrl, isStream);
    if (!cached && resolved && isKindCacheEnabled(kind, cacheSettings)) {
      cacheOnlineMedia(song, resolved, kind).then((r) => {
        if (r?.ok && r.path) switchCurrentToLocalCache(song, { kind: r.kind || kind, path: r.path });
      }).catch((e) => {
        notify('在线缓存失败，下次仍会重新获取：' + e.message, 'warn');
      });
    }
    return {
      ok: true, song: currentSong, source: 'online', url: sourceUrl,
      quality: resolved?.quality, kind, cached: !!cached,
    };
  } catch (e) {
    // 用户主动切歌/立即唱取消下载时不要报"缓存失败"
    if (!/下载已取消/.test(String(e?.message || ''))) {
      updateOnlineTask(song, { phase: 'failed', error: e.message || '播放失败' });
    }
    currentSong = null;
    return { ok: false, message: e.message };
  }
}

function waitForAdvanceIdle(timeoutMs = 8000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (!advancing || Date.now() >= deadline) return resolve(!advancing);
      setTimeout(tick, 100);
    };
    tick();
  });
}

function scheduleOnlinePlayback({ skipCurrent = false } = {}) {
  setTimeout(async () => {
    try {
      // 立即唱只等很短时间；如果上一首卡在必须缓存的下载里，就登记插队请求，
      // 不让用户点歌无声无息地丢掉。
      const idle = await waitForAdvanceIdle(skipCurrent ? 1500 : 8000);
      if (!idle && skipCurrent) {
        await onSongFinished('skip');
        return;
      }
      const st = player.getStatus();
      const busy = !!st.filePath && st.stateName !== 'Ended' && st.stateName !== 'Stopped';
      if (skipCurrent && busy) await onSongFinished('skip');
      else await playNextInQueue();
    } catch (e) {
      notify('在线播放启动失败：' + e.message, 'warn');
    }
  }, 0);
}

async function orderOnlineItem(item, opts = {}) {
  const song = normalizeOnlineSong(item || {});
  if (!song.platform || !song.id) return { ok: false, message: '缺少在线曲目信息' };
  const meta = onlinePlatforms.listPlatforms().find((p) => p.id === song.platform);
  const cookie = platformAuth ? await platformAuth.getCookieHeader(song.originPlatform || song.platform) : '';
  if (meta?.needsAuth && !cookie) {
    return { ok: false, reason: 'AUTH_REQUIRED', platform: song.platform, message: '请先登录该平台账号' };
  }
  const r = state.addToQueue(song, { ...opts, next: opts.playNow ? true : opts.next });
  if (r.duplicate) {
    const sameKind = String(r.existing?.mvId || '') === String(song.mvId || '');
    const curSameKind = String(currentSong?.mvId || '') === String(song.mvId || '');
    if (!sameKind || (r.existing?.status === 'playing' && currentSong?.id === song.id && !curSameKind)) {
      // 同曲但音频/MV 模式不同：移除旧类型条目，按新模式重新入队并立即切过去
      state.removeFromQueue(r.existing.entryId);
      const again = state.addToQueue(song, { next: true });
      updateOnlineTask(song, { phase: 'queued', percent: 0, error: '' });
      prefetchOnlineQueue();
      scheduleOnlinePlayback({ skipCurrent: r.existing?.status === 'playing' });
      return { ok: true, entry: again.entry, song, kind: song.mvId ? 'mv' : 'audio', preparing: true, willPlay: true, moved: true };
    }
    if (!opts.playNow) {
      return { ok: false, duplicate: true, song, message: `《${song.name}》已经在已点列表里了` };
    }
    // 双击已点里的在线歌，或在已点列表里再点“立即唱”：
    // 当前就是它 -> 从头重播；只是等待中 -> 移到当前之后并立即切过去。
    if (r.existing?.status === 'playing' && currentSong?.id === song.id && curSameKind) {
      player.seek(0);
      player.play();
      updateOnlineTask(song, { phase: 'streaming', percent: 0, error: '' });
      return { ok: true, replay: true, song, kind: song.mvId ? 'mv' : 'audio', startedImmediately: true };
    }
    if (r.existing?.status === 'waiting') {
      state.removeFromQueue(r.existing.entryId);
      const again = state.addToQueue(song, { next: true });
      updateOnlineTask(song, { phase: 'queued', percent: 0, error: '' });
      prefetchOnlineQueue();
      scheduleOnlinePlayback({ skipCurrent: true });
      return { ok: true, entry: again.entry, song, kind: song.mvId ? 'mv' : 'audio', preparing: true, willPlay: true, moved: true };
    }
    return { ok: false, duplicate: true, song, message: `《${song.name}》正在播放，不能重复点` };
  }

  // 先返回、再干活：点歌和“立即唱”的 IPC 不能在 QQ MV 抓流/整段下载上等待。
  // 预缓存会覆盖接下来 prefetchDepth 首在线歌，轮到它们时优先直接播本地文件。
  updateOnlineTask(song, { phase: 'queued', percent: 0, error: '' });
  prefetchOnlineQueue();
  const st = player.getStatus();
  const busy = !!st.filePath && st.stateName !== 'Ended' && st.stateName !== 'Stopped';
  const shouldStart = opts.playNow || !busy;
  if (shouldStart) scheduleOnlinePlayback({ skipCurrent: opts.playNow && busy });
  return {
    ok: true, entry: r.entry, song,
    kind: song.mvId ? 'mv' : 'audio',
    startedImmediately: false,
    preparing: shouldStart,
    willPlay: shouldStart,
  };
}

async function resolveAndPlay(song) {
  if (song.playSource === 'online' || song.platform) return resolveOnlineAndPlay(song);
  let filePath = resolveMediaInRoots(song.filename);
  if (filePath) {
    const dec = await ensureDecrypted(filePath);
    if (dec.suspect) {
      // 旧缓存：早期版本把加密 TS 直接重封装过，容器合法但内容是密文 → 必须重下
      notify(`《${song.name}》的旧缓存片源异常，正在重新下载…`, 'warn');
      const got = await downloads.fetchNow(song, { force: true });
      const again = got.ok ? resolveMediaInRoots(song.filename) : null;
      if (again) filePath = again;
      else notify('重新下载失败，将直接播放（画面可能有马赛克）', 'warn');
    }
    currentSong = { ...song, playSource: 'local', cover: bestCoverFor(song) };
    supervisor.setSong(currentSong);
    player.load(filePath, { accomp: song.accomp });
    player.play();
    afterSourceReady(currentSong, filePath, false);
    return { ok: true, song: currentSong, source: 'local', filePath };
  }

  // 没有配置麦动取流服务时，不直接报 NO_PROVIDER：先用在线源严格匹配兜底播放
  if (!ktvApi.availableProviders().length) {
    return playCatalogSongViaOnline(song);
  }

  // 设置里要求『先缓存再播』时，先把片源下载并修复完再开始，
  // 这样第一次唱就是顺的（代价是起播前要等几秒到十几秒）。
  //
  // ⚠️ maidong 的片源是**迅雷加密 TS**，直接流式播等于把密文喂给播放器（周期性马赛克）。
  // 所以这类片源**强制**先下载 + 解密，不管设置里怎么选。
  if (state.getSettings().cacheBeforePlay || needsDecryptBeforePlay(song)) {
    notify(`正在缓存《${song.name}》…`, 'ok');
    const got = await downloads.fetchNow(song);
    const local = got.ok ? resolveMediaInRoots(song.filename) : null;
    if (local) {
      currentSong = { ...song, playSource: 'local', cover: bestCoverFor(song) };
      supervisor.setSong(currentSong);
      assLyricsActive = false;
      player.load(local, { accomp: song.accomp });
      player.play();
      afterSourceReady(currentSong, local, false);
      return { ok: true, song: currentSong, source: 'local', filePath: local };
    }
    notify(`《${song.name}》缓存失败，改为直接播放：${got.error || '未知原因'}`, 'warn');
    // 落回在线直连
  }

  try {
    const r = await ktvApi.resolvePlayUrl(song);
    currentSong = { ...song, playSource: 'online', provider: r.provider, expiresAt: r.expiresAt };
    supervisor.setSong(currentSong);
    player.load(r.url, { accomp: song.accomp, isStream: true });
    player.play();
    // 播放不等人：后台把这个片源缓存下来，下次点同一首直接播本地
    try { downloads.enqueue(song); } catch (e) { console.warn('[downloads] 入队失败:', e.message); }
    // 在线流这里不做分离：分离器只认本地文件，等缓存完成后再说
    return { ok: true, song: currentSong, source: 'online', url: r.url, provider: r.provider, expiresAt: r.expiresAt };
  } catch (err) {
    currentSong = null;
    return {
      ok: false,
      reason: err.code === 'NO_PROVIDER' ? 'NO_PROVIDER' : 'RESOLVE_FAILED',
      song,
      message: `《${song.name}》无法播放：${err.message}`,
    };
  }
}

/**
 * 预下载队列里接下来要唱的几首。
 *
 * 不预下载的话，"点歌 → 排队 → 轮到才开下 → 边下边播"这条路在网络上稍差时
 * 就是实打实的卡顿；预下载之后轮到它时已经是本地文件，起播只要几十毫秒。
 *
 * 只取 waiting 里最前面的 N 首（N = 设置里的 prefetchDepth）：
 * 用户可能点完又删，预下载太深会白烧带宽和磁盘。
 */
/**
 * 队列预分离：把队列里接下来几首**已经下载到本地**的片源提前分离好。
 *
 * 之前是"播到才分离" —— 轮到那首时伴奏还没做好，用户切「伴唱」会没反应
 * （要么等，要么那首就没伴唱）。原来不敢提前做是因为 CPU 分离一首要 80 秒，
 * 一直占着 CPU 影响播放；现在 GPU 十几秒就完事，提前做完全划算。
 *
 * 仍然**串行**（autoSeparate 内部靠 separatingFor 串行），只对本地文件做；
 * 没下载完的等下载回调再来一次。
 */
let preseparating = false;
async function preseparateQueue() {
  if (preseparating || !state || !downloads) return { queued: 0 };
  const st = state.getSettings();
  if (!st.separationMode || st.separationMode === 'off') return { queued: 0 };
  // 最多提前做 3 首：再多也只是白占磁盘；不限制预下载时同样只提前分离 3 首
  const rawDepth = Number(st.prefetchDepth) || 0;
  const depth = rawDepth < 0 ? 3 : Math.min(rawDepth, 3);
  if (depth <= 0) return { queued: 0 };

  const items = state.getQueue().filter((x) => x.status === 'waiting').slice(0, depth);
  const todo = [];
  for (const q of items) {
    const file = resolveMediaInRoots(q.filename);
    if (!file) continue;                          // 还没下完
    if (separator.hasAccompaniment(file)) continue; // 已经有了
    todo.push({ file, song: { id: q.songId, name: q.name } });
  }
  if (!todo.length) return { queued: 0 };

  preseparating = true;
  try {
    for (const it of todo) {
      // 播到这首了就不用提前做了（autoSeparate 自己会处理）
      if (originalSource === it.file) continue;
      await autoSeparate(it.file, it.song);
    }
  } finally {
    preseparating = false;
  }
  return { queued: todo.length };
}
/**
 * 没有麦动取流服务时，曲库歌曲实际是通过在线兜底播放的。
 * 以前这里直接 return，导致「队列预下载」对曲库歌完全无效；现在按播放时同一套匹配先解析再预缓存。
 */
async function prefetchCatalogFallbackQueue() {
  if (!downloads || !state || fallbacksDisabled()) return { queued: 0 };
  const settings = state.getSettings();
  // 队列预下载与「起播方式」无关：即使选了「立刻播」，等待中的歌也要后台缓存。
  const depth = prefetchLimit(settings);
  if (!depth) return { queued: 0 };
  const waitingCatalog = state.getQueue().filter((q) => q.status === 'waiting' && !q.online && q.playSource !== 'online' && !q.platform);
  const items = depth === Infinity ? waitingCatalog : waitingCatalog.slice(0, depth);
  let queued = 0;
  for (const q of items) {
    try {
      const hit = await findCatalogOnlineCandidate({ id: q.songId, name: q.name, singer: q.singer });
      if (!hit?.picked) continue;
      const kind = cacheKindForSong(hit.picked);
      if (!isKindCacheEnabled(kind, settings)) continue;
      if (findOnlineCache(hit.picked) || onlineDownloadJobs.has(onlineJobKey(hit.picked))) continue;
      queued += 1;
      prefetchOnlineItem(hit.picked).catch((e) => {
        console.warn('[online-cache] 曲库兜底预缓存失败:', hit.picked.name, e.message);
      });
    } catch (e) { console.warn('[online-cache] 曲库兜底候选解析失败:', q.name, e.message); }
  }
  return { queued };
}

async function prefetchQueue() {
  if (!downloads || !state) return { queued: 0 };
  // 没有配置麦动取流服务时，曲库歌曲走在线兜底：预下载也要走在线缓存，而不是直接放弃
  if (!ktvApi.availableProviders().length) return prefetchCatalogFallbackQueue();
  const depth = prefetchLimit(state.getSettings());
  if (!depth) return { queued: 0 };
  const waitingCatalog = state.getQueue().filter((x) => x.status === 'waiting');
  const items = depth === Infinity ? waitingCatalog : waitingCatalog.slice(0, depth);
  let queued = 0;
  for (const q of items) {
    try {
      const r = downloads.enqueue({ id: q.songId, filename: q.filename, name: q.name });
      if (r.queued) queued++;
    } catch (e) { console.warn('[downloads] 预下载入队失败:', e.message); }
  }
  return { queued };
}

/**
 * 点歌入队。主机界面（IPC）和**局域网手机点歌**（HTTP）共用这一条路径，
 * 保证去重、排队、起播、缓存的行为完全一致。
 */
/** 在线曲目不在本地曲库里：从队列/历史/在线收藏里还原元数据，避免查曲库拿到 404 */
function onlineSongFromSavedMeta(songId) {
  if (!String(songId || '').startsWith('online:')) return null;
  if (currentSong?.id === songId) return { ...currentSong };
  const fromQueue = state.getQueue().find((q) => q.songId === songId);
  if (fromQueue) return songFromEntrySync(fromQueue);
  const h = state.getHistory().find((x) => x.songId === songId);
  if (h) {
    return {
      id: h.songId, name: h.name || h.title || '', title: h.title || h.name || '',
      singer: h.singer || h.artist || '', artist: h.artist || h.singer || '',
      playSource: 'online', platform: h.platform, platformId: h.platformId,
      mvId: h.mvId || null, cover: h.cover || '', coverRemote: h.cover || '',
      duration: Number(h.duration) || 0, online: true,
      lyricUrl: h.lyricUrl || '', requiresVip: h.requiresVip === true,
    };
  }
  const m = /^online:([^:]+):(.+)$/.exec(String(songId));
  if (m) {
    const save = state.getOnlineSaves().find((x) => onlineKey(x) === `${m[1]}:${m[2]}`);
    if (save) {
      return {
        id: songId, name: save.title || '', title: save.title || '',
        singer: save.artist || '', artist: save.artist || '',
        playSource: 'online', platform: save.platform, platformId: save.id,
        mvId: save.mvId || null, cover: save.cover || '', coverRemote: save.cover || '',
        duration: Number(save.duration) || 0, online: true,
      };
    }
  }
  return null;
}

/** 同步版队列条目还原（songFromEntry 是 async，这里只需要字段快照） */
function songFromEntrySync(entry) {
  return {
    id: entry.songId, name: entry.name || entry.title || '', title: entry.title || entry.name || '',
    singer: entry.singer || entry.artist || '', artist: entry.artist || entry.singer || '',
    lang: entry.lang || '', filename: entry.filename || '', accomp: entry.accomp || 0,
    playSource: entry.playSource, platform: entry.platform, platformId: entry.platformId,
    mvId: entry.mvId || null, originPlatform: entry.originPlatform || '', originId: entry.originId || '',
    lyricUrl: entry.lyricUrl || '', requiresVip: entry.requiresVip === true,
    cover: entry.cover || '', coverRemote: entry.coverRemote || '', duration: Number(entry.duration) || 0,
    online: entry.playSource === 'online',
  };
}

async function songForOrderById(songId) {
  const saved = onlineSongFromSavedMeta(songId);
  if (saved) return saved;
  try {
    return await (await waitCatalog()).songById(songId);
  } catch (e) {
    // 在线曲目不落本地曲库，404 是预期的；返回空让上层给出"找不到"而不是抛出 IPC 错误
    if (String(songId || '').startsWith('online:')) return null;
    throw e;
  }
}

async function orderSongById(songId, opts = {}) {
  const song = await songForOrderById(songId);
  if (!song) return { ok: false, message: '找不到这首歌，请从搜索结果重新点歌' };
  const r = state.addToQueue(song, opts);
  // 已在队列里就不再排一次，否则"已点"列表会出现重复条目
  if (r.duplicate) {
    return { ok: false, duplicate: true, song, message: `《${song.name}》已经在已点列表里了` };
  }
  // 先预下载接下来要唱的（含刚点的这首），轮到它时就是本地文件了
  prefetchQueue();
  prefetchOnlineQueue();
  // 再把已经下好的那几首的伴奏提前分离（GPU 下一首十几秒）
  preseparateQueue();
  const st = player.getStatus();
  const busy = !!st.filePath && st.stateName !== 'Ended' && st.stateName !== 'Stopped';
  if (!busy) await playNextInQueue();
  return { ok: true, entry: r.entry, startedImmediately: !busy, song };
}

/** 立即唱：当前就是这首则从头重播；否则插到当前之后并立即切过去。 */
async function playNowById(songId) {
  let song = null;
  const queued = state.getQueue().find((q) => q.songId === songId && (q.status === 'waiting' || q.status === 'playing'));
  if (queued) song = await songFromEntry(queued);
  if (!song) song = onlineSongFromSavedMeta(songId);
  if (!song) song = await songForOrderById(songId);
  if (!song) return { ok: false, message: '找不到这首歌' };
  if (currentSong && currentSong.id === songId) {
    player.seek(0);
    player.play();
    return { ok: true, replay: true, song };
  }
  const existing = state.getQueue().find((q) => q.songId === songId && (q.status === 'waiting' || q.status === 'playing'));
  if (existing) state.removeFromQueue(existing.entryId);
  const r = state.addToQueue(song, { next: true });
  prefetchQueue();
  prefetchOnlineQueue();
  preseparateQueue();
  const st = player.getStatus();
  const busy = !!st.filePath && st.stateName !== 'Ended' && st.stateName !== 'Stopped';
  const played = busy ? await onSongFinished('skip') : await playNextInQueue();
  return { ok: true, entry: r.entry, song, started: played?.ok !== false };
}

/** 播放队列里的下一首。队列空则停止。 */
async function playNextInQueue() {
  if (advancing) return { ok: false, reason: 'BUSY' };
  const token = ++advanceToken;
  advancing = true;
  let retry = false;
  try {
    const entry = state.takeNext();
    if (!entry) {
      currentEntryId = null;
      // 注意：这里不要清 currentSong —— 队列空时播放器可能还在播（例如自动续播与
      // --play 同时触发、重复点歌等）。真正需要停止/清空由 onSongFinished 负责。
      return { ok: false, reason: 'QUEUE_EMPTY' };
    }
    // 切歌后立刻停掉上一首，别让旧歌继续响到新片源解析完；
    // 同时把界面切成下一首、进度归零，用户能看到"正在解析"而不是旧歌往下走。
    try { player.stop(); } catch { /* 播放器可能已停 */ }
    preparingNext = true;
    currentEntryId = entry.entryId;
    const song = await songFromEntry(entry);
    currentSong = { ...song, cover: bestCoverFor(song) };
    supervisor.setSong(currentSong);   // 清掉上一首的断点，避免新歌被续播到旧进度
    pushStatus();
    notify(`正在解析《${song.name}》…`, 'ok');
    preparingSong = song;
    const r = await resolveAndPlay(song);
    if (!r.ok) {
      notify(r.message || `《${song.name}》无法播放，已跳过`);
      retry = true;   // 不能在 finally 前递归：finally 会把 advancing 清掉，造成并发切歌
      return { ok: false, reason: 'RESOLVE_FAILED' };
    }
    return { ok: true, ...r };
  } finally {
    // token 变了说明已被"立即唱/切歌"强制接管，旧流程不能再改状态
    if (token === advanceToken) {
      advancing = false;
      preparingSong = null;
      preparingNext = false;
      pushStatus();
      if (retry) setTimeout(() => playNextInQueue(), 0);
    }
  }
}

/** 一首结束（自然播完或切歌）后的收尾。 */
async function onSongFinished(reason) {
  // 上一首还在准备（B站 DASH 合流等长下载）时，playNextInQueue 会返回 BUSY。
  // 这时不能把切歌请求吞掉：登记插队，等当前准备流程结束后立刻兑现。
  if (reason === 'skip' && advancing) {
    // 立即取消当前下载/合流，并让旧流程的 finally 失效，马上启动下一首
    const cancelled = cancelCurrentOnlinePreparation();
    advanceToken += 1;
    advancing = false;
    preparingSong = null;
    notify(cancelled ? '已取消当前片源准备，正在切歌' : '正在切歌', 'ok');
    return playNextInQueue();
  }
  if (currentSong) state.markPlayed(currentSong);
  const r = await playNextInQueue();
  if (!r.ok && r.reason === 'QUEUE_EMPTY') {
    currentSong = null;
    player.stop();
  }
  return r;
}

async function migrateCatalog() {
  if (!win || !catalog) return { ok: false, error: '曲库服务未就绪' };
  const picked = await dialog.showOpenDialog(win, {
    title: '选择曲库迁移目标目录',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (picked.canceled || !picked.filePaths?.[0]) return { ok: false, canceled: true };
  const targetRoot = picked.filePaths[0];
  const currentDir = state.getSettings().catalogDir || paths.catalogDir();
  const oldDb = path.join(currentDir, 'muse.db');
  const newDir = path.join(targetRoot, '麦可KTV', 'datalog');
  const newDb = path.join(newDir, 'muse.db');
  if (path.resolve(currentDir).toLowerCase() === path.resolve(newDir).toLowerCase()) {
    return { ok: false, error: '目标目录和当前曲库目录相同' };
  }
  if (!fs.existsSync(oldDb)) return { ok: false, error: '当前曲库数据库不存在' };
  try {
    catalog.stop();
    fs.mkdirSync(newDir, { recursive: true });
    win.webContents.send('catalog:progress', { phase: 'migrate', percent: 20, detail: '正在复制曲库数据库…' });
    await fs.promises.copyFile(oldDb, newDb);
    const srcSize = fs.statSync(oldDb).size;
    const dstSize = fs.statSync(newDb).size;
    if (srcSize !== dstSize) throw new Error('复制后的曲库大小不一致');
    win.webContents.send('catalog:progress', { phase: 'migrate', percent: 80, detail: '正在重启曲库服务…' });
    state.updateSettings({ catalogDir: newDir });
    catalog = new CatalogService({ dbPath: newDb });
    await startCatalog();
    try { fs.unlinkSync(oldDb) } catch { /* 旧文件删除失败时保留，不影响新库 */ }
    const versionFile = path.join(currentDir, 'db_version.txt');
    if (fs.existsSync(versionFile)) {
      try { fs.copyFileSync(versionFile, path.join(newDir, 'db_version.txt')); fs.unlinkSync(versionFile) } catch { /* 忽略 */ }
    }
    win.webContents.send('catalog:progress', { phase: 'migrate', percent: 100, detail: '曲库迁移完成' });
    return { ok: true, oldDir: currentDir, newDir };
  } catch (e) {
    try {
      state.updateSettings({ catalogDir: currentDir === paths.catalogDir() ? null : currentDir });
      catalog = new CatalogService({ dbPath: oldDb });
      await startCatalog();
    } catch { /* 保持可读错误 */ }
    return { ok: false, error: e.message };
  }
}

// ─────────────────────── IPC ───────────────────────

// ── 原唱逐字音高（离线分析，后台子进程）────────────────────────
let pitchJob = null;   // { songId, child }，同一首歌不重复分析

/** 找已缓存到本地的音频文件：当前播放的本地文件 / 曲库 filename 对应的缓存。 */
function resolvePitchAudio(song) {
  if (!song) return null;
  if (song.filePath && path.isAbsolute(song.filePath) && fs.existsSync(song.filePath)) return song.filePath;
  if (song.filename) {
    const p = resolveMediaInRoots(song.filename);
    if (p) return p;
  }
  // 在线歌曲的缓存按「歌名 - 歌手.ext」命名，同名 .json 侧车里记录 songId
  const id = String(song.id || '');
  if (id) {
    for (const root of mediaRoots()) {
      let names = [];
      try { names = fs.readdirSync(root); } catch { continue; }
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
          const match = meta?.songId === id
            || (song.lyricPlatform && song.lyricId
              && meta?.lyricPlatform === song.lyricPlatform && meta?.lyricId === song.lyricId);
          if (!match) continue;
          const media = path.join(root, name.slice(0, -5));
          if (fs.existsSync(media)) return media;
        } catch { /* 忽略坏侧车 */ }
      }
    }
  }
  return null;
}

/** 在独立进程里分析原唱逐字音高，不阻塞播放与主进程。 */
function startPitchAnalysis(songId) {
  const dataRoot = paths.P.dataRoot;
  return new Promise(async (resolve) => {
    try {
      if (pitchJob?.songId === songId) return resolve({ ok: false, error: '正在分析中', pending: true });
      const cached = await pitchService.loadCache(dataRoot, songId);
      if (cached) return resolve({ ok: true, ...cached, cached: true });
      let song = currentSong && currentSong.id === songId ? currentSong : null;
      if (!song && catalog && catalog.ready) {
        try { song = await catalog.songById(songId); } catch { /* 忽略 */ }
      }
      const filePath = resolvePitchAudio(song);
      if (!filePath) return resolve({ ok: false, error: '该曲目尚未缓存到本地，无法离线分析音高' });
      if (!lyrics) return resolve({ ok: false, error: '歌词服务未就绪' });
      const lr = await lyrics.get(song);
      if (!lr?.ok || !lr.wordLevel || !Array.isArray(lr.words) || !lr.words.length) {
        return resolve({ ok: false, error: '当前歌词没有逐字时间轴，无法做逐字音高' });
      }
      const env = { ...process.env };
      delete env.NODE_OPTIONS;
      delete env.ELECTRON_RUN_AS_NODE;
      const child = fork(pitchWorkerPath, [], { env, silent: true, windowsHide: true });
      pitchJob = { songId, child };
      let done = false;
      const finish = (r) => {
        if (done) return;
        done = true;
        if (pitchJob?.child === child) pitchJob = null;
        resolve(r);
      };
      child.on('message', (m) => {
        if (m?.type === 'progress') {
          try { win?.webContents.send('pitch:progress', { songId, percent: Math.round((m.p || 0) * 100) }); } catch { /* 忽略 */ }
        } else if (m?.type === 'done') {
          try { win?.webContents.send('pitch:ready', { songId, ...m.result }); } catch { /* 忽略 */ }
          finish({ ok: true, ...m.result });
        } else if (m?.type === 'error') {
          finish({ ok: false, error: m.error || '音高分析失败' });
        }
      });
      child.on('error', (e) => finish({ ok: false, error: e.message }));
      child.on('exit', (code) => { if (!done) finish({ ok: false, error: `音高分析进程退出 (${code})` }); });
      child.send({ filePath, wordLines: lr.words, dataRoot, songId });
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
}

function registerIpc() {
  ipcMain.handle('library:defaultDir', () => MEDIA_BASE);
  ipcMain.handle('library:scan', () => {
    const seen = new Set();
    const all = [];
    for (const dir of [VIDEO_ROOT, AUDIO_ROOT, DEMO_MEDIA_DIR]) {
      for (const s of scanLibrary(dir)) {
        if (seen.has(s.id)) continue;
        seen.add(s.id);
        all.push(s);
      }
    }
    return all;
  });
  ipcMain.handle('library:mediaRoot', () => MEDIA_BASE);
  ipcMain.handle('library:localFileSet', () => {
    const set = new Set();
    for (const dir of [VIDEO_ROOT, AUDIO_ROOT]) for (const n of listLocalFilenames(dir)) set.add(n);
    return [...set];
  });

  /** 选择本地文件目录（返回路径；由界面写入 settings.cacheDir 后生效并重新扫描） */
  ipcMain.handle('library:pickDir', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '选择本地文件目录',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: MEDIA_BASE,
    });
    if (r.canceled || !r.filePaths.length) return null;
    return r.filePaths[0];
  });

  /** 在资源管理器中打开本地文件目录 */
  ipcMain.handle('library:openDir', async (_e, dir) => {
    const target = dir ? path.resolve(String(dir)) : MEDIA_BASE;
    try {
      if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
      await shell.openPath(target);
      return { ok: true, dir: target };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  /** 在资源管理器中定位并选中某个本地文件（右键「打开文件目录」） */
  ipcMain.handle('library:revealFile', async (_e, filePath) => {
    const full = path.resolve(String(filePath || ''));
    const roots = [VIDEO_ROOT, AUDIO_ROOT, DEMO_MEDIA_DIR].map((d) => path.resolve(d));
    const inside = roots.some((root) => full === root || full.startsWith(root + path.sep));
    if (!inside) return { ok: false, error: '只能打开本地曲库目录中的文件' };
    try {
      if (!fs.existsSync(full)) return { ok: false, error: '文件不存在' };
      shell.showItemInFolder(full);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  /** 删除本地文件（只允许删曲库媒体目录 / 演示目录里的文件；连带清理旁路元数据与 AI 伴奏） */
  ipcMain.handle('library:deleteFile', async (_e, filePath) => {
    const full = path.resolve(String(filePath || ''));
    const roots = [VIDEO_ROOT, AUDIO_ROOT, DEMO_MEDIA_DIR].map((d) => path.resolve(d));
    const inside = roots.some((root) => full === root || full.startsWith(root + path.sep));
    if (!inside) return { ok: false, error: '只能删除本地曲库目录中的文件' };
    let st = null;
    try { st = fs.statSync(full); } catch { return { ok: false, error: '文件不存在' }; }
    if (!st.isFile()) return { ok: false, error: '不是可删除的文件' };

    // 正在播放这个文件：先停止，避免播放器占用句柄导致删除失败
    try {
      const pst = player.getStatus();
      if (pst.filePath && path.resolve(String(pst.filePath)) === full) {
        player.stop();
        currentSong = null;
      }
    } catch { /* 忽略 */ }

    const mediaMeta = readMediaMetaSafe(full);
    const dir = path.dirname(full);
    const base = path.basename(full);
    const stem = base.replace(/\.[^.]+$/, '');
    const extras = new Set([full + '.json', full + '.part']);
    try {
      for (const n of fs.readdirSync(dir)) {
        if (n.startsWith(stem + '.accomp')) extras.add(path.join(dir, n));
        if (n.startsWith(base + '.') && n.endsWith('.part')) extras.add(path.join(dir, n));
      }
    } catch { /* 目录读不到不影响删主文件 */ }

    try {
      fs.rmSync(full, { force: true });
    } catch (e) {
      return { ok: false, error: '删除失败：' + e.message };
    }
    for (const ex of extras) {
      if (ex === full) continue;
      try { fs.rmSync(ex, { force: true }); } catch { /* 单个旁路文件失败不影响主结果 */ }
    }
    if (accompanimentSource && path.resolve(accompanimentSource) === full) accompanimentSource = null;
    try { covers?.removeForMedia(full); } catch { /* 忽略 */ }
    const lyricsRemoved = deleteLyricsForMedia(full, mediaMeta);
    return { ok: true, path: full, lyricsRemoved };
  });

  ipcMain.handle('catalog:migrate', () => migrateCatalog());
  ipcMain.handle('catalog:status', async () => {
    if (!catalog) return { ready: false, error: '曲库服务未启动' };
    if (!catalog.ready) return { ready: false, error: catalog.lastError || '曲库服务未就绪' };
    try { return { ready: true, ...(await catalog.stats()) }; }
    catch (e) { return { ready: false, error: e.message }; }
  });
  ipcMain.handle('catalog:languages', async () => (await waitCatalog()).languages());
  ipcMain.handle('catalog:singerLetters', async (_e, opts) => (await waitCatalog()).singerLetters(opts));
  ipcMain.handle('catalog:hot', async (_e, opts) => (await waitCatalog()).hot(opts));
  ipcMain.handle('catalog:search', async (_e, opts) => (await waitCatalog()).search(opts));
  ipcMain.handle('catalog:singers', async (_e, opts) => (await waitCatalog()).singers(opts));
  ipcMain.handle('catalog:singerFacets', async () => (await waitCatalog()).singerFacets());
  ipcMain.handle('catalog:singerSongs', async (_e, id, opts) => (await waitCatalog()).songsBySinger(id, opts));
  /** 批量取曲目：收藏/歌单/已唱列表一次拿完，别逐首往返 */
  ipcMain.handle('catalog:songs', async (_e, ids) => (await waitCatalog()).songsByIds(ids));
  ipcMain.handle('catalog:song', async (_e, id) => (await waitCatalog()).songById(id));

  /** 点歌：加入队列；若当前空闲则立刻开始播第一首。 */
  ipcMain.handle('queue:order', (_e, songId, opts = {}) => orderSongById(songId, opts));
  ipcMain.handle('queue:orderOnline', (_e, item, opts = {}) => orderOnlineItem(item, opts));

  ipcMain.handle('queue:playNow', (_e, songId) => playNowById(songId));
  ipcMain.handle('queue:list', () => ({
    queue: state.getQueue(),
    currentEntryId,
    currentSong,
    onlineProgress: onlineTaskSnapshot(),
    // 界面用它给曲库列表里的歌标"已点"，避免重复点
    queuedIds: state.getQueue()
      .filter((q) => q.status === 'waiting' || q.status === 'playing')
      .map((q) => q.songId),
  }));
  ipcMain.handle('queue:remove', async (_e, entryId) => {
    const ok = state.removeFromQueue(entryId);
    if (ok && entryId === currentEntryId) await onSongFinished('removed');
    prefetchQueue();
    prefetchOnlineQueue();
    return ok;
  });
  ipcMain.handle('queue:top', (_e, entryId) => state.moveToNext(entryId));
  /** 队列内上移/下移一格（遥控器调顺序用，比拖拽可靠） */
  ipcMain.handle('queue:move', (_e, entryId, delta) => state.moveInQueue(entryId, delta));
  /** 拖拽：一次移到目标位置 */
  ipcMain.handle('queue:moveTo', (_e, entryId, targetEntryId) => state.moveInQueueTo(entryId, targetEntryId));
  ipcMain.handle('queue:clear', () => { state.clearQueue(true); prefetchQueue(); prefetchOnlineQueue(); return state.getQueue(); });

  /** 切歌：把当前记入已唱，播下一首。 */
  ipcMain.handle('player:next', async () => ({ ok: true, ...(await onSongFinished('skip')) }));

  ipcMain.handle('history:list', () => state.getHistory());
  // ── 搜索历史（遥控器输字麻烦，常用词点一下比重新输强）──
  ipcMain.handle('searchHistory:list', () => state.getSearchHistory());
  ipcMain.handle('searchHistory:add', (_e, kw) => state.addSearchHistory(kw));
  ipcMain.handle('searchHistory:remove', (_e, kw) => state.removeSearchHistory(kw));
  ipcMain.handle('searchHistory:clear', () => state.clearSearchHistory());
  // ── 在线收藏（曲库里没有的歌，收藏后不用每次重搜）──
  ipcMain.handle('onlineSaves:list', () => state.getOnlineSaves());
  ipcMain.handle('onlineSaves:add', (_e, item) => { state.addOnlineSave(item); return state.getOnlineSaves(); });
  ipcMain.handle('onlineSaves:remove', (_e, key) => { state.removeOnlineSave(key); return state.getOnlineSaves(); });
  ipcMain.handle('history:remove', (_e, songId) => state.removeHistory(songId));
  ipcMain.handle('history:clear', () => { state.clearHistory(); return true; });

  ipcMain.handle('favorites:toggle', (_e, songId) => {
    const id = String(songId || '');
    const m = /^online:([^:]+):(.+)$/.exec(id);
    if (m) {
      const key = m[1] + ':' + m[2];
      const hasSave = state.getOnlineSaves().some((x) => onlineKey(x) === key);
      if (!hasSave && !state.isFavorite(id)) {
        // 从已点/已唱等入口收藏在线曲目：补一条在线收藏元数据，避免收藏页出现「有计数、无条目」的孤儿收藏
        const src = state.getQueue().find((q) => q.songId === id)
          || state.getHistory().find((h) => h.songId === id);
        if (!src) return { favorite: false };
        state.addOnlineSave({
          platform: m[1], id: m[2],
          title: src.title || src.name || '',
          artist: src.artist || src.singer || '',
          mvId: src.mvId || null,
          duration: src.duration || 0,
          cover: src.cover || src.coverRemote || '',
        });
        return { favorite: true };
      }
    }
    const favorite = state.toggleFavorite(id);
    // 从「收藏」页取消在线曲目时，同步移除在线收藏，避免两处状态不一致
    if (!favorite && m) state.removeOnlineSave(m[1] + ':' + m[2]);
    return { favorite };
  });
  ipcMain.handle('favorites:list', () => state.getFavorites());
  ipcMain.handle('favorites:move', (_e, songId, delta) => state.moveFavorite(songId, delta));
  ipcMain.handle('favorites:moveTo', (_e, songId, targetId) => state.moveFavoriteTo(songId, targetId));
  ipcMain.handle('favorites:is', (_e, songId) => state.isFavorite(songId));

  ipcMain.handle('playlists:list', () => state.getPlaylists());
  ipcMain.handle('playlists:create', (_e, name) => { state.createPlaylist(name); return state.getPlaylists(); });
  ipcMain.handle('playlists:delete', (_e, name) => { state.deletePlaylist(name); return state.getPlaylists(); });
  ipcMain.handle('playlists:add', (_e, name, songId) => { state.addToPlaylist(name, songId); return state.getPlaylistSongs(name); });
  /**
   * 把**在线**搜到的歌加进歌单。
   *
   * 歌单里存的是 id 字符串，而在线歌不在曲库里 —— 所以约定：
   *   1. 先把元数据存进「在线收藏」（否则以后没法按 id 还原出歌名）
   *   2. 歌单里存合成 id "online:<platform>:<id>"
   * 列表渲染时按前缀分流：online: 开头查在线收藏，其余走曲库批量查。
   */
  ipcMain.handle('playlists:addOnline', (_e, name, item) => {
    if (!item || !item.platform || !item.id) return state.getPlaylistSongs(name);
    state.addOnlineSave(item);
    state.addToPlaylist(name, 'online:' + item.platform + ':' + item.id);
    return state.getPlaylistSongs(name);
  });
  ipcMain.handle('playlists:remove', (_e, name, songId) => { state.removeFromPlaylist(name, songId); return state.getPlaylistSongs(name); });
  ipcMain.handle('playlists:move', (_e, name, songId, delta) => { state.moveInPlaylist(name, songId, delta); return state.getPlaylistSongs(name); });
  ipcMain.handle('playlists:moveTo', (_e, name, songId, targetId) => { state.moveInPlaylistTo(name, songId, targetId); return state.getPlaylistSongs(name); });
  ipcMain.handle('playlists:songs', (_e, name) => state.getPlaylistSongs(name));

  // ── 缓存下载 ──
  ipcMain.handle('downloads:list', () => downloads.list());
  ipcMain.handle('downloads:stats', () => downloads.stats());
  ipcMain.handle('downloads:clearFinished', () => { downloads.clearFinished(); return downloads.list(); });

  ipcMain.handle('settings:get', () => state.getSettings());
  ipcMain.handle('settings:update', async (_e, patch) => {
    const before = state.getSettings();
    let s = state.updateSettings(patch);
    // 两项媒体都在线 = 纯在线（歌词/封面也不落盘）；任一恢复缓存就退出纯在线
    if (patch && (patch.cacheAudio !== undefined || patch.cacheVideo !== undefined)) {
      const shouldPure = s.cacheAudio === false && s.cacheVideo === false;
      if (s.pureOnline !== shouldPure) s = state.updateSettings({ pureOnline: shouldPure });
    }

    // 高码率开关变化时，之前解析出的低码率地址不能继续复用
    if (patch && patch.preferHighBitrate !== undefined && patch.preferHighBitrate !== before.preferHighBitrate) {
      onlineResolveJobs.clear();
    }
    if (patch && typeof patch.volume === 'number') player.setVolume(patch.volume);
    if (patch && patch.cacheMaxBytesPerSecond !== undefined && downloads) {
      downloads.maxBytesPerSecond = Number(patch.cacheMaxBytesPerSecond);
    }
    if (patch && patch.cacheMaxBytes !== undefined && downloads) {
      downloads.maxCacheBytes = Number(patch.cacheMaxBytes);
    }
    if (patch && patch.cacheOnlyWhenIdle !== undefined && downloads) {
      downloads.pauseWhilePlaying = !!patch.cacheOnlyWhenIdle;
    }
    if (patch && patch.cacheCoverAfterPlay !== undefined && covers) {
      covers.setCacheImages(!!patch.cacheCoverAfterPlay);
    }
    if (patch && patch.repairMode !== undefined && downloads) {
      downloads.repairMode = patch.repairMode;
    }

    // 缓存目录变了：更新 MEDIA_ROOT 并重建下载管理器
    if (patch && patch.cacheDir !== undefined && patch.cacheDir !== before.cacheDir) {
      applyMediaRoots(s.cacheDir);
      initDownloads();
      migrateOnlineCacheNames().catch(() => {});
    }
    if (s.pureOnline !== before.pureOnline) {
      applyPureOnlineSettings();
      if (currentSong) {
        currentSong = { ...currentSong, cover: bestCoverFor(currentSong) };
        try { supervisor.setSong(currentSong); } catch { /* 忽略 */ }
        lastAutoLyricSongId = '';
        ensureLyricsForSong(currentSong);
        pushStatus();
      }
    }

    // 改了预下载首数/缓存开关后立刻重新排队，别让新增的那几首一直停在“排队缓存…”
    if (patch && (patch.prefetchDepth !== undefined || patch.cacheAudio !== undefined || patch.pureOnline !== undefined)) {
      setTimeout(() => {
        prefetchOnlineQueue();
        prefetchCatalogFallbackQueue();
        prefetchQueue();
      }, 0);
    }

    // 解码方式/网络缓冲是 libvlc 实例级选项，只能重建播放器
    const needRebuild = patch && (
      (patch.videoDecoder !== undefined && patch.videoDecoder !== before.videoDecoder) ||
      (patch.playbackCore !== undefined && patch.playbackCore !== before.playbackCore) ||
      (patch.networkCachingMs !== undefined && patch.networkCachingMs !== before.networkCachingMs) ||
      (patch.smoothPlayback !== undefined && patch.smoothPlayback !== before.smoothPlayback)
    );
    if (needRebuild) await recreatePlayer();

    // 画面歌词开关：关掉就摘掉 ASS 字幕，打开就用缓存里的逐字数据重新挂上
    if (patch.lyricsOnVideo !== undefined && patch.lyricsOnVideo !== before.lyricsOnVideo) {
      if (!patch.lyricsOnVideo) {
        assLyricsActive = false;
        try { player.setSubtitleFile?.(null); } catch { /* 忽略 */ }
      } else if (currentSong && lyrics) {
        applyVideoLyricsFromCache(currentSong.id);
      }
    }

    // 歌词位置/滚动/模式/颜色改了要重新生成 ASS 才生效
    if ((patch.lyricsPos !== undefined && patch.lyricsPos !== before.lyricsPos
         || patch.lyricsScroll !== undefined && patch.lyricsScroll !== before.lyricsScroll
         || patch.lyricMode !== undefined && patch.lyricMode !== before.lyricMode
         || patch.lyricColor !== undefined && patch.lyricColor !== before.lyricColor
         || patch.lyricNextColor !== undefined && patch.lyricNextColor !== before.lyricNextColor
         || patch.lyricsOffsetMs !== undefined && patch.lyricsOffsetMs !== before.lyricsOffsetMs
         || patch.songLyricOffsets !== undefined && JSON.stringify(patch.songLyricOffsets) !== JSON.stringify(before.songLyricOffsets)
         || patch.autoLyricOffsets !== undefined && JSON.stringify(patch.autoLyricOffsets) !== JSON.stringify(before.autoLyricOffsets)
         || patch.mvLyricFontScale !== undefined && patch.mvLyricFontScale !== before.mvLyricFontScale
         || patch.mvLyricLayout !== undefined
            && JSON.stringify(patch.mvLyricLayout) !== JSON.stringify(before.mvLyricLayout))
        && currentSong && lyrics && state.getSettings().lyricsOnVideo !== false) {
      applyVideoLyricsFromCache(currentSong.id);
    }

    // 手机点歌的开关/端口改了要重启服务才生效
    if ((patch.lanEnabled !== undefined && patch.lanEnabled !== before.lanEnabled) ||
        (patch.lanPort !== undefined && patch.lanPort !== before.lanPort)) {
      await restartLanServer();
    }

    return state.getSettings();
  });

  // ── 曲库在线更新 ──
  /** 打开发布者配置的曲库手动下载页（GitHub 镜像目录，仅自定义来源使用）。 */
  ipcMain.handle('catalog:openMirror', async () => {
    try {
      await shell.openExternal(CATALOG_MANUAL_DOWNLOAD_URL);
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  /** 只读曲库同步状态（不联网）：本地版本 + Muse 30 天同步时效。 */
  ipcMain.handle('catalog:syncStatus', () => {
    try {
      const cfg = state.getSettings();
      const dir = currentCatalogDir(cfg);
      return {
        ok: true,
        muse: isMuseCatalogSource(cfg.catalogSource),
        localVersion: museSync.getLocalDbVersion(dir),
        syncStatus: museSync.syncStatusText(dir),
        ttlDays: museSync.SYNC_TTL_DAYS,
        lastSyncAt: museSync.lastSyncAt(dir),
        remainingMs: museSync.syncRemainingMs(dir),
      };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  /** 查本地版本与远端版本（Muse 同步只查版本；自定义源只读清单，不下载分片）。 */
  ipcMain.handle('catalog:checkUpdate', async () => {
    try {
      const cfg = state.getSettings();
      const dir = currentCatalogDir(cfg);
      const local = museSync.getLocalDbVersion(dir) || '';
      const src = String(cfg.catalogSource || MUSE_CATALOG_SOURCE).trim();

      if (isMuseCatalogSource(src)) {
        const remoteVersion = await museSync.fetchVersion();
        if (!remoteVersion) return { ok: false, error: '无法连接曲库服务器（获取远端版本失败）' };
        if (remoteVersion === local) museSync.markSynced(dir);
        return {
          ok: true,
          localVersion: local || null,
          remoteVersion,
          sourceIsOnline: true,
          hasUpdate: remoteVersion !== local,
          syncStatus: museSync.syncStatusText(dir),
          ttlDays: museSync.SYNC_TTL_DAYS,
        };
      }

      const headers = {};
      if (cfg.catalogToken) headers.Authorization = 'Bearer ' + cfg.catalogToken;
      // 本地目录：直接读 manifest.json
      let m;
      if (/^https?:\/\//i.test(src)) {
        const res = await fetch(src, { redirect: "follow", headers, signal: AbortSignal.timeout(20000) });
        if (!res.ok) return { ok: false, error: `清单请求失败 HTTP ${res.status}` };
        m = await res.json();
      } else {
        m = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8'));
      }
      return {
        ok: true,
        localVersion: local || null,
        remoteVersion: String(m.version || ""),
        remoteSize: Number(m.original_size || 0),
        compressedSize: Number(m.compressed_size || 0),
        sourceIsOnline: /^https?:\/\//i.test(src),
        hasUpdate: !!m.version && m.version !== local,
      };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  /** 下载并安装曲库更新（Muse 同步：gz 整库；自定义源：分片下载 -> 校验 -> 原子替换）。 */
  ipcMain.handle('catalog:update', async () => {
    if (catalogUpdating) return { ok: false, error: "已经在更新中" };
    catalogUpdating = true;
    try {
      const cfg = state.getSettings();
      const src = String(cfg.catalogSource || MUSE_CATALOG_SOURCE).trim();
      const targetDir = currentCatalogDir(cfg);

      if (isMuseCatalogSource(src)) {
        notify("开始同步曲库…", "ok");
        const r = await runMuseSync();
        notify(`曲库已同步到 ${r.version}`, "ok");
        return { ok: true, ...r };
      }

      notify("开始更新曲库…", "ok");
      const headers = {};
      if (cfg.catalogToken) headers.Authorization = 'Bearer ' + cfg.catalogToken;
      // 先停掉曲库服务：Windows 上 muse.db 被占用时，原子替换会失败
      if (catalog) catalog.stop();
      let r;
      try {
        r = await catalogInstaller.installCatalog({
          manifestSource: src,
          targetDir,
          headers,
          onProgress: (pr) => {
            if (win && !win.isDestroyed()) {
              win.webContents.send("catalog:progress", pr);
            }
          },
        });
      } finally {
        // 无论成功失败都重新拉起曲库服务：成功后新库立即生效，失败则继续用旧库
        catalog = new CatalogService(cfg.catalogDir ? { dbPath: path.join(cfg.catalogDir, 'muse.db') } : {});
        try { await startCatalog(); } catch (err) { console.error('[catalog] 重启失败:', err.message); }
      }
      notify(`曲库已更新到 ${r.version}`, "ok");
      return { ok: true, ...r };
    } catch (e) {
      notify("曲库更新失败：" + e.message, "warn");
      return { ok: false, error: e.message };
    } finally { catalogUpdating = false; }
  });

  // ── 缓存目录与清理 ──
  // ── 在线搜歌 / 搜 MV ──
  /**
   * 在线搜索。曲库（muse.db）搜不到的歌走这里。
   * onlyMv=true 时只返回带官方 MV 的结果。
   */
  // ── 在线平台账号 ──
  ipcMain.handle('auth:status', () => (platformAuth ? platformAuth.status() : {}));
  ipcMain.handle('auth:openLogin', (_e, platform) => (platformAuth ? platformAuth.openLogin(platform) : { ok: false, error: '账号服务未就绪' }));
  ipcMain.handle('auth:importCookie', (_e, platform, cookie) => (platformAuth ? platformAuth.importCookie(platform, cookie) : { ok: false, error: '账号服务未就绪' }));
  ipcMain.handle('auth:logout', (_e, platform) => (platformAuth ? platformAuth.logout(platform) : { ok: false, error: '账号服务未就绪' }));

  /** 导出平台账号凭证：把已登录平台的 Cookie 写成一个 JSON 文件（含明文 Cookie，便于迁移备份） */
  ipcMain.handle('auth:export', async (_e, onlyPlatform = '') => {
    if (!platformAuth) return { ok: false, error: '账号服务未就绪' };
    try {
      const accounts = await platformAuth.exportAccounts(onlyPlatform || '');
      const count = Object.keys(accounts).length;
      if (!count) {
        return { ok: false, error: onlyPlatform ? '该平台未登录，无法导出' : '没有已登录的平台账号可导出' };
      }
      const exportDir = path.join(paths.P.stateDir(), 'exports');
      try { fs.mkdirSync(exportDir, { recursive: true }); } catch { /* 忽略 */ }
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
      const r = await dialog.showSaveDialog(win, {
        title: '导出平台账号凭证',
        defaultPath: path.join(exportDir, `maike-platform-accounts-${stamp}.json`),
        filters: [{ name: 'JSON 文件', extensions: ['json'] }],
      });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      const payload = {
        app: 'maike-ktv',
        version: 1,
        exportedAt: new Date().toISOString(),
        note: '包含明文 Cookie，请妥善保管，不要分享给他人',
        accounts,
      };
      fs.writeFileSync(r.filePath, JSON.stringify(payload, null, 2), 'utf8');
      return { ok: true, path: r.filePath, count, platforms: Object.keys(accounts) };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  /** 导入平台账号凭证文件：支持本应用导出的 JSON（accounts 结构），逐个平台加密保存 */
  ipcMain.handle('auth:importFile', async () => {
    if (!platformAuth) return { ok: false, error: '账号服务未就绪' };
    try {
      const r = await dialog.showOpenDialog(win, {
        title: '导入平台账号凭证',
        properties: ['openFile'],
        filters: [{ name: 'JSON 文件', extensions: ['json'] }],
      });
      if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
      const raw = fs.readFileSync(r.filePaths[0], 'utf8');
      let data;
      try { data = JSON.parse(raw); } catch { return { ok: false, error: '文件不是有效的 JSON' }; }
      const accounts = data?.accounts || data?.platforms || data;
      if (!accounts || typeof accounts !== 'object') return { ok: false, error: '文件格式不正确（缺少 accounts）' };
      const { imported, failed } = await platformAuth.importAccounts(accounts);
      if (!imported.length && !failed.length) return { ok: false, error: '文件里没有可导入的平台凭证' };
      return { ok: true, imported, failed, path: r.filePaths[0] };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('online:sources', async () => {
    const auth = platformAuth ? await platformAuth.status() : {};
    return onlinePlatforms.listPlatforms().map((p) => ({ ...p, loggedIn: !!auth[p.id]?.loggedIn }));
  });
  ipcMain.handle('online:hot', async (_e, { platform = 'netease', page = 1, pageSize = 20, onlyMv = false } = {}) => {
    try {
      const ctx = { cookie: platformAuth ? await platformAuth.getCookieHeader(platform) : '' };
      return await onlinePlatforms.hotPlatform(platform, { page, pageSize, onlyMv }, ctx);
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('kuwo:vipStatus', async () => {
    try {
      const cookie = platformAuth ? await platformAuth.getCookieHeader('kuwo') : '';
      return await ktvApi.onlinePlatforms.checkKuwoVip({ cookie });
    } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('online:parseLink', async (_e, { platform = 'bilibili', link = '' } = {}) => {
    try {
      const ctx = { cookie: platformAuth ? await platformAuth.getCookieHeader(platform) : '' };
      return await onlinePlatforms.parseLink(platform, link, {}, ctx);
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('online:search', async (_e, { keyword, page = 1, pageSize = 20, onlyMv = false, platform = 'netease' } = {}) => {
    try {
      const ctx = { cookie: platformAuth ? await platformAuth.getCookieHeader(platform) : '' };
      return await onlinePlatforms.searchPlatform(platform, keyword, { page, pageSize, onlyMv }, ctx);
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  /**
   * 在线点播。MV 走网易云的 mp4 直链；纯歌走酷我的音频直链。
   * 播放的是在线流，不落缓存（缓存管线只认 KTV 曲库的 filename）。
   */
  ipcMain.handle('online:play', async (_e, item = {}) => {
    if (!item || !item.platform) return { ok: false, error: '缺少曲目信息' };
    currentEntryId = null;
    const r = await resolveOnlineAndPlay(normalizeOnlineSong(item));
    return r.ok ? { ok: true, url: r.url, quality: r.quality, kind: r.kind } : r;
  });
  // ── 歌词 ──
  /**
   * 把当前歌词行画到**视频画面里**（libVLC marquee）。
   * 视频是原生子窗口、盖在 HTML 之上，HTML 叠不上去，只能让 libVLC 自己画。
   */
  ipcMain.handle('lyrics:setVideoText', (_e, text) => {
    try {
      // 已经有逐字 ASS 字幕时不要再叠一条 OSD，否则画面上会出现两行歌词
      player.setVideoText(assLyricsActive ? '' : text);
      return true;
    } catch { return false; }
  });

  let lastLyricNoticeKey = '';
  ipcMain.handle('lyrics:import', async (_e, songId) => {
    if (!lyrics) return { ok: false, error: '歌词服务未就绪' };
    if (!songId) return { ok: false, error: '没有正在播放的歌曲' };
    const parent = win && !win.isDestroyed() ? win : undefined;
    const picked = await dialog.showOpenDialog(parent, {
      title: '导入歌词（逐字 .yrc/.json 优先，逐行 .lrc）',
      properties: ['openFile'],
      filters: [
        { name: '歌词文件', extensions: ['lrc', 'yrc', 'json', 'txt'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (picked.canceled || !picked.filePaths?.[0]) return { ok: false, canceled: true };
    let song = currentSong && currentSong.id === songId ? currentSong : null;
    if (!song && catalog && catalog.ready) {
      try { song = await catalog.songById(songId); } catch { /* 忽略 */ }
    }
    const r = await lyrics.importFromFile(songId, picked.filePaths[0], song);
    if (r.ok && currentSong && currentSong.id === songId) {
      try { lyrics.onWordsReady?.(songId, r.words); } catch { /* 忽略 */ }
    }
    return r;
  });

  ipcMain.handle('lyrics:get', async (_e, songId) => {
    if (!lyrics) return { ok: false, error: "歌词服务未就绪" };
    // 优先用当前曲目的信息；否则回曲库查
    let song = currentSong && currentSong.id === songId ? currentSong : null;
    if (!song && catalog && catalog.ready) {
      try { song = await catalog.songById(songId); } catch { /* 忽略 */ }
    }
    if (!song) return { ok: false, error: "找不到曲目" };
    const r = await lyrics.get(song);
    if (r.ok) {
      // 拿到逐字时间轴就编成 ASS 卡拉OK字幕挂到画面上（逐行时仍走 marquee/OSD）
      applyVideoLyrics(songId, r.words, r.lrc, r.wordLevel);
      // B站等平台本身没歌词，实际歌词来自 QQ/网易云/酷我…：把真实来源单独记下来给悬停提示用，
      // 不改 lyricPlatform（它仍用于下次歌词缓存的平台/id 匹配）
      if (currentSong && currentSong.id === songId && r.source) {
        currentSong = { ...currentSong, lyricSource: r.source };
        pushStatus();
      }
      // 提示歌词来源，方便确认是否对齐到实际播放的平台/版本
      const platName = { netease: '网易云音乐', qq: 'QQ音乐', kugou: '酷狗音乐', kuwo: '酷我音乐', migu: '咪咕音乐', qishui: '汽水音乐', bilibili: 'Bilibili' }[r.source] || r.source || '平台';
      const key = `${songId}:ok:${r.source}:${r.wordLevel ? 1 : 0}`;
      if (key !== lastLyricNoticeKey) {
        lastLyricNoticeKey = key;
        notify(`已加载歌词：${platName}（${r.wordLevel ? '逐字' : 'LRC'}）`, 'ok');
      }
      return r;
    }
    // 没找到匹配歌词：B站也已在各音乐平台轮流找过，仍没有才给提示
    const key = `${songId}:none:${r.reason || r.error || ''}`;
    if (key !== lastLyricNoticeKey) {
      lastLyricNoticeKey = key;
      if (song.platform === 'bilibili' || r.reason === 'NO_LYRICS') {
        notify(`《${song.name}》未找到匹配歌词，不显示歌词`, 'warn');
      } else {
        notify(`歌词加载失败：${r.error || '未知错误'}`, 'warn');
      }
    }
    return r;
  });

  // ── 原唱逐字音高 ──
  ipcMain.handle('pitch:get', async (_e, songId) => {
    if (!songId) return { ok: false, error: '缺少曲目' };
    try {
      const data = await pitchService.loadCache(paths.P.dataRoot, songId);
      return data ? { ok: true, ...data } : { ok: false, error: 'NO_CACHE' };
    } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('pitch:analyze', async (_e, songId) => startPitchAnalysis(songId));

  /** 选 AI 分离插件（.cmd/.bat/.exe/.ps1 都认） */
  ipcMain.handle('separator:install', async () => {
    const script = separatorSetupScript();
    if (!fs.existsSync(script)) return { ok: false, error: '安装脚本未随应用打包：' + script };
    const target = path.join(paths.P.dataRoot, 'plugins', 'demucs');
    notify('正在下载并安装 Demucs，首次约 200–300MB，请稍候…', 'ok');
    const r = await runProcess('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Target', target]);
    const wrapper = path.join(target, 'separate.cmd');
    if (!r.ok || !fs.existsSync(wrapper)) {
      const detail = (r.err || r.out || '').trim().slice(-800);
      return { ok: false, error: detail || ('安装失败（退出码 ' + r.code + '）') };
    }
    state.updateSettings({ separatorPluginPath: wrapper, separationMode: 'plugin' });
    notify('Demucs 插件安装完成', 'ok');
    return { ok: true, pluginPath: wrapper, output: (r.out || '').trim().slice(-800) };
  });

  ipcMain.handle('separator:pickPlugin', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '选择分离插件',
      properties: ['openFile'],
      filters: [
        { name: '分离插件', extensions: ['cmd', 'bat', 'exe', 'ps1'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    });
    if (r.canceled || !r.filePaths.length) return '';
    const file = r.filePaths[0];
    state.updateSettings({ separatorPluginPath: file });
    return file;
  });

  // ── 局域网手机点歌 ──
  ipcMain.handle('lan:info', () => (lanServer ? lanServer.info() : { running: false, disabled: state.getSettings().lanEnabled === false }));
  ipcMain.handle('lan:restart', () => restartLanServer());

  // ── 封面 ──
  /** 查一批封面：同步返回已知的，未知的进后台队列 */
  ipcMain.handle('covers:lookup', (_e, items) => {
    if (!covers) return {};
    const list = (items || []).map((it) => {
      if (!it || it.fileBase) return it;
      if (it.filename) return { ...it, fileBase: path.basename(String(it.filename)).replace(/\.[^.]+$/, '') };
      return it;
    });
    return covers.lookup(list);
  });
  // 列表/悬浮只读已缓存封面，不查网络、不产生新缓存
  ipcMain.handle('covers:known', (_e, items) => (covers ? covers.known(items) : {}));
  ipcMain.handle('covers:stats', () => (covers ? covers.stats() : { count: 0, queued: 0 }));

  ipcMain.handle('cache:dir', () => MEDIA_BASE);
  ipcMain.handle('cache:stats', () => getCacheStats());
  /** 缓存文件列表：音频和视频两个缓存目录都要列，旧的 downloads.listFiles 只扫视频目录 */
  ipcMain.handle('cache:listFiles', () => {
    const out = [];
    const seen = new Set();
    const bitrateCache = downloads?._bitrateCache || new Map();
    const playingName = (currentSong && currentSong.filename) || '';
    for (const root of mediaRoots()) {
      let names = [];
      try { names = fs.readdirSync(root); } catch { continue; }
      for (const name of names) {
        if (name.endsWith('.part') || name.endsWith('.json') || /\.accomp\.(src|sep)\.wav$/i.test(name)) continue;
        const full = path.join(root, name);
        try {
          const st = fs.statSync(full);
          if (!st.isFile() || seen.has(name)) continue;
          seen.add(name);
          out.push({
            filename: name, bytes: st.size, mtime: st.mtimeMs,
            bitrate: probeBitrate(full, st.size, root + '|' + name + ':' + st.mtimeMs, bitrateCache),
            playing: name === playingName,
          });
        } catch { /* 单个文件读不到就跳过 */ }
      }
    }
    out.sort((a, b) => b.mtime - a.mtime);
    return out;
  });
  ipcMain.handle('cache:removeOnline', (_e, songId) => {
    const m = /^online:([^:]+):(.+)$/.exec(String(songId || ''));
    if (!m) return { ok: false, error: '不是在线歌曲' };
    const prefix = 'online-' + safeOnlineId(m[1]) + '-' + safeOnlineId(m[2]) + '-';
    let removed = 0;
    let lyricsRemoved = 0;
    for (const root of mediaRoots()) {
      let names = [];
      try { names = fs.readdirSync(root); } catch { continue; }
      for (const name of names) {
        if (!/\.(mp3|m4a|aac|wav|mp4|mkv|ts|webm|flv)$/i.test(name)) continue;
        const full = path.join(root, name);
        const meta = readMediaMetaSafe(full);
        if (!name.startsWith(prefix) && String(meta?.songId || '') !== String(songId)) continue;
        try { fs.rmSync(full, { force: true }); removed += 1; } catch { /* 单个失败 */ }
        try { fs.rmSync(full + '.json', { force: true }); } catch { /* 忽略 */ }
        const stem = name.replace(/\.[^.]+$/, '');
        for (const ex of fs.existsSync(root) ? fs.readdirSync(root) : []) {
          if (ex.startsWith(stem + '.accomp') || (ex.startsWith(name + '.') && ex.endsWith('.part'))) {
            try { fs.rmSync(path.join(root, ex), { force: true }); } catch { /* 忽略 */ }
          }
        }
        lyricsRemoved += deleteLyricsForMedia(full, meta);
        try { covers?.removeForMedia(full); } catch { /* 忽略 */ }
      }
    }
    // 没有对应媒体缓存也按 songId 清掉封面条目与音高缓存，避免残留孤儿数据
    try { covers?.removeById(songId); } catch { /* 忽略 */ }
    let pitchRemoved = 0;
    try { pitchRemoved = deletePitchForIds([songId]); } catch { /* 忽略 */ }
    if (removed === 0) {
      try { lyricsRemoved += Number(lyrics?.deleteCache(songId)?.removed || 0); } catch { /* 忽略 */ }
    }
    invalidateCacheStats();
    return { ok: true, removed, lyricsRemoved, pitchRemoved };
  });

  ipcMain.handle('cache:removeFile', (_e, filename) => {
    if (!downloads) return { ok: false, error: '下载管理器未就绪' };
    const base = path.basename(String(filename || ''));
    // 下载管理器只给文件名，sidecar 要按媒体根目录里的真实路径读，才拿得到 songId 去清歌词/音高缓存
    let mediaFull = '';
    for (const root of mediaRoots()) {
      const p = path.join(root, base);
      try { if (fs.statSync(p).isFile()) { mediaFull = p; break; } } catch { /* 继续找 */ }
    }
    let mediaMeta = mediaFull ? readMediaMetaSafe(mediaFull) : readMediaMetaSafe(filename);
    let r = downloads.removeFile(filename);
    // 下载管理器默认只管视频缓存；音频缓存里同名文件要在这里兜底删除
    if (!r.ok && /文件不存在/.test(r.error || '')) {
      let gone = 0;
      for (const root of mediaRoots()) {
        const full = path.join(root, base);
        try {
          if (fs.statSync(full).isFile()) {
            mediaMeta = readMediaMetaSafe(full);
            fs.rmSync(full, { force: true });
            fs.rmSync(full + '.json', { force: true });
            gone += 1;
            mediaFull = full;
            deleteLyricsForMedia(full, mediaMeta);
          }
        } catch { /* 不存在就跳过 */ }
      }
      if (gone) r = { ok: true, removed: gone };
    } else if (r.ok && mediaFull) {
      // 视频缓存删掉了，旁路 sidecar 也一起清，避免留下孤儿元数据
      try { fs.rmSync(mediaFull + '.json', { force: true }); } catch { /* 忽略 */ }
    }
    if (r.ok) {
      // 删掉的正好是当前这首的分离伴奏，就把记账一起清掉，免得下次切伴唱扑空
      if (accompanimentSource && path.basename(accompanimentSource) === base) {
        accompanimentSource = null;
      }
    }
    if (r.ok) deleteLyricsForMedia(mediaFull || filename, mediaMeta);
    if (r.ok) { try { covers?.removeForMedia(mediaFull || filename); } catch { /* 忽略 */ } }
    if (r.ok) invalidateCacheStats();
    return r;
  });
  /** 让界面能显示各类数据实际落在哪里 */
  ipcMain.handle('app:openExternal', async (_e, url) => {
    try {
      if (!/^https?:\/\//i.test(String(url || ''))) return { ok: false, error: '不是网页链接' };
      await shell.openExternal(url);
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('app:paths', () => ({
    packaged: paths.P.packaged,
    dataRoot: paths.P.dataRoot,
    catalogDir: state.getSettings().catalogDir || paths.catalogDir(),
    version: app.getVersion(),
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    mediaRoot: MEDIA_BASE,
    videoRoot: VIDEO_ROOT,
    audioRoot: AUDIO_ROOT,
    configDir: paths.configDir(),
    vlcDir: paths.vlcDir(),
  }));
  ipcMain.handle('cache:pickDir', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '选择缓存目录',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: MEDIA_BASE,
    });
    if (r.canceled || !r.filePaths.length) return null;
    return r.filePaths[0];
  });
  ipcMain.handle('cache:openDir', async () => {
    try { await shell.openPath(MEDIA_BASE); return true; } catch { return false; }
  });
  ipcMain.handle('cache:clear', async () => {
    let removed = 0, bytes = 0;
    const mediaFiles = [];
    for (const root of mediaRoots()) {
      try {
        for (const name of fs.readdirSync(root)) {
          const full = path.join(root, name);
          try {
            const st = fs.statSync(full);
            if (!st.isFile()) continue;
            bytes += st.size;
            mediaFiles.push(full);
            fs.rmSync(full, { force: true });
            removed++;
          } catch { /* 单个失败不影响整体 */ }
        }
      } catch { /* 目录不存在 */ }
    }
    downloads?.clearFinished?.();
    let lyricsRemoved = 0;
    try { lyricsRemoved = Number(lyrics?.clearAllCache?.()?.removed || 0); } catch { /* 忽略 */ }
    let pitchRemoved = 0;
    try { pitchRemoved = clearAllPitchCache(); } catch { /* 忽略 */ }
    try { covers?.clearAll(); } catch { /* 忽略 */ }
    invalidateCacheStats();
    return { ok: true, removed, bytes, lyricsRemoved, pitchRemoved };
  });

  // ── 音频分离 ──
  ipcMain.handle('separator:status', async () => {
    const probe = await separator.probeFfmpeg();
    const s = state.getSettings();
    const st = player.getStatus();
    return {
      mode: s.separationMode || 'off',
      ffmpegAvailable: probe.ok,
      ffmpegDetail: probe.detail,
      pluginPath: s.separatorPluginPath || '',
      currentSong: currentSong
        ? { name: currentSong.name, filePath: st.filePath,
            hasAccompaniment: st.filePath ? separator.hasAccompaniment(st.filePath) : false }
        : null,
    };
  });

  /** 对当前正在播的片源做分离，产出伴奏文件。 */
  ipcMain.handle('separator:run', async (_e, opts = {}) => {
    const st = player.getStatus();
    const src = st.filePath;
    if (!src) return { ok: false, error: '当前没有在播放的曲目' };
    if (st.isStream) return { ok: false, error: '在线流不支持分离，请等它缓存到本地后再试' };

    const s = state.getSettings();
    const mode = opts.mode || (s.separationMode === 'off' ? 'plugin' : s.separationMode);
    const model = opts.model || s.separatorModel || 'htdemucs';
    const device = opts.device || s.separatorDevice || 'auto';
    if (opts.model || opts.mode) state.updateSettings({ separatorModel: model, separationMode: mode, separatorDevice: device });
    notify(`正在分离伴奏（模型 ${model}），请稍候…`, 'ok');
    const r = await separator.separate(src, {
      mode,
      pluginPath: s.separatorPluginPath,
      device,
      model,
    });
    if (r.ok && originalSource === src) {
      accompanimentSource = r.output;
      // 分离期间用户已经切到「伴唱」：完成后直接热切到 AI 伴奏
      if (player.getVocalMode?.() === 'accompaniment') {
        tryHotSwitchVocal('accompaniment').catch(() => {});
      }
      notify('伴奏分离完成，可切换到「伴唱」', 'ok');
    } else if (!r.ok) {
      notify('分离失败：' + r.error, 'warn');
    }
    // ⚠️ 这里必须返回分离结果本身。
    // 之前这段被一段"取流服务状态"的代码覆盖了返回值（复制粘贴残留），
    // 界面拿到的是 providers 状态，既看不到成败也看不到产物路径。
    return r;
  });
  /** 取流服务状态：界面据此显示"取流：maidong"或"未配置" */
  ipcMain.handle('providers:status', () => {
    try {
      const cfg = ktvApi.loadConfig();
      const list = ktvApi.availableProviders(cfg).map((p) => p.name);
      return { available: list, configFile: ktvApi.CONFIG_FILE, maidong: cfg.maidong };
    } catch (e) {
      return { available: [], error: e.message };
    }
  });

  ipcMain.handle('providers:ensureTemplate', () => ktvApi.ensureTemplate());
  ipcMain.handle('providers:reload', () => ({
    available: ktvApi.availableProviders(ktvApi.loadConfig()).map((p) => p.name),
  }));

  ipcMain.handle('player:loadLocal', (_e, song) => {
    // 本地文件如果是之前在线缓存的（同目录有 .json 元数据），恢复它的在线身份，
    // 这样歌词也能按原平台/原曲 id 精确加载，而不是只靠文件名猜。
    const meta = song?.filePath ? readOnlineCacheMeta(song.filePath) : null;
    if (meta?.songId) {
      const lp = meta.lyricPlatform || meta.platform || '';
      const lid = meta.lyricId || '';
      currentSong = {
        id: meta.songId, name: meta.title || song.name, title: meta.title || song.name,
        singer: meta.artist || '本地文件', artist: meta.artist || '', lang: '', accomp: 0,
        source: 'local', filename: song.filePath, platform: meta.platform, platformId: lid || meta.platformId || '',
        lyricPlatform: lp, lyricId: lid, kuwoId: meta.kuwoId || undefined,
        audioPlatform: meta.audioPlatform || meta.sourcePlatform || meta.platform || '',
        audioSource: meta.source || '',
        audioTitle: meta.audioTitle || '',
        durationDelta: meta.durationDelta ?? null,
        lyricUrl: meta.lyricUrl || '', online: true,
      };
    } else {
      currentSong = { id: song.id, name: song.name, singer: '本地文件', lang: '', accomp: 0, source: 'local', filename: song.filePath };
    }
    currentEntryId = null;
    supervisor.setSong(currentSong);
    ensureSongCover(currentSong);
    ensureLyricsForSong(currentSong);
    player.load(song.filePath, { accomp: 0 });
    player.play();
    return true;
  });

  ipcMain.handle('player:play', () => { player.play(); return true; });
  ipcMain.handle('player:pause', () => { player.pause(); return true; });
  ipcMain.handle('player:toggle', () => { player.togglePlay(); return true; });
  ipcMain.handle('player:stop', () => { player.stop(); return true; });
  ipcMain.handle('player:seek', (_e, ms) => { player.seek(ms); return true; });
  ipcMain.handle('player:seekRelative', (_e, d) => { player.seekRelative(d); return true; });
  ipcMain.handle('player:setVolume', (_e, v) => {
    player.setVolume(v);
    state.updateSettings({ volume: player.getVolume() });
    return player.getVolume();
  });
  ipcMain.handle('player:setVocalMode', async (_e, mode) => {
    if (accompanimentSource && originalSource && (mode === 'accompaniment' || mode === 'original')) {
      // 优先：外挂音轨 + 切 aid（热切换，不 seek 不断音）
      if (!(await tryHotSwitchVocal(mode))) {
        // 回退（libVLC 内核没有外挂音轨能力）：换文件
        const wantAccomp = mode === 'accompaniment';
        if (wantAccomp !== usingAccompaniment) {
          await switchSource(wantAccomp ? accompanimentSource : originalSource, wantAccomp);
        }
      }
    } else {
      player.setVocalMode(mode);
    }
    if (mode === 'original' || mode === 'accompaniment') state.updateSettings({ defaultVocalMode: mode });
    return true;
  });
  ipcMain.handle('player:setTrack', (_e, id) => { player.selectTrack(id); return true; });
  ipcMain.handle('player:setTrackMapping', (_e, map) => { player.setTrackMapping(map); return true; });
  ipcMain.handle('player:setChannelMapping', (_e, map) => { player.setChannelMapping(map); return true; });
  /**
   * 变调（半音）。只有 mpv 内核支持（rubberband 滤镜）；libVLC 3 没有变调滤波器，
   * 这时返回 false，界面会提示切内核。
   */
  ipcMain.handle('player:setPitch', async (_e, semitones) => changePitch({ semitones }));
  /** 相对调整：前端只发 ±1，当前值由主进程算，避免 250ms 状态轮询导致连点丢步。 */
  ipcMain.handle('player:setPitchDelta', async (_e, delta) => changePitch({ delta }));
  ipcMain.handle('player:status', () => statusWithSong());

  // ── 窗口全屏 ──
  ipcMain.handle('window:setFullscreen', (_e, on) => {
    if (!win) return false;
    win.setFullScreen(!!on);
    if (on) {
      // 全屏后布局会变，等一帧再让渲染进程重新上报视频区
      setTimeout(() => { if (surface) surface.scaleFactor = currentScaleFactor(); }, 200);
    }
    return true;
  });

  ipcMain.handle('video:setBounds', (_e, rect) => { if (surface) surface.setBounds(rect); return true; });
  ipcMain.handle('video:setVisible', (_e, visible) => {
    if (!surface) return false;
    visible ? surface.show() : surface.hide();
    return true;
  });
}

function statusWithSong() {
  // 复用播放器内部轮询刚取到的状态：再调一次 getStatus() 等于把
  // 每秒对 libVLC 的加锁调用翻倍，实测会直接拖慢解码。
  const st = player.lastStatus() || player.getStatus();
  // 一次取队列，避免每 250ms 重复分配（这个函数被状态推送高频调用）
  const queued = state
    ? state.getQueue().filter((q) => q.status === 'waiting' || q.status === 'playing')
    : [];
  return {
    ...st,
    // 切歌解析期间：播放器 residual status 还是上一首的时间，强制显示 0
    ...(preparingNext ? { time: 0, playing: false, filePath: '', stateName: 'Stopped' } : {}),
    song: currentSong,
    playable: preparingNext ? false : !!st.filePath,
    queueLength: queued.filter((q) => q.status === 'waiting').length,
    // 已在队列里的曲目 id：界面据此把列表里的歌标成"已点"并禁止重复点
    queuedIds: queued.map((q) => q.songId),
    cache: getCacheStats(),
    hasAccompaniment: !!accompanimentSource,
    usingAccompaniment,
  };
}

let lastWindowTitle = '';
function pushStatus() {
  if (!win || win.isDestroyed() || !player) return;
  try { win.webContents.send('player:status', statusWithSong()); } catch { /* 销毁中 */ }
  // 把歌名写进窗口标题。
  // ⚠️ 控制条里那块歌名在窄窗口会被挤成 0 宽（音量/快进/变调都要位置），
  // 在线 MV 又不在任何列表里 —— 不写标题的话用户就完全看不到"正在播什么"了。
  const title = currentSong ? `麦可KTV — ${currentSong.name}` : '麦可KTV';
  if (title !== lastWindowTitle) {
    lastWindowTitle = title;
    try { win.setTitle(title); } catch { /* 销毁中 */ }
  }
}


app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  if (DEV) {
    globalShortcut.register('F12', () => {
      const w = BrowserWindow.getFocusedWindow();
      if (w) w.webContents.toggleDevTools();
    });
  }

  state = new UserState(STATE_FILE).load();
  {
    const s0 = state.getSettings();
    const expectedPure = s0.cacheAudio === false && s0.cacheVideo === false;
    if (s0.pureOnline !== expectedPure) state.updateSettings({ pureOnline: expectedPure });
  }
  applyMediaRoots(state.getSettings().cacheDir);
  lyrics = new LyricsService({
    cacheDir: path.join(paths.P.dataRoot, 'lyrics'),
    // B站找歌词时用各平台已登录的账号态去搜（QQ 优先）
    searchPlatform: async (platform, keyword, opts) => {
      const cookie = platformAuth ? await platformAuth.getCookieHeader(platform) : '';
      return ktvApi.searchPlatform(platform, keyword, opts || {}, { cookie });
    },
  });
  lyrics.setMemoryOnly(!!state.getSettings().pureOnline);
  lyrics.init();
  // 老缓存后台补到逐字数据时，如果正是当前这首歌，立刻把卡拉OK字幕挂上去
  lyrics.onWordsReady = (songId, words) => {
    if (currentSong && currentSong.id === songId) applyVideoLyricsFromCache(songId);
    // 让已打开的歌词条也重新取一次（老缓存升级成真逐字后要立刻切过去）
    try { win?.webContents.send('lyrics:wordsReady', songId); } catch { /* 忽略 */ }
  };
  try { ktvApi.ensureTemplate(); } catch (e) { console.warn('[providers] 配置模板写入失败:', e.message); }

  createWindow();
  platformAuth = new PlatformAuthService({
    filePath: path.join(paths.stateDir(), 'platform-auth.json'),
    safeStorage,
    session,
    BrowserWindow,
    parentWindow: win,
  });
  try {
    startPlayer();
  } catch (err) {
    dialog.showErrorBox('播放器初始化失败',
      `${err.message}\n\n请先执行 poc/player/fetch-vlc.ps1 获取 libVLC 运行时。`);
    app.quit();
    return;
  }
  registerIpc();

  // 修复历史上缓存下来的、带损坏包的 .ts 片源（后台顺序执行，不阻塞启动）。
  // maidong 的片源普遍带损坏包，不修复就会一直一卡一卡。
  for (const root of mediaRoots()) {
    repairDir(root, { mode: state.getSettings().repairMode })
      .then((r) => { if (r.repaired || r.failed) console.log(`[repair] 启动修复(${path.basename(root)})：修复 ${r.repaired} 个，失败 ${r.failed} 个`); })
      .catch(() => { /* 修复失败不影响播放 */ });
  }

  const catalogDirOverride = state.getSettings().catalogDir;
  catalog = new CatalogService(catalogDirOverride ? { dbPath: path.join(catalogDirOverride, 'muse.db') } : {});
  startCatalog();
  // Muse 曲库 30 天自动同步（后台执行，不阻塞启动；失败时继续使用本地曲库）
  if (!SMOKE) setTimeout(() => { maybeAutoSyncMuseCatalog(); }, 1500);

  // 封面服务：曲库没有封面数据，按歌名+歌手去网易云查，按 songId 永久缓存
  covers = new CoverService({
    cacheFile: path.join(paths.P.dataRoot, 'covers', 'covers.json'),
    fetchCover: fetchNeteaseCover,
  }).init();
  covers.setMemoryOnly(!!state.getSettings().pureOnline);
  covers.setCacheImages(state.getSettings().cacheCoverAfterPlay !== false);
  // 解析完一张就推给界面（封面是一个一个冒出来的，不阻塞列表）
  covers.onReady = (songId, url) => {
    // 正在播的曲目补到封面：立刻回填状态，音频分栏的唱片才能转起来
    if (url && currentSong && String(currentSong.id) === String(songId)) {
      currentSong = { ...currentSong, cover: url };
      try { supervisor.setSong(currentSong); } catch { /* 忽略 */ }
      pushStatus();
    }
    if (url) { try { state.updateHistoryCover(songId, url); } catch { /* 忽略 */ } }
    try { win?.webContents?.send('covers:ready', { songId, url }); } catch { /* 销毁中 */ }
  };
  try { migrateLegacyCoverNames(); } catch { /* 迁移失败不影响启动 */ }

  // 局域网手机点歌（失败不影响主流程）
  startLanServer().catch((e) => console.warn('[lan] 启动异常:', e.message));

  statusTimer = setInterval(pushStatus, 250);

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

  // 启动默认不播放：上次的队列保留在「已点」里（加载时 playing 已复位成 waiting，
  // 见 state.js），只做后台预下载，不自动 playNext。用户想唱时自己点，不会一开软件就出声。
  if (state.getQueue().length) {
    setTimeout(() => { prefetchQueue(); prefetchOnlineQueue(); }, 1500);
  }

  // --play=<musicNo>：启动后自动播一首（kiosk 与自测用）
  const playArg = process.argv.find((a) => a.startsWith('--play='));
  if (playArg) {
    const musicNo = playArg.slice('--play='.length);
    setTimeout(async () => {
      try {
        const song = await catalog.songByMusicNo(musicNo);
        if (!song) { notify("找不到曲目 " + musicNo); return; }
        state.addToQueue(song, {});
        await playNextInQueue();
      } catch (e) { notify("自动播放失败：" + e.message); }
    }, 3000);
  }

  if (SMOKE) {
    runSmoke({ win, player, surface, libraryDir: DEMO_MEDIA_DIR, catalog: () => catalog, state })
      .then((code) => {
        if (statusTimer) clearInterval(statusTimer);
        player.dispose(); surface.destroy(); if (catalog) catalog.stop(); if (state) state.flush();
        app.exit(code);
      })
      .catch((err) => { console.error('冒烟测试异常:', err); app.exit(1); });
  }
});

app.on('window-all-closed', () => {
  stopLanServer().catch(() => {});
  globalShortcut.unregisterAll();
  if (clickTimer) { clearInterval(clickTimer); clickTimer = null; }
  if (statusTimer) clearInterval(statusTimer);
  if (player) player.dispose();
  if (surface) surface.destroy();
  if (catalog) catalog.stop();
  if (state) state.flush();
  app.quit();
});
