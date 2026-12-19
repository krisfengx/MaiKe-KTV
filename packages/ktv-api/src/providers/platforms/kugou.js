'use strict';

const {
  cleanKeyword, unescapeHtml, httpsUrl, normalizeSong, okSongs, fail, authError,
  noPlayable, notSupported, errorReason, fetchJson, shareTitle,
} = require('./common');

const SEARCH_API = 'http://mobilecdn.kugou.com/api/v3/search/song';
const HOT_API = 'http://mobilecdn.kugou.com/api/v3/rank/song';
const AUDIO_API = 'https://trackercdnbj.kugou.com/i/v2/';
const AUDIO_FALLBACK = 'https://wwwapi.kugou.com/yy/index.php';
const MV_API = 'http://m.kugou.com/app/i/mv.php';
const REFERER = 'https://www.kugou.com';

function cookieHeaders(ctx = {}) {
  return ctx.cookie ? { Cookie: ctx.cookie } : {};
}

function parseSong(song = {}) {
  const title = unescapeHtml(song.songname || song.songName || song.name || '');
  const id = song.hash || song.Hash || song.filehash || '';
  if (!title || !id) return null;
  // 酷狗搜索/热榜接口把专辑封面放在 trans_param.union_cover，部分接口才给顶层 image/album_img
  let cover = song.image || song.album_img || song.pic
    || song.trans_param?.union_cover || song.trans_param?.cover || '';
  if (cover) cover = String(cover).replace('{size}', '300');
  const mvId = song.mvhash && song.mvhash !== '0' ? song.mvhash : null;
  return normalizeSong({
    platform: 'kugou',
    id,
    title,
    artist: unescapeHtml(song.singername || song.singer || '未知'),
    duration: song.duration || 0,
    hasMv: !!mvId,
    mvId,
    album: unescapeHtml(song.album_name || song.albumname || ''),
    cover: httpsUrl(cover),
  });
}

async function search(keyword, opts = {}, ctx = {}) {
  const kw = cleanKeyword(keyword);
  if (!kw) return fail('请输入搜索词', 'PLATFORM_UNAVAILABLE');
  const page = Math.max(1, Number(opts.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(opts.pageSize) || 20));
  try {
    const u = new URL(SEARCH_API);
    u.searchParams.set('keyword', kw);
    u.searchParams.set('page', String(page));
    u.searchParams.set('pagesize', String(pageSize));
    const json = await fetchJson(u, { headers: { Referer: REFERER, ...cookieHeaders(ctx) }, fetch: opts.fetch });
    const list = json?.data?.info || [];
    const songs = list.map(parseSong).filter(Boolean);
    return okSongs(opts.onlyMv ? songs.filter((s) => s.hasMv) : songs, list.length >= pageSize);
  } catch (e) {
    return fail('酷狗搜索失败: ' + e.message, errorReason(e.message));
  }
}

async function hot(opts = {}, ctx = {}) {
  const page = Math.max(1, Number(opts.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(opts.pageSize) || 20));
  try {
    const u = new URL(HOT_API);
    u.searchParams.set('rankid', '8888');
    u.searchParams.set('page', String(page));
    u.searchParams.set('pagesize', String(pageSize));
    const json = await fetchJson(u, { headers: { Referer: REFERER, ...cookieHeaders(ctx) }, fetch: opts.fetch });
    const list = json?.data?.info || [];
    const songs = list.map(parseSong).filter(Boolean);
    return okSongs(opts.onlyMv ? songs.filter((s) => s.hasMv) : songs, list.length >= pageSize);
  } catch (e) {
    return fail('酷狗热门榜失败: ' + e.message, errorReason(e.message));
  }
}

async function resolveAudio(id, opts = {}, ctx = {}) {
  if (!id) return noPlayable('缺少酷狗歌曲 hash');
  try {
    const u = new URL(AUDIO_API);
    u.searchParams.set('cmd', '25');
    u.searchParams.set('hash', String(id));
    u.searchParams.set('pid', '1');
    u.searchParams.set('behavior', 'play');
    const json = await fetchJson(u, { headers: { Referer: REFERER, ...cookieHeaders(ctx) }, fetch: opts.fetch });
    const url = json?.url?.[0];
    if (url) return { ok: true, url };
    const msg = json?.error || '酷狗没有返回播放地址';
    if (/empty key|login|登录|auth/i.test(msg) || !ctx.cookie) return authError('酷狗需要登录后才能播放');
  } catch (e) {
    if (/empty key|login|登录|auth/i.test(e.message) || !ctx.cookie) return authError('酷狗需要登录后才能播放');
  }
  try {
    const u = new URL(AUDIO_FALLBACK);
    u.searchParams.set('r', 'play/getdata');
    u.searchParams.set('hash', String(id));
    u.searchParams.set('mid', '68a3d1b0f68e4dffafb4e23f3a1b8b76');
    u.searchParams.set('platid', '4');
    u.searchParams.set('album_id', '');
    const json = await fetchJson(u, { headers: { Referer: REFERER, ...cookieHeaders(ctx) }, fetch: opts.fetch });
    const url = json?.data?.play_url;
    if (url) return { ok: true, url };
    return noPlayable(json?.data?.play_url || '酷狗没有返回可播放地址');
  } catch (e) {
    return fail('取酷狗地址失败: ' + e.message, errorReason(e.message));
  }
}

async function resolveMv(mvId, opts = {}, ctx = {}) {
  if (!mvId) return notSupported('该酷狗条目没有 MV');
  try {
    const u = new URL(MV_API);
    u.searchParams.set('cmd', '100');
    u.searchParams.set('hash', String(mvId));
    u.searchParams.set('ismp3', '1');
    const json = await fetchJson(u, { headers: { Referer: REFERER, ...cookieHeaders(ctx) }, fetch: opts.fetch });
    const data = json?.mvdata;
    // 酷狗返回的 mvdata 是按清晰度分层的对象：{ hd:{downurl,backupdownurl}, sd:{...}, sq:{}, rq:{} }
    // 以前直接 httpsUrl(object) 得到 "[object Object]" 导致解析地址失败、视频区空白
    let url = '';
    let quality = '720';
    if (typeof data === 'string') {
      url = data;
    } else if (data && typeof data === 'object') {
      const entries = [['hd', '720', 720], ['sd', '480', 480], ['sq', '1080', 1080], ['rq', '360', 360]];
      const want = Number(opts.quality) || 0;
      // 默认顺序 hd→sd→sq→rq；指定了 MV 清晰度时选最接近的一档
      const order = want
        ? entries.slice().sort((a, b) => Math.abs(a[2] - want) - Math.abs(b[2] - want))
        : entries;
      for (const [key, q] of order) {
        const v = data[key];
        if (!v) continue;
        const cand = typeof v === 'string' ? v : (v.downurl || (Array.isArray(v.backupdownurl) ? v.backupdownurl[0] : ''));
        if (cand) { url = cand; quality = q; break; }
      }
      if (!url) url = data.downurl || (Array.isArray(data.backupdownurl) ? data.backupdownurl[0] : '');
    }
    if (!url) return ctx.cookie ? noPlayable('酷狗没有返回可播放 MV') : authError('酷狗 MV 需要登录后才能播放');
    // 酷狗 MV 的 fsmvpc.kugou.com 链接是 http 的，不能强行升 https（https 连不上）
    url = String(url).startsWith('//') ? 'http:' + String(url) : String(url);
    return { ok: true, url, quality };
  } catch (e) {
    return fail('取酷狗 MV 地址失败: ' + e.message, errorReason(e.message));
  }
}

/** 酷狗分享链接/口令 → 一条可点播结果 */
async function parseLink(link, opts = {}, ctx = {}) {
  const text = String(link || '');
  let kw = shareTitle(text);
  const hash = /hash=([a-fA-F0-9]{32})/.exec(text)?.[1];
  if (hash && !kw) {
    try {
      const u = `https://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=&duration=&hash=${hash}`;
      const j = await fetchJson(u, { headers: { Referer: REFERER, ...cookieHeaders(ctx) }, fetch: opts.fetch });
      const c = j?.candidates?.[0];
      if (c?.song) kw = `${c.song} ${c.singer || ''}`.trim();
    } catch { /* 文案兜底 */ }
  }
  if (!kw) return fail('无法从链接里识别酷狗歌曲');
  const r = await search(kw, { page: 1, pageSize: 5, ...(opts || {}) }, ctx);
  return r.ok && r.songs?.length ? { ok: true, song: r.songs[0] } : fail('没有找到链接对应的酷狗歌曲');
}

module.exports = { id: 'kugou', label: '酷狗', needsAuth: true, auth: true, mv: true, search, hot, parseLink, resolveAudio, resolveMv, parseSong };
