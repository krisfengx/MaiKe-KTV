'use strict';

/**
 * 在线媒体缓存开关策略
 * - 音频（搜歌）由 settings.cacheAudio 控制
 * - 视频（MV）由 settings.cacheVideo 控制
 * 关闭时：不下载、不预缓存、也不命中旧本地缓存，直接在线播放。
 */
function isKindCacheEnabled(kind, settings = {}) {
  return kind === 'mv' ? settings.cacheVideo !== false : settings.cacheAudio !== false;
}

/** 根据曲目/队列条目判断它属于音频还是 MV（playMode 明确为 audio 时优先） */
function cacheKindForSong(song) {
  if (!song) return 'audio';
  if (song.playMode === 'audio') return 'audio';
  return song.mvId || song.playMode === 'mv' ? 'mv' : 'audio';
}

/** 本地缓存是不是别的平台回退留下的（不能冒充用户所选平台的原生音源） */
function isForeignSourceCache(song, meta) {
  if (!song || !song.platform || song.platform === 'netease') return false;
  const src = String(meta?.sourcePlatform || meta?.platform || '');
  if (!src || src === String(song.platform)) return false;
  // 有明确 source/audioPlatform 的跨平台兜底缓存是应用自己生成的合法缓存，
  // 不是“拿别家缓存冒充用户所选平台的原生音源”。例如 QQ 版权曲 → 酷我 → B站，
  // meta.sourcePlatform=kuwo、audioPlatform=bilibili、source=qq-kuwo-bilibili；
  // 这种缓存必须能命中，否则每次都重新走在线流，B站 Hi-Res 流一抖动就断音。
  if (meta?.audioPlatform && meta?.source) return false;
  return true;
}

module.exports = { isKindCacheEnabled, cacheKindForSong, isForeignSourceCache };
