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
  return !!src && src !== String(song.platform);
}

module.exports = { isKindCacheEnabled, cacheKindForSong, isForeignSourceCache };
