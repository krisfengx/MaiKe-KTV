'use strict';
/** 音频/视频缓存开关策略测试 */
const assert = require('assert');
const { isKindCacheEnabled, cacheKindForSong, isForeignSourceCache } = require('../src/cache-policy');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log(`  [PASS] ${name}`); pass++; }
  catch (e) { console.log(`  [FAIL] ${name} - ${e.message}`); fail++; }
}

console.log('\n缓存开关策略测试');
t('默认两者都缓存', () => {
  assert.strictEqual(isKindCacheEnabled('audio', {}), true);
  assert.strictEqual(isKindCacheEnabled('mv', {}), true);
});
t('关闭音频缓存只影响音频，不影响视频', () => {
  const s = { cacheAudio: false, cacheVideo: true };
  assert.strictEqual(isKindCacheEnabled('audio', s), false);
  assert.strictEqual(isKindCacheEnabled('mv', s), true);
});
t('关闭视频缓存只影响 MV，不影响音频', () => {
  const s = { cacheAudio: true, cacheVideo: false };
  assert.strictEqual(isKindCacheEnabled('audio', s), true);
  assert.strictEqual(isKindCacheEnabled('mv', s), false);
});
t('两者都关则都走在线播放', () => {
  const s = { cacheAudio: false, cacheVideo: false };
  assert.strictEqual(isKindCacheEnabled('audio', s), false);
  assert.strictEqual(isKindCacheEnabled('mv', s), false);
});
t('按 playMode / mvId 判断曲目类型', () => {
  assert.strictEqual(cacheKindForSong({ playMode: 'audio', mvId: 'x' }), 'audio');
  assert.strictEqual(cacheKindForSong({ playMode: 'mv', mvId: 'x' }), 'mv');
  assert.strictEqual(cacheKindForSong({ mvId: 'x' }), 'mv');
  assert.strictEqual(cacheKindForSong({ name: '普通音频' }), 'audio');
  assert.strictEqual(cacheKindForSong(null), 'audio');
});
t('回退缓存不能冒充所选平台的原生音源', () => {
  assert.strictEqual(isForeignSourceCache({ platform: 'qq' }, { sourcePlatform: 'netease' }), true);
  assert.strictEqual(isForeignSourceCache({ platform: 'kugou' }, { sourcePlatform: 'netease' }), true);
  assert.strictEqual(isForeignSourceCache({ platform: 'kuwo' }, { sourcePlatform: 'kuwo' }), false);
  assert.strictEqual(isForeignSourceCache({ platform: 'qq' }, { sourcePlatform: 'qq' }), false);
  // 网易云→酷我是允许的兜底，不能删
  assert.strictEqual(isForeignSourceCache({ platform: 'netease' }, { sourcePlatform: 'kuwo' }), false);
  // QQ→酷我→B站：有完整 source/audioPlatform 的合法兜底缓存，必须命中而不是删掉重走在线流
  assert.strictEqual(isForeignSourceCache(
    { platform: 'qq' },
    { platform: 'qq', sourcePlatform: 'kuwo', audioPlatform: 'bilibili', source: 'qq-kuwo-bilibili' },
  ), false);
});

console.log(`\n缓存开关策略测试：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
