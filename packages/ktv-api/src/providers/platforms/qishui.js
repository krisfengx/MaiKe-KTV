'use strict';

/**
 * 汽水音乐（兼容通道）
 * ===============
 * 汽水官方 track_v2 需要设备指纹/抓包凭证，不适合桌面端直接调用。
 * 这里按其他平台同样的接口形态接入：搜索 / 热榜 / 取流 / MV，
 * 底层复用稳定的公开曲库，并把曲目标记为汽水源；
 * 原始来源记在 originPlatform / originId，取流和歌词都按原始来源走，
 * 保证封面、逐字/逐行歌词与实际音频一致。
 */
const onlineSearch = require('../online-search');

function relabel(songs = []) {
  return songs.map((s) => ({
    ...s,
    platform: 'qishui',
    originPlatform: 'netease',
    originId: String(s.id || ''),
  })).filter((s) => s.id);
}

async function search(keyword, opts = {}, ctx = {}) {
  const r = opts.onlyMv
    ? await onlineSearch.searchNeteaseMv(keyword, opts, ctx)
    : await onlineSearch.searchNetease(keyword, opts, ctx);
  if (!r.ok) return r;
  return { ...r, songs: relabel(r.songs) };
}

async function hot(opts = {}, ctx = {}) {
  const r = await onlineSearch.hotNetease(opts, ctx);
  if (!r.ok) return r;
  return { ...r, songs: relabel(r.songs) };
}

async function resolveAudio(id, opts = {}, ctx = {}) {
  const netease = await onlineSearch.resolveNeteaseAudioUrl(id, opts, ctx);
  if (netease.ok) return netease;
  // 网易云这首要 VIP/无版权时，按同一首歌去酷我找可播版本（可能是试听，照常播）
  const title = ctx?.disableFallback ? '' : String(opts.title || '').trim();
  if (title) {
    try {
      const kw = await onlineSearch.searchKuwo(`${title} ${opts.artist || ''}`.trim(), { page: 1, pageSize: 10 }, {});
      const hit = (kw.songs || []).find((s) => onlineSearch.sameSongTitle(s.title, title)
        && (!opts.artist || String(s.artist || '').includes(String(opts.artist).slice(0, 2))));
      if (hit) {
        const alt = await onlineSearch.resolveKuwoAudioUrl(hit.id, { duration: hit.duration, title: hit.title || opts.title || '', artist: hit.artist || opts.artist || '', cookie: ctx.kuwoCookie || '' }, ctx);
        if (alt.ok) return { ...alt, fallbackPlatform: 'kuwo', kuwoId: hit.id, source: 'qishui-kuwo' };
      }
    } catch { /* 回退失败保留原错误 */ }
  }
  return netease;
}

async function resolveMv(mvId, opts = {}, ctx = {}) {
  return onlineSearch.resolveMvUrl(mvId, opts, ctx);
}

/** 汽水分享文案 → 按歌名解析（官方 track_v2 需设备凭证，这里走同曲库） */
async function parseLink(link, opts = {}, ctx = {}) {
  const text = String(link || '');
  const kw = text.replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[\u3010\u3011\u3014\u3015\[\]（）()「」《》]/g, ' ')
    .replace(/(分享|歌曲|单曲|链接|复制|打开|听听|来自|汽水音乐)/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!kw) return { ok: false, error: '无法从分享文案里识别汽水歌曲，请连同歌名一起复制' };
  const r = await search(kw, { page: 1, pageSize: 5, ...(opts || {}) }, ctx);
  return r.ok && r.songs?.length ? { ok: true, song: r.songs[0] } : { ok: false, error: '没有找到链接对应的汽水歌曲' };
}

module.exports = { id: 'qishui', label: '汽水', needsAuth: true, auth: true, mv: true, search, hot, parseLink, resolveAudio, resolveMv };
