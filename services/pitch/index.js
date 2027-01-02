/**
 * 原唱逐字音高分析管线
 * ====================
 * 本地媒体文件 -> ffmpeg 解码成单声道 f32 PCM -> Phonalyze 逐帧 F0 检测
 * -> 按逐字歌词时间轴聚合 -> 缓存 JSON。
 *
 * 全程离线、后台执行；不修改播放链路，不接麦克风。
 */
'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
const detect = require('./detect');
const { attachWordPitch } = require('./aggregate');

const CACHE_VERSION = 3;
const DECODE_RATE = 16000;
const MAX_PCM_BYTES = 256 * 1024 * 1024; // 16 kHz 单声道约 2.3 小时

/** ffmpeg 可执行文件：环境变量 → 随包 runtime → 开发目录 → PATH。 */
function resolveFfmpeg() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  const repo = path.resolve(__dirname, '..', '..');
  const candidates = [
    path.join(process.resourcesPath || '', 'runtime', 'ffmpeg', 'ffmpeg.exe'),
    path.join(repo, 'resources', 'runtime', 'ffmpeg', 'ffmpeg.exe'),
    'ffmpeg',
  ];
  for (const c of candidates) {
    try { if (!c || c === 'ffmpeg' || fs.existsSync(c)) return c; } catch { /* 忽略 */ }
  }
  return 'ffmpeg';
}

/** 解码音轨为 f32le PCM（默认立体声，便于中置人声 + 侧向伴奏串音门控）。 */
function decodePcm(filePath, opts = {}) {
  const rate = Number(opts.rate) || DECODE_RATE;
  const channels = Number(opts.channels) || 2;
  const ffmpeg = resolveFfmpeg();
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(ffmpeg, [
      '-v', 'error', '-nostdin', '-i', filePath,
      '-vn', '-ac', String(channels), '-ar', String(rate), '-f', 'f32le', '-',
    ], { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true });
    const chunks = [];
    let total = 0;
    let stderr = '';
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* 忽略 */ }
      reject(err);
    };
    child.stdout.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_PCM_BYTES) return fail(new Error('音频过长，超出音高分析上限'));
      chunks.push(chunk);
    });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => fail(new Error(`无法启动 ffmpeg：${e.message}`)));
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) return reject(new Error(`音频解码失败（ffmpeg ${code}）：${stderr.trim().slice(0, 200)}`));
      const buf = Buffer.concat(chunks);
      const samples = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
      if (!samples.length) return reject(new Error('音频没有可分析的音轨'));
      resolve({ samples, rate, channels });
    });
  });
}

function decodeMonoPcm(filePath, opts = {}) {
  return decodePcm(filePath, { ...opts, channels: 1 });
}

function cachePath(dataRoot, songId) {
  const safe = String(songId || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(dataRoot, 'lyrics', 'pitch', `${safe}.json`);
}

async function loadCache(dataRoot, songId) {
  try {
    const data = JSON.parse(await fsp.readFile(cachePath(dataRoot, songId), 'utf8'));
    if (data && data.version === CACHE_VERSION && Array.isArray(data.notes)) return data;
  } catch { /* 无缓存 */ }
  return null;
}

async function saveCache(dataRoot, songId, result) {
  const file = cachePath(dataRoot, songId);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify({ version: CACHE_VERSION, songId, ...result }), 'utf8');
  await fsp.rename(tmp, file);
}

/**
 * 分析单个本地媒体文件并聚合到逐字歌词。
 * @param {object} opts
 * @param {string} opts.filePath 本地媒体文件
 * @param {Array}  opts.wordLines 逐字歌词
 * @param {(p:number)=>void} [opts.onProgress]
 * @returns {Promise<{hop:number, notes:Array, analyzedFrames:number, coverage:number}>}
 */
async function analyzeFile(opts = {}) {
  const { filePath, wordLines, onProgress } = opts;
  if (!filePath || !fs.existsSync(filePath)) throw new Error('找不到可分析的本地音频');
  if (!Array.isArray(wordLines) || !wordLines.length) throw new Error('没有逐字歌词，无法做逐字音高');
  const { samples, rate } = await decodeMonoPcm(filePath);
  const result = detect.analyze(samples, rate, (p) => {
    try { onProgress?.(p); } catch { /* 忽略回调异常 */ }
  });
  const { notes, analyzedFrames } = attachWordPitch(wordLines, result, {
    minConfidence: 0.2,
    minFrames: 3,
    a4: 440,
  });
  const voiced = notes.filter((n) => n.pitch).length;
  return {
    hop: result.hop,
    notes,
    analyzedFrames,
    coverage: notes.length ? Math.round((voiced / notes.length) * 100) : 0,
  };
}

module.exports = {
  CACHE_VERSION, DECODE_RATE,
  resolveFfmpeg, decodePcm, decodeMonoPcm, cachePath, loadCache, saveCache, analyzeFile,
  detect, attachWordPitch,
};
