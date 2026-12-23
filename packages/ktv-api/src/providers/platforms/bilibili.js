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
const crypto = require('crypto');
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

async function apiJson(url, fetchImpl, userCookie = '') {
  const anonCookie = await getCookie(fetchImpl);
  // 已登录时把账号 Cookie 放前面；buvid 只是风控指纹，两者可以共存
  const cookie = [String(userCookie || '').replace(/^\s*;\s*/, ''), anonCookie].filter(Boolean).join('; ');
  const headers = cookie ? { ...HEADERS, Cookie: cookie } : HEADERS;
  return fetchJson(url, { headers, fetch: fetchImpl });
}

/* B站 WBI 签名：搜索接口从 2025 起对未签名请求频繁返回 412 */
const WBI_MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];
let wbiCache = null;
const searchCache = new Map();   // 搜索结果短缓存：B站风控抖动时复用上一次成功结果
async function getWbiKeys(fetchImpl, userCookie = '') {
  if (wbiCache && Date.now() - wbiCache.at < 30 * 60 * 1000) return wbiCache;
  const json = await apiJson(`${API}/x/web-interface/nav`, fetchImpl, userCookie);
  const img = String(json?.data?.wbi_img?.img_url || '').split('/').pop().split(/\?|\./)[0];
  const sub = String(json?.data?.wbi_img?.sub_url || '').split('/').pop().split(/\?|\./)[0];
  if (!img || !sub) throw new Error('没有拿到 B站 WBI 密钥');
  const raw = img + sub;
  wbiCache = { at: Date.now(), mixinKey: WBI_MIXIN_TAB.map((i) => raw[i]).join('') };
  return wbiCache;
}

function wbiSign(params, mixinKey) {
  const clean = (v) => String(v).replace(/[!'()*+,./:;<=>?@[\\\]^`{|}~]/g, '');
  const q = Object.keys(params)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(clean(params[k]))}`)
    .join('&');
  const wts = Math.floor(Date.now() / 1000);
  const withTs = `${q}&wts=${wts}`;
  const wRid = crypto.createHash('md5').update(withTs + mixinKey).digest('hex');
  return `${withTs}&w_rid=${wRid}`;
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
    artist: stripTags(it.author || it.upper?.name || it.owner?.name) || 'Bilibili',
    duration: parseDuration(it.duration),
    hasMv: true,
    mvId: bvid,
    album: stripTags(it.typename || ''),
    cover: pic,
  });
}

async function search(keyword, opts = {}, ctx = {}) {
  const kw = cleanKeyword(keyword);
  if (!kw) return fail('请输入搜索词', 'PLATFORM_UNAVAILABLE');
  const page = Math.max(1, Number(opts.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(opts.pageSize) || 20));
  const params = { search_type: 'video', keyword: kw, page, page_size: pageSize };
  const cacheKey = `${kw}|${page}|${pageSize}`;
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.result;
  const asSongs = (json) => {
    if (json?.code !== 0) return null;
    const list = Array.isArray(json.data?.result) ? json.data.result.filter((x) => x.type === 'video' || x.bvid) : [];
    const songs = list.map(mapSearchItem).filter(Boolean);
    if (!songs.length) return null;
    const result = okSongs(songs, list.length >= pageSize && page < (json.data?.numPages || 1));
    searchCache.set(cacheKey, { at: Date.now(), result });
    if (searchCache.size > 60) searchCache.delete(searchCache.keys().next().value);
    return result;
  };
  // B站 WBI 偶发返回空/412，刷新密钥重试几次；比直接报错稳得多
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      if (attempt > 0) wbiCache = null;
      const { mixinKey } = await getWbiKeys(opts.fetch, ctx.cookie);
      const signed = wbiSign(params, mixinKey);
      const r = asSongs(await apiJson(`${API}/x/web-interface/wbi/search/type?${signed}`, opts.fetch, ctx.cookie));
      if (r) return r;
    } catch { /* 下一次重试 */ }
  }
  try {
    const url = `${API}/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(kw)}&page=${page}&page_size=${pageSize}`;
    const r = asSongs(await apiJson(url, opts.fetch, ctx.cookie));
    if (r) return r;
  } catch { /* 下面统一报错 */ }
  return fail('Bilibili 搜索失败: 未返回结果', 'NO_PLAYABLE_RESOURCE');
}

async function hot(opts = {}, ctx = {}) {
  const page = Math.max(1, Number(opts.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(opts.pageSize) || 20));
  try {
    const url = `${API}/x/web-interface/popular?pn=${page}&ps=${pageSize}`;
    const json = await apiJson(url, opts.fetch, ctx.cookie);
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

/** 多P视频用 BVxxx_pN 表示第 N P；单P/普通视频保持纯 BV 号 */
function splitPartId(id) {
  const m = /^(.+?)_p(\d+)$/.exec(String(id || ''));
  return m ? { bvid: m[1], page: Math.max(1, Number(m[2]) || 1) } : { bvid: String(id || ''), page: 1 };
}

async function resolveCid(bvidOrId, fetchImpl, userCookie = '') {
  const { bvid, page } = splitPartId(bvidOrId);
  const json = await apiJson(`${API}/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, fetchImpl, userCookie);
  if (json.code !== 0 || !json.data?.cid) throw new Error(json.message || '视频不存在');
  const d = json.data;
  const pages = Array.isArray(d.pages) ? d.pages : [];
  const chosen = pages.length > 1 ? (pages[Math.min(Math.max(1, page), pages.length) - 1] || pages[0]) : null;
  return {
    bvid,
    cid: chosen?.cid || d.cid,
    duration: Number(chosen?.duration ?? d.duration) || 0,
    title: chosen?.part || d.title || '',
  };
}

/** 设置页的 MV 清晰度 → B站 qn。116=1080P高清(无需大会员)，127=1080P高码率(需大会员) */
const QN_BY_QUALITY = {
  auto: 120,  // 自动=请求 B站最高档，源站按账号权限回落
  2160: 120, '4k': 120, '4khdr': 126,
  127: 127, '1080h': 127, 1080: 116,
  720: 64, 480: 32, 360: 16,
};
const QUALITY_LABEL = { 126: '4K HDR', 120: '4K', 127: '1080P 高码率', 116: '1080P', 74: '720P60', 64: '720P', 32: '480P', 16: '360P' };
function qnForQuality(value) {
  return QN_BY_QUALITY[String(value ?? '').toLowerCase()] || 116;  // 默认优先 1080P
}

/** B站音频流 → 可读音质标签（Hi-Res / 杜比 / AAC 码率） */
function biliAudioQuality(a) {
  if (!a) return '';
  const id = Number(a.id);
  if (id === 30251) return 'FLAC 24bit（Hi-Res无损）';
  if (id === 30250) return '杜比全景声';
  const bw = Number(a.bandwidth) || 0;
  return bw ? `AAC ${Math.round(bw / 1000)}kbps` : 'AAC';
}

/** 汇总 DASH 里所有音频流：普通 audio + dolby.audio + flac.audio（Hi-Res 无损单独放在 flac 字段） */
function collectBiliAudio(dash = {}) {
  const out = [...(dash.audio || [])];
  const pushOne = (x) => {
    if (!x) return;
    if (Array.isArray(x)) out.push(...x);
    else if (typeof x === 'object' && (x.baseUrl || x.base_url)) out.push(x);
  };
  pushOne(dash.dolby?.audio);
  pushOne(dash.flac?.audio);
  return out;
}

/** 从 DASH 视频流里挑最接近目标 qn 的一路，优先 H.264 保证 mpv 兼容 */
function pickBiliVideo(videos, targetQn) {
  const list = (videos || []).filter((v) => v.baseUrl || v.base_url);
  if (!list.length) return null;
  const targetHeight = { 120: 2160, 126: 2160, 127: 1080, 116: 1080, 74: 720, 64: 720, 32: 480, 16: 360 }[Number(targetQn)] || 1080;
  const codecRank = (v) => (/avc1/i.test(String(v.codecs || '')) ? 0 : /hev1|hvc1/i.test(String(v.codecs || '')) ? 1 : 2);
  const score = (v) => {
    const id = Number(v.id);
    const h = Number(v.height) || 0;
    if (id === Number(targetQn)) return -10000 + codecRank(v);
    return Math.abs(h - targetHeight) * 10 + (h > targetHeight ? 1 : 0) + codecRank(v) * 3;
  };
  return list.slice().sort((a, b) => score(a) - score(b))[0];
}

/** 视频（带画面+声音）：DASH 用于 4K/Hi-Res 合流；普通档位仍用 fnval=1 单文件 mp4 */
async function resolveMv(bvid, opts = {}, ctx = {}) {
  if (!bvid) return notSupported('缺少 Bilibili 视频 id');
  try {
    const { bvid: realBvid, cid, duration } = await resolveCid(bvid, opts.fetch, ctx.cookie);
    const qn = qnForQuality(opts.quality ?? ctx.biliQuality ?? ctx.quality);
    const hires = opts.hires !== undefined ? !!opts.hires : ctx.biliHires !== false;
    const base = `bvid=${encodeURIComponent(realBvid)}&cid=${cid}`;

    // 1) 先问 DASH：拿 4K / 1080P+ 视频流和 Hi-Res / 杜比音频流
    let chosenVideo = null;
    let chosenAudio = null;
    let dashQuality = '';
    try {
      const dashJson = await apiJson(`${API}/x/player/playurl?${base}&fnval=4048&qn=${qn}&fnver=0&fourk=1`, opts.fetch, ctx.cookie);
      if (dashJson.code === 0) {
        const dash = dashJson.data?.dash || {};
        chosenVideo = pickBiliVideo(dash.video, qn);
        chosenAudio = pickBiliAudio(collectBiliAudio(dash), hires);
        // 部分账号的 Hi-Res 音轨只在 qn=127 的 DASH 响应里返回；4K 视频流已拿到时单独补查音轨
        if (hires && ![30251, 30250].includes(Number(chosenAudio?.id))) {
          try {
            const hiJson = await apiJson(`${API}/x/player/playurl?${base}&fnval=4048&qn=127&fnver=0&fourk=1`, opts.fetch, ctx.cookie);
            if (hiJson.code === 0) {
              const hiDash = hiJson.data?.dash || {};
              const hiAudio = pickBiliAudio(collectBiliAudio(hiDash), true);
              if ([30251, 30250].includes(Number(hiAudio?.id))) chosenAudio = hiAudio;
            }
          } catch { /* 补查失败就用原音轨 */ }
        }
        if (chosenVideo) dashQuality = QUALITY_LABEL[Number(chosenVideo.id)] || `${chosenVideo.height || ''}P`.trim();
      }
    } catch { /* DASH 失败就走下面的 mp4 单文件 */ }

    // 2) 再问 fnval=1 单文件 mp4：普通档位直接播它，同时作为 4K 合流失败时的回退地址
    let first = '';
    let quality = dashQuality;
    try {
      const url = `${API}/x/player/playurl?${base}&fnval=1&qn=${qn}&fnver=0&fourk=1`;
      const json = await apiJson(url, opts.fetch, ctx.cookie);
      if (json.code === 0) {
        const durl = json.data?.durl || [];
        first = durl[0]?.url || durl[0]?.backup_url?.[0] || '';
        // 单文件 mp4 才是实际播放的档位；未登录时 DASH 可能只给 480P，不能拿它当结果
        quality = QUALITY_LABEL[json.data?.quality] || dashQuality || String(json.data?.quality || qn);
      }
    } catch { /* 忽略，下面统一判断 */ }

    const audioId = Number(chosenAudio?.id);
    // B站单文件 durl 实测最高只给 720P，不能用来兑现 1080P/1080P+/4K 档位；
    // 只要 DASH 同时拿到视频流和音频流，就统一走合流，确保设置里的清晰度真正生效。
    const needMerge = !!(chosenVideo && chosenAudio);
    if (needMerge) {
      return {
        ok: true, url: first,
        dashVideoUrl: chosenVideo.baseUrl || chosenVideo.base_url,
        dashAudioUrl: chosenAudio.baseUrl || chosenAudio.base_url,
        dashAudioId: audioId,
        quality: dashQuality || quality,
        audioQuality: biliAudioQuality(chosenAudio),
        needsDownload: true, needsMerge: true,
        referrer: 'https://www.bilibili.com/', userAgent: UA,
        platform: 'bilibili', duration, source: 'bilibili-mv',
      };
    }
    if (!first) return noPlayable('Bilibili 没有返回可播放的视频地址');
    return {
      ok: true, url: first, quality,
      audioQuality: '',
      needsDownload: true, referrer: 'https://www.bilibili.com/', userAgent: UA,
      platform: 'bilibili', duration, source: 'bilibili-mv',
    };
  } catch (e) {
    return fail('取 Bilibili 视频地址失败: ' + e.message, errorReason(e.message));
  }
}

/** B站 DASH 音频流：30251=Hi-Res无损，30250=杜比全景声，30280=192K，30232=132K，30216=64K */
function pickBiliAudio(audios, hires = true) {
  const list = (audios || []).filter((a) => a.baseUrl || a.base_url);
  if (!list.length) return null;
  const byId = (id) => list.find((a) => Number(a.id) === id);
  if (hires) {
    return byId(30251) || byId(30250)
      || list.slice().sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0))[0];
  }
  // 关闭 Hi-Res 时排除 Hi-Res/杜比流，只取普通最高码率
  const standard = list.filter((a) => ![30250, 30251].includes(Number(a.id)));
  const pool = standard.length ? standard : list;
  return pool.slice().sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0))[0];
}

/** 纯音频：fnval=16 返回 DASH，按设置选 Hi-Res/杜比或普通最高码率音频流 */
async function resolveAudio(bvid, opts = {}, ctx = {}) {
  if (!bvid) return noPlayable('缺少 Bilibili 视频 id');
  try {
    const { bvid: realBvid, cid, duration } = await resolveCid(bvid, opts.fetch, ctx.cookie);
    const qn = qnForQuality(opts.quality ?? ctx.biliQuality ?? ctx.quality);
    const url = `${API}/x/player/playurl?bvid=${encodeURIComponent(realBvid)}&cid=${cid}&fnval=16&qn=${qn}&fnver=0&fourk=0`;
    const json = await apiJson(url, opts.fetch, ctx.cookie);
    if (json.code !== 0) return noPlayable(json.message || 'Bilibili 音频地址获取失败');
    const audios = collectBiliAudio(json.data?.dash || {});
    const hires = opts.hires !== undefined ? !!opts.hires : ctx.biliHires !== false;
    const a = pickBiliAudio(audios, hires);
    if (!a) return noPlayable('Bilibili 没有返回可播放的音频流');
    const streamUrl = a.baseUrl || a.base_url;
    const quality = biliAudioQuality(a) || 'audio';
    return {
      ok: true, url: streamUrl,
      quality,
      audioQuality: quality,
      needsDownload: true, referrer: 'https://www.bilibili.com/', userAgent: UA,
      platform: 'bilibili', duration, source: 'bilibili-audio',
    };
  } catch (e) {
    return fail('取 Bilibili 音频地址失败: ' + e.message, errorReason(e.message));
  }
}

/**
 * 粘贴 B站链接解析视频：支持完整 URL、BV 号、av 号。
 * 返回的是搜索结果同款曲目结构，前端可以直接塞进列表/点歌队列。
 */
async function parseLink(link, opts = {}, ctx = {}) {
  const text = String(link || '').trim();
  if (!text) return fail('请先粘贴 B站视频链接');
  const bv = /\b(BV[0-9A-Za-z]{10})\b/.exec(text)?.[1] || '';
  const av = !bv ? /av(\d+)/i.exec(text)?.[1] : '';
  if (!bv && !av) return fail('没识别到 BV 号或 av 号，请粘贴 B站视频链接');
  try {
    const u = bv
      ? `${API}/x/web-interface/view?bvid=${encodeURIComponent(bv)}`
      : `${API}/x/web-interface/view?aid=${encodeURIComponent(av)}`;
    const json = await apiJson(u, opts.fetch, ctx.cookie);
    if (json.code !== 0 || !json.data?.bvid) return fail(json.message || '视频解析失败');
    const d = json.data;
    const baseId = d.bvid || (d.aid ? `av${d.aid}` : '');
    const pages = Array.isArray(d.pages) ? d.pages : [];
    const wantPage = Math.max(1, Number(/[?&]p=(\d+)/.exec(text)?.[1]) || 1);
    // 合集/多P视频：链接里的 p=N 就是第 N P，不能把整个 10 小时合集当一首歌
    if (pages.length > 1) {
      const page = Math.min(wantPage, pages.length);
      const part = pages[page - 1] || pages[0];
      const id = `${baseId}_p${page}`;
      const song = normalizeSong({
        platform: 'bilibili', id,
        title: stripTags(part?.part) || stripTags(d.title) || id,
        artist: stripTags(d.owner?.name) || 'Bilibili',
        duration: Number(part?.duration) || 0,
        hasMv: true, mvId: id,
        album: stripTags(d.title || ''),
        cover: d.pic || '',
      });
      return { ok: true, song };
    }
    const song = normalizeSong({
      platform: 'bilibili', id: baseId,
      title: stripTags(d.title) || baseId,
      artist: stripTags(d.owner?.name) || 'Bilibili',
      duration: Number(d.duration) || 0,
      hasMv: true, mvId: baseId,
      album: stripTags(d.tname || ''),
      cover: d.pic || '',
    });
    return { ok: true, song };
  } catch (e) {
    return fail('B站链接解析失败: ' + e.message, errorReason(e.message));
  }
}

module.exports = {
  id: 'bilibili', label: '哔哩哔哩', needsAuth: false, auth: true, mv: true,
  search, hot, parseLink, resolveAudio, resolveMv, qnForQuality, QUALITY_LABEL, pickBiliAudio, pickBiliVideo, collectBiliAudio,
};
