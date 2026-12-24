'use strict';

const {
  cleanKeyword, normalizeSong, okSongs, fail, authError, noPlayable, notSupported,
  errorReason, fetchJson, postJson, shareTitle,
} = require('./common');

const API_HOST = 'https://u.y.qq.com/cgi-bin/musicu.fcg';
const REFERER = 'https://y.qq.com';
const COVER = 'https://y.gtimg.cn/music/photo_new/T002R300x300M000%s.jpg';
const onlineSearch = require('../online-search');

function cookieHeaders(ctx = {}) {
  return ctx.cookie ? { Cookie: ctx.cookie } : {};
}

function parseSong(song = {}) {
  const title = song.title || song.name || song.songname || '';
  const id = song.mid || song.songmid || song.songMid || '';
  if (!title || !id) return null;
  const singers = Array.isArray(song.singer) ? song.singer : [];
  const album = song.album || {};
  const mv = song.mv || {};
  const mvId = mv.vid || mv.id || null;
  return normalizeSong({
    platform: 'qq',
    id,
    title,
    artist: singers.map((x) => x.name || x.title).filter(Boolean).join('/') || song.singername || '未知',
    duration: song.interval || song.duration || 0,
    hasMv: !!mvId,
    mvId,
    album: album.name || album.title || '',
    cover: album.mid ? COVER.replace('%s', album.mid) : '',
  });
}

async function enrichSmartboxSong(item, opts = {}, ctx = {}) {
  const mid = item?.mid || item?.id || '';
  if (!mid) return null;
  try {
    const u = `https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=${encodeURIComponent(mid)}&format=json`;
    const detail = await fetchJson(u, { headers: { Referer: 'https://y.qq.com/', ...cookieHeaders(ctx) }, fetch: opts.fetch });
    const d = detail?.data?.[0];
    if (d) return parseSong(d);
  } catch { /* 详情失败时退回 smartbox 的基础字段 */ }
  return parseSong({ mid, title: item.name || item.title, singer: [{ name: item.singer || '' }] });
}

/** 新版/旧版搜索都被风控时，用 smartbox + 单曲详情兜底，至少保证搜得到 */
async function searchViaSmartbox(kw, page, pageSize, opts = {}, ctx = {}) {
  if (page > 1) return { ok: true, songs: [], hasMore: false };
  const u = new URL('https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg');
  u.searchParams.set('key', kw);
  u.searchParams.set('format', 'json');
  u.searchParams.set('g_tk', '5381');
  u.searchParams.set('loginUin', '0');
  u.searchParams.set('hostUin', '0');
  u.searchParams.set('inCharset', 'utf8');
  u.searchParams.set('outCharset', 'utf-8');
  u.searchParams.set('notice', '0');
  u.searchParams.set('platform', 'yqq.json');
  u.searchParams.set('needNewCode', '0');
  const json = await fetchJson(u, { headers: { Referer: 'https://y.qq.com/', ...cookieHeaders(ctx) }, fetch: opts.fetch });
  const data = json?.data || {};
  const mvItems = data.mv?.itemlist || [];
  const items = (data.song?.itemlist || []).slice(0, Math.min(pageSize, 10));
  const enriched = await Promise.all(items.map((it) => enrichSmartboxSong(it, opts, ctx)));
  let songs = enriched.filter(Boolean);
  if (opts.onlyMv) {
    // 先用 smartbox 的「单曲」列表补全详情：song.mid 才能查到专辑封面、时长和 mv.vid；
    // smartbox 的 MV 条目里的 mid 是 MV 自己的 mid，不是歌曲 mid，不能直接查歌曲详情。
    const fromSongs = songs.filter((s) => s.hasMv);
    if (fromSongs.length) return okSongs(fromSongs, false);
    // 单曲列表里没有带 MV 的条目时，再用 smartbox 的 MV 列表兜底（至少能播，封面缺）
    const mvSongs = mvItems.map((it) => normalizeSong({
      platform: 'qq', id: it.mid || it.id || it.vid, title: it.name || it.title || '',
      artist: it.singer || '未知', duration: 0, hasMv: !!it.vid, mvId: it.vid || null,
    })).filter((s) => s.id && s.mvId);
    return okSongs(mvSongs.slice(0, pageSize), false);
  }
  return okSongs(songs.slice(0, pageSize), false);
}

async function search(keyword, opts = {}, ctx = {}) {
  const kw = cleanKeyword(keyword);
  if (!kw) return fail('请输入搜索词', 'PLATFORM_UNAVAILABLE');
  const page = Math.max(1, Number(opts.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(opts.pageSize) || 20));
  try {
    const body = {
      'music.search.SearchCgiService': {
        method: 'DoSearchForQQMusicDesktop',
        module: 'music.search.SearchCgiService',
        param: { query: kw, page_num: page, num_per_page: pageSize },
      },
    };
    const json = await postJson(API_HOST, body, { headers: { Referer: REFERER, ...cookieHeaders(ctx) }, fetch: opts.fetch });
    let list = json?.['music.search.SearchCgiService']?.data?.body?.song?.list || [];
    // 新版 musicu 搜索偶尔被风控过滤（code 2001 / is_filter -12 / 空列表），
    // 这时退回旧版 client_search_cp，字段结构兼容 parseSong。
    if (!list.length) {
      const u = new URL('https://c.y.qq.com/soso/fcgi-bin/client_search_cp');
      u.searchParams.set('w', kw);
      u.searchParams.set('p', String(page));
      u.searchParams.set('n', String(pageSize));
      u.searchParams.set('format', 'json');
      u.searchParams.set('cr', '1');
      u.searchParams.set('new_json', '1');
      try {
        const legacy = await fetchJson(u, { headers: { Referer: 'https://y.qq.com/', ...cookieHeaders(ctx) }, fetch: opts.fetch });
        list = legacy?.data?.song?.list || [];
      } catch { /* 旧接口也失败就保持空列表 */ }
    }
    // 新旧接口都被风控（2026 起旧接口经常 500、新版 is_filter=-12）时走 smartbox 兜底
    if (!list.length) {
      const fallback = await searchViaSmartbox(kw, page, pageSize, opts, ctx);
      if (fallback.songs.length || !opts.onlyMv) return fallback;
    }
    const songs = list.map(parseSong).filter(Boolean);
    if (opts.onlyMv) return okSongs(songs.filter((s) => s.hasMv), list.length >= pageSize);
    return okSongs(songs, list.length >= pageSize);
  } catch (e) {
    return fail('QQ音乐搜索失败: ' + e.message, errorReason(e.message));
  }
}

async function hot(opts = {}, ctx = {}) {
  const page = Math.max(1, Number(opts.page) || 1);
  const pageSize = Math.min(50, Math.max(1, Number(opts.pageSize) || 20));
  try {
    const body = { detail: { module: 'musicToplist.ToplistInfoServer', method: 'GetDetail', param: { topId: 26, offset: (page - 1) * pageSize, num: pageSize } } };
    const json = await postJson(API_HOST, body, { headers: { Referer: REFERER, ...cookieHeaders(ctx) }, fetch: opts.fetch });
    const list = json?.detail?.data?.songInfoList || [];
    const songs = list.map(parseSong).filter(Boolean);
    return okSongs(opts.onlyMv ? songs.filter((s) => s.hasMv) : songs, list.length >= pageSize);
  } catch (e) {
    return fail('QQ音乐热门榜失败: ' + e.message, errorReason(e.message));
  }
}

/** 取流音质候选：按优先级依次尝试，QQ 对不同账号/歌曲开放的格式不一样 */
const AUDIO_FORMATS = [
  { prefix: 'M800', ext: '.mp3', label: '320k MP3' },
  { prefix: 'M500', ext: '.mp3', label: '128k MP3' },
  { prefix: 'C400', ext: '.m4a', label: 'M4A' },
  { prefix: 'O600', ext: '.m4a', label: 'M4A' },
];

async function resolveAudio(id, opts = {}, ctx = {}) {
  if (!id) return noPlayable('缺少 QQ音乐歌曲 id');
  const mid = String(id);
  const uinMatch = String(ctx.cookie || '').match(/(?:^|;\s*)uin=([^;]+)/);
  const uin = uinMatch ? decodeURIComponent(uinMatch[1]) : '0';
  try {
    // 开了「优先高码率」就只要 320k MP3，不用 128k/M4A 顶替
    const formats = ctx?.preferHighBitrate ? AUDIO_FORMATS.slice(0, 1) : AUDIO_FORMATS;
    const filenames = formats.map((f) => f.prefix + mid + f.ext);
    // CgiGetVkey 的 songmid/songtype/filename 必须按位置一一对应，
    // 一次请求多个格式，再按优先级挑第一个拿到 purl 的。
    const body = {
      req_0: {
        module: 'vkey.GetVkeyServer',
        method: 'CgiGetVkey',
        param: {
          guid: String(Date.now()).slice(-10),
          songmid: filenames.map(() => mid),
          songtype: filenames.map(() => 0),
          filename: filenames,
          uin,
          loginflag: 1,
          platform: '20',
        },
      },
    };
    const json = await postJson(API_HOST, body, { headers: { Referer: REFERER, ...cookieHeaders(ctx) }, fetch: opts.fetch });
    const data = json?.req_0?.data || {};
    const infos = Array.isArray(data.midurlinfo) ? data.midurlinfo : [];
    let picked = null;
    let pickedFmt = null;
    for (let i = 0; i < formats.length; i++) {
      const info = infos.find((x) => x && x.filename === filenames[i]) || infos[i];
      if (info && info.purl && (info.result === 0 || info.result == null)) {
        picked = info; pickedFmt = formats[i]; break;
      }
    }
    if (!picked) {
      // VIP/版权曲：QQ 不给 vkey 时不直接判死，按同曲名+歌手找可播版本（可能是试听，照常播）。
      // 歌词仍明确走 QQ 官方 mid，封面用 QQ 搜索结果，保证与用户看到的曲目一致。
      // 用户禁用跨平台兜底时跳过，直接如实报 VIP/版权错误。
      const title = ctx?.disableFallback ? '' : String(opts.title || '').trim();
      if (title) {
        try {
          const kw = await onlineSearch.searchKuwo(`${title} ${opts.artist || ''}`.trim(),
            { page: 1, pageSize: 10 }, {});
          // 必须排除伴奏/纯音乐/翻唱/片段，不能把「只有伴奏没有人声」的版本顶上去
          const hits = (kw.songs || []).filter((s) => onlineSearch.sameSongTitle(s.title, title)
            && (!opts.artist || String(s.artist || '').includes(String(opts.artist).slice(0, 2)))
            && onlineSearch.hasVocals(s.title));
          for (const hit of hits) {
            const alt = await onlineSearch.resolveKuwoAudioUrl(hit.id,
              { duration: hit.duration, title: hit.title || opts.title || '', artist: hit.artist || opts.artist || '', cookie: ctx.kuwoCookie || '' }, ctx);
            if (!alt.ok) continue;
            if (ctx?.preferHighBitrate && !onlineSearch.isHighBitrateAudio(alt)) continue;
            return {
              ...alt, source: 'qq-kuwo', fallbackPlatform: 'kuwo', kuwoId: hit.id,
              lyricPlatform: 'qq', lyricId: mid,
              warning: 'QQ音乐这首需要 VIP，已自动用同曲目的可播版本播放（可能是试听）；歌词与封面仍按 QQ 官方曲目加载。',
            };
          }
        } catch { /* 回退失败保留原错误 */ }
      }
      if (!ctx.cookie) return authError('QQ音乐需要登录后才能播放');
      // 不要把 QQ 返回的 CDN 调试串（如 117.32.216.110;fnameHitCache_200）直接抛给用户
      const codes = infos.map((x) => x && x.result).filter((x) => typeof x === 'number');
      const restricted = codes.some((c) => c === 104003 || c === 104004 || c === 101404 || c === 102001);
      return noPlayable(restricted
        ? 'QQ音乐：该歌曲需要 VIP 会员或受版权限制，当前账号无法播放（可换网易云/酷狗/咪咕）'
        : 'QQ音乐没有返回播放地址（可能受版权限制）');
    }
    const host = (data.sip || []).find((h) => /^https?:\/\//i.test(h)) || 'http://ws.stream.qqmusic.qq.com/';
    return { ok: true, url: host + picked.purl, quality: pickedFmt.label, format: pickedFmt.ext.slice(1) };
  } catch (e) {
    return fail('取 QQ音乐地址失败: ' + e.message, errorReason(e.message));
  }
}

async function resolveMv(mvId, opts = {}, ctx = {}) {
  if (!mvId) return notSupported('该 QQ音乐条目没有 MV');
  try {
    const body = { getMvUrl: { module: 'music.stream.MvUrlProxy', method: 'GetMvUrls', param: { vids: [String(mvId)], request_type: 10003 } } };
    const json = await postJson(API_HOST, body, { headers: { Referer: REFERER, ...cookieHeaders(ctx) }, fetch: opts.fetch });
    const data = json?.getMvUrl?.data?.[mvId] || {};
    let url = data.mp4_url || '';
    if (!url && Array.isArray(data.mp4)) {
      for (let i = data.mp4.length - 1; i >= 0 && !url; i--) url = data.mp4[i]?.freeflow_url?.[0] || '';
    }
    if (!url) return ctx.cookie ? noPlayable('QQ音乐没有返回可播放 MV') : authError('QQ音乐 MV 需要登录后才能播放');
    return { ok: true, url: url.startsWith('http') ? url : 'https://' + url, quality: '720' };
  } catch (e) {
    return fail('取 QQ音乐 MV 地址失败: ' + e.message, errorReason(e.message));
  }
}

/** QQ 分享链接/口令 → 一条可点播结果 */
async function parseLink(link, opts = {}, ctx = {}) {
  const text = String(link || '');
  const mid = /songDetail\/([A-Za-z0-9]+)/.exec(text)?.[1]
    || /[?&]songmid=([A-Za-z0-9]+)/.exec(text)?.[1]
    || /\/([0-9A-Za-z]{14})(?:\?|$)/.exec(text)?.[1] || '';
  if (mid) {
    try {
      const data = { comm: { ct: 24, cv: 0 }, songInfo: {
        module: 'music.pf_song_detail_svr', method: 'get_song_detail_yqq',
        param: { song_type: 0, song_mid: mid, song_id: 0 },
      } };
      const json = await postJson(API_HOST, data, { headers: { Referer: REFERER, ...cookieHeaders(ctx) }, fetch: opts.fetch });
      const t = json?.songInfo?.data?.track_info;
      if (t?.title) {
        return { ok: true, song: {
          platform: 'qq', id: mid, title: t.title,
          artist: (t.singer || []).map((x) => x.name).filter(Boolean).join('/') || '未知',
          duration: Number(t.interval) || 0,
          cover: t.album?.mid ? (`https://y.gtimg.cn/music/photo_new/T002R300x300M000${t.album.mid}.jpg`) : '',
          hasMv: !!t.mv?.vid, mvId: t.mv?.vid ? String(t.mv.vid) : null,
        } };
      }
    } catch { /* 分享文案兜底 */ }
  }
  const kw = shareTitle(text);
  if (!kw) return fail('无法从链接里识别 QQ音乐歌曲');
  const r = await search(kw, { page: 1, pageSize: 5, ...(opts || {}) }, ctx);
  return r.ok && r.songs?.length ? { ok: true, song: r.songs[0] } : fail('没有找到链接对应的 QQ音乐歌曲');
}

module.exports = { id: 'qq', label: 'QQ音乐', needsAuth: true, auth: true, mv: true, search, hot, parseLink, resolveAudio, resolveMv, parseSong };
