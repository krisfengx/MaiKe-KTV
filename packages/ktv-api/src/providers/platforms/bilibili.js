'use strict';

/**
 * Bilibili 音乐源
 * ===============
 * 搜索视频（音乐 MV / 现场 / 翻唱合集等），播放视频（MV）或纯音频（DASH 音频流）。
 *
 * 接口（均无需登录）：
 *   搜索   GET https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=...&page=&page_size=
 *   详情   GET https://api.bilibili.com/x/web-interface/view?bvid=...        -> cid / duration
 *   播放   GET https://api.bilibili.com/x/player/playurl?bvid=&cid=&fnval=1&qn=64   -> durl mp4（带画面+声音）
 *          GET https://api.bilibili.com/x/player/playurl?bvid=&cid=&fnval=16&qn=64  -> dash.audio 纯音频
 *   热门   GET https://api.bilibili.com/x/web-interface/popular?pn=&ps=
 *
 * ⚠️ B 站媒体 CDN 校验 Referer（必须是 https://www.bilibili.com/），直接交给 mpv 播会 403，
 * 所以 resolveMv/resolveAudio 返回 needsDownload: true，由主进程先下载到本地再播放。
 */
const {
  cleanKeyword, normalizeSong, okSongs, fail, noPlayable, notSupported, errorReason, fetchJson,
} = require('./common');

const API = 'https://api.bilibili.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const HEADERS = {
  'User-Agent': UA,
  Referer: 'https://www.bilibili.com/',
};

// B 站接口没有 Cookie 时会 412 风控：先调 /x/frontend/finger/spi 拿 buvid3/buvid4 再带上。
let cookieCache = '';
async function getCookie(fetchImpl) {
  if (cookieCache) return cookieCache;
  try {
    const j = await fetchJson(`${API}/x/frontend/finger/spi`, { headers: HEADERS, fetch: fetchImpl });
    const b3 = j?.data?.b_3 || '';
    const b4 = j?.data?.b_4 || '';
    cookieCache = [b3 && `buvid3=${b3}`, b4 && `buvid4=${encodeURIComponent(b4)}`].filter(Boolean).join('; ');
  } catch { cookieCache = ''; }
  return cookieCache;
}

async function apiJson(url, fetchImpl) {
  const cookie = await getCookie(fetchImpl);
  const headers = cookie ? { ...HEADERS, Cookie: cookie } : HEADERS;
  return fetchJson(url, { headers, fetch: fetchImpl });
}

function stripTags(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseDuration(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
  const s = String(v || '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  const parts = s.split(':').map((x) => Number(x) || 0);
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function mapSearchItem(it = {}) {
  const bvid = it.bvid || '';
  if (!bvid) return null;
  const pic = it.pic ? (String(it.pic).startsWith('//') ? 'https:' + it.pic : it.pic) : '';
  return normalizeSong({
    platform: 'bilibili',
    id: bvid,
    title: stripTags(it.title) || bvid,
    artist: stripTags(it.author) || 'Bilibili',
    duration: parseDuration(it.duration),
    hasMv: true,
    mvId: bvid,
    album: stripTags(it.typename || ''),
    cover: pic,
  });
}

async function search(keyword, opts = {}) {
  const kw = cleanKeyword(keyword);
  if (!kw) return fail('请输入搜索词', 'PLATFORM_UNAVAILABLE');
  const page = Math.max(1, Number(opts.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(opts.pageSize) || 20));
  try {
    const url = `${API}/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(kw)}&page=${page}&page_size=${pageSize}`;
    const json = await apiJson(url, opts.fetch);
    if (json.code !== 0) return fail('Bilibili 搜索失败: ' + (json.message || json.code), errorReason(json.message));
    const list = Array.isArray(json.data?.result) ? json.data.result.filter((x) => x.type === 'video' || x.bvid) : [];
    const songs = list.map(mapSearchItem).filter(Boolean);
    return okSongs(songs, list.length >= pageSize && page < (json.data?.numPages || 1));
  } catch (e) {
    return fail('Bilibili 搜索失败: ' + e.message, errorReason(e.message));
  }
}

async function hot(opts = {}) {
  const page = Math.max(1, Number(opts.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(opts.pageSize) || 20));
  try {
    const url = `${API}/x/web-interface/popular?pn=${page}&ps=${pageSize}`;
    const json = await apiJson(url, opts.fetch);
    if (json.code !== 0) return fail('Bilibili 热门获取失败: ' + (json.message || json.code), errorReason(json.message));
    const list = json.data?.list || [];
    const songs = list.map((it) => normalizeSong({
      platform: 'bilibili',
      id: it.bvid,
      title: stripTags(it.title) || it.bvid,
      artist: stripTags(it.owner?.name) || 'Bilibili',
      duration: parseDuration(it.duration),
      hasMv: true,
      mvId: it.bvid,
      album: stripTags(it.tname || ''),
      cover: it.pic || '',
    })).filter((s) => s.id);
    return okSongs(songs, list.length >= pageSize);
  } catch (e) {
    return fail('Bilibili 热门获取失败: ' + e.message, errorReason(e.message));
  }
}

async function resolveCid(bvid, fetchImpl) {
  const json = await apiJson(`${API}/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, fetchImpl);
  if (json.code !== 0 || !json.data?.cid) throw new Error(json.message || '视频不存在');
  return { cid: json.data.cid, duration: Number(json.data.duration) || 0, title: json.data.title || '' };
}

/** 视频（带画面+声音）：fnval=1 返回单文件 mp4 */
async function resolveMv(bvid, opts = {}, ctx = {}) {
  if (!bvid) return notSupported('缺少 Bilibili 视频 id');
  try {
    const { cid, duration } = await resolveCid(bvid, opts.fetch);
    const url = `${API}/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&fnval=1&qn=64&fnver=0&fourk=0`;
    const json = await apiJson(url, opts.fetch);
    if (json.code !== 0) return noPlayable(json.message || 'Bilibili 播放地址获取失败');
    const durl = json.data?.durl || [];
    const first = durl[0]?.url || durl[0]?.backup_url?.[0] || '';
    if (!first) return noPlayable('Bilibili 没有返回可播放的视频地址');
    return {
      ok: true, url: first, quality: '720',
      needsDownload: true, referrer: 'https://www.bilibili.com/', userAgent: UA,
      platform: 'bilibili', duration, source: 'bilibili-mv',
    };
  } catch (e) {
    return fail('取 Bilibili 视频地址失败: ' + e.message, errorReason(e.message));
  }
}

/** 纯音频：fnval=16 返回 DASH，取最高码率音频流 */
async function resolveAudio(bvid, opts = {}, ctx = {}) {
  if (!bvid) return noPlayable('缺少 Bilibili 视频 id');
  try {
    const { cid, duration } = await resolveCid(bvid, opts.fetch);
    const url = `${API}/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&fnval=16&qn=64&fnver=0&fourk=0`;
    const json = await apiJson(url, opts.fetch);
    if (json.code !== 0) return noPlayable(json.message || 'Bilibili 音频地址获取失败');
    const audios = (json.data?.dash?.audio || []).filter((a) => a.baseUrl || a.base_url);
    if (!audios.length) return noPlayable('Bilibili 没有返回可播放的音频流');
    audios.sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0));
    const a = audios[0];
    const streamUrl = a.baseUrl || a.base_url;
    return {
      ok: true, url: streamUrl,
      quality: a.bandwidth ? Math.round(Number(a.bandwidth) / 1000) + 'k' : 'audio',
      needsDownload: true, referrer: 'https://www.bilibili.com/', userAgent: UA,
      platform: 'bilibili', duration, source: 'bilibili-audio',
    };
  } catch (e) {
    return fail('取 Bilibili 音频地址失败: ' + e.message, errorReason(e.message));
  }
}

module.exports = { id: 'bilibili', label: 'Bilibili', needsAuth: false, auth: false, mv: true, search, hot, resolveAudio, resolveMv };
