'use strict';
const assert = require('assert');
const p = require('../src/providers/online-search.js');
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log('  [PASS] ' + name); pass++; }
  catch (e) { console.log('  [FAIL] ' + name + ' - ' + e.message); fail++; }
}
(async () => {
  console.log('');
  console.log('在线搜索：封面与 MV 专用搜索（联网）');
  await t('B站清晰度设置映射到 qn，默认 1080P', async () => {
    const bili = require('../src/providers/platforms/bilibili');
    assert.strictEqual(bili.qnForQuality('1080'), 116);
    assert.strictEqual(bili.qnForQuality('1080h'), 127);
    assert.strictEqual(bili.qnForQuality('2160'), 120);
    assert.strictEqual(bili.qnForQuality('auto'), 120);
    const streams = [
      { id: 30216, bandwidth: 46413, baseUrl: 'a' },
      { id: 30280, bandwidth: 185707, baseUrl: 'b' },
      { id: 30251, bandwidth: 900000, baseUrl: 'hires' },
      { id: 30250, bandwidth: 500000, baseUrl: 'dolby' },
    ];
    assert.strictEqual(bili.pickBiliAudio(streams, true).baseUrl, 'hires');
    assert.strictEqual(bili.pickBiliAudio(streams, false).baseUrl, 'b');
    assert.strictEqual(bili.pickBiliAudio(streams.filter((x) => x.id !== 30251), true).baseUrl, 'dolby');
    const dashAudio = bili.collectBiliAudio({
      audio: [{ id: 30280, bandwidth: 185707, baseUrl: 'std' }],
      flac: { display: true, audio: { id: 30251, baseUrl: 'flac' } },
      dolby: { type: 0, audio: null },
    });
    assert.strictEqual(bili.pickBiliAudio(dashAudio, true).baseUrl, 'flac');
    assert.strictEqual(bili.pickBiliAudio(dashAudio, false).baseUrl, 'std');
    const videos = [
      { id: 64, height: 720, codecs: 'avc1', baseUrl: '720' },
      { id: 116, height: 1080, codecs: 'hev1', baseUrl: '1080h' },
      { id: 116, height: 1080, codecs: 'avc1', baseUrl: '1080a' },
      { id: 120, height: 2160, codecs: 'hev1', baseUrl: '4k' },
    ];
    assert.strictEqual(bili.pickBiliVideo(videos, 116).baseUrl, '1080a');
    assert.strictEqual(bili.pickBiliVideo(videos, 120).baseUrl, '4k');
    assert.strictEqual(bili.pickBiliVideo(videos, 64).baseUrl, '720');
    assert.strictEqual(bili.qnForQuality('720'), 64);
    assert.strictEqual(bili.qnForQuality(undefined), 116);
  });
  await t('B站候选优先高品质版本', async () => {
    const hi = p.biliCandidateScore('王力宏《爱错》Hi-res 无损', 241, 238);
    const normal = p.biliCandidateScore('爱错 王力宏', 238, 238);
    const live = p.biliCandidateScore('爱错 王力宏 现场演唱会', 239, 238);
    assert.ok(hi > normal && normal > live);
    assert.ok(p.biliCandidateScore('无损版', 243, 238) > p.biliCandidateScore('普通版', 238, 238));
    // NFKC：数学粗体 𝐇𝐢-𝐑𝐞𝐬 也要算 Hi-res
    assert.ok(p.biliCandidateScore('【𝐇𝐢-𝐑𝐞𝐬无损音质】', 239, 238) > p.biliCandidateScore('普通版', 238, 238));
    // 扩充的高品质关键词：杜比 / Master / HIFI / Studio / 发烧级 都按 +100 处理
    for (const kw of ['杜比全景声', 'Dolby Atmos', '母带 Master', 'HIFI 高保真', '录音棚 Studio Quality', '发烧级']) {
      assert.ok(p.biliCandidateScore(kw, 238, 238) > p.biliCandidateScore('普通版', 238, 238), kw);
    }
  });
  await t('不自动推算歌词偏移，完全交给用户手动调', async () => {
    assert.strictEqual(p.suggestedLyricOffsetMs(3, '百万豪装录音棚大声听 Hi-res'), 0);
    assert.strictEqual(p.suggestedLyricOffsetMs(3, '王力宏温州演唱会'), 0);
    assert.strictEqual(p.suggestedLyricOffsetMs(-2, '王力宏《爱错》Hi-res'), 0);
  });
  await t('B站兜底会跳过伴奏/纯音乐版本', async () => {
    assert.strictEqual(p.hasVocals('爱错-王力宏 高质量和声伴奏'), false);
    assert.strictEqual(p.hasVocals('王力宏《爱错》百万豪装录音棚大声听【Hi-res】'), true);
  });
  await t('兜底音源时长不一致会被拒绝', async () => {
    assert.strictEqual(p.durationClose(246, 246.9), true);
    assert.strictEqual(p.durationClose(231, 246.9), false);
    assert.strictEqual(p.durationClose(0, 246.9), true);
  });
  await t('高码率偏好让网易云请求 exhigh', async () => {
    const orig = global.fetch;
    let requested = '';
    global.fetch = async (u) => {
      requested = String(u);
      return { ok: true, json: async () => ({ code: 200, data: [{ url: 'https://example.com/a.mp3', br: 320000 }] }) };
    };
    try {
      const r = await p.resolveNeteaseAudioUrl('123', {}, { cookie: 'MUSIC_U=fake', preferHighBitrate: true });
      assert.strictEqual(r.ok, true);
      assert.ok(requested.includes('level=exhigh'), requested);
    } finally { global.fetch = orig; }
  });
  await t('高码率拿不到时自动回退标准音质', async () => {
    const orig = global.fetch;
    const urls = [];
    let call = 0;
    global.fetch = async (u) => {
      urls.push(String(u));
      call += 1;
      return {
        ok: true,
        json: async () => call === 1
          ? { code: 200, data: [{ code: 404 }] }
          : { code: 200, data: [{ url: 'https://example.com/a.mp3', br: 128000 }] },
      };
    };
    try {
      const r = await p.resolveNeteaseAudioUrl('123', {}, { cookie: 'MUSIC_U=fake', preferHighBitrate: true });
      assert.strictEqual(r.ok, true);
      assert.ok(urls[0].includes('level=exhigh'), urls[0]);
      assert.ok(urls[1].includes('level=standard'), urls[1]);
      assert.strictEqual(r.quality, 128);
    } finally { global.fetch = orig; }
  });
  let songRes = null, mvRes = null;
  // 先探一次：没网就整体跳过，别让 npm test 在离线环境下变红
  songRes = await p.searchNetease('海阔天空', { pageSize: 5 });
  if (!songRes.ok && /fetch failed|timeout|ENOTFOUND|EAI_AGAIN|network/i.test(songRes.error || '')) {
    console.log('  [SKIP] 连不上网易云，跳过联网测试（' + songRes.error + '）');
    process.exit(0);
  }
  await t('搜歌返回结果', async () => {
    assert.strictEqual(songRes.ok, true, songRes.error);
    assert.ok(songRes.songs.length > 0);
  });
  await t('搜歌结果带封面且是 https', async () => {
    const withCover = songRes.songs.filter((s) => s.cover);
    assert.ok(withCover.length > 0, '一条封面都没有');
    assert.ok(withCover.every((s) => s.cover.startsWith('https://')), '封面 URL 应为 https');
  });
  await t('搜歌结果字段完整', async () => {
    const s = songRes.songs[0];
    for (const k of ['platform', 'id', 'title', 'artist', 'duration', 'hasMv']) {
      assert.ok(s[k] !== undefined, '缺字段 ' + k);
    }
  });
  await t('MV 专用搜索返回结果', async () => {
    mvRes = await p.searchNeteaseMv('海阔天空', { pageSize: 5 });
    assert.strictEqual(mvRes.ok, true, mvRes.error);
    assert.ok(mvRes.songs.length > 0);
  });
  await t('MV 结果都标了 hasMv 且带 mvId', async () => {
    assert.ok(mvRes.songs.every((s) => s.hasMv === true && s.mvId), '有 MV 没标 hasMv/mvId');
  });
  await t('MV 结果带封面', async () => {
    assert.ok(mvRes.songs.filter((s) => s.cover).length > 0, 'MV 一条封面都没有');
  });
  await t('MV 的 id 能直接取到播放地址', async () => {
    const r = await p.resolveMvUrl(mvRes.songs[0].mvId);
    assert.strictEqual(r.ok, true, r.error);
    assert.ok(/^https?:\/\//.test(r.url), '地址不对: ' + r.url);
  });
  await t('空关键词给出可读错误', async () => {
    const a = await p.searchNetease('   ');
    const b = await p.searchNeteaseMv('');
    assert.ok(!a.ok && /搜索词/.test(a.error), a.error);
    assert.ok(!b.ok && /搜索词/.test(b.error), b.error);
  });
  console.log('');
  console.log('在线搜索测试：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
