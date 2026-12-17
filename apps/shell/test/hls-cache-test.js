'use strict';
/**
 * HLS 缓存测试（纯本地 HTTP 服务，不联网）
 * - master playlist 选最高码率
 * - TS 分片拼接
 * - AES-128 加密分片（默认按序号生成 IV）
 * - fMP4 判定
 * - 失败时清理 .part
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const hls = require('../src/hls-cache');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log(`  [PASS] ${name}`); pass++; }
  catch (e) { console.log(`  [FAIL] ${name} - ${e.message}`); fail++; }
}
async function ta(name, fn) {
  try { await fn(); console.log(`  [PASS] ${name}`); pass++; }
  catch (e) { console.log(`  [FAIL] ${name} - ${e.message}`); fail++; }
}

function seqIv(seq) {
  const iv = Buffer.alloc(16);
  iv.writeBigUInt64BE(BigInt(seq), 8);
  return iv;
}
function encrypt(plain, key, iv) {
  const c = crypto.createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([c.update(plain), c.final()]);
}

(async () => {
  console.log('\nHLS 缓存测试');
  const key = Buffer.from('0123456789abcdef');
  const plainSegs = [Buffer.from('SEG0-hello-'), Buffer.from('SEG1-world-'), Buffer.from('SEG2-end')];
  const encSegs = plainSegs.map((p, i) => encrypt(p, key, seqIv(10 + i)));
  const mediaPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:10',
    '#EXT-X-MEDIA-SEQUENCE:10',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXTINF:10,',
    'seg0.ts',
    '#EXTINF:10,',
    'seg1.ts',
    '#EXTINF:10,',
    'seg2.ts',
    '#EXT-X-ENDLIST',
    '',
  ].join('\n');
  const masterPlaylist = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=100000',
    'low/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=900000',
    'high/index.m3u8',
    '',
  ].join('\n');
  const lowPlaylist = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:10',
    '#EXTINF:10,',
    'low.ts',
    '#EXT-X-ENDLIST',
    '',
  ].join('\n');

  const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/octet-stream' }); res.end(body); };
    if (u === '/master.m3u8') return send(200, masterPlaylist);
    if (u === '/low/index.m3u8') return send(200, lowPlaylist);
    if (u === '/low/low.ts') return send(200, Buffer.from('LOW'));
    if (u === '/high/index.m3u8') return send(200, mediaPlaylist);
    if (u === '/high/key.bin') return send(200, key);
    const m = /^\/high\/seg(\d)\.ts$/.exec(u);
    if (m) return send(200, encSegs[Number(m[1])]);
    return send(404, 'not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ktv-hls-'));

  try {
    await ta('master playlist 选最高码率的子清单', async () => {
      const r = await hls.fetchHlsPlaylist(`${base}/master.m3u8`, {});
      assert.strictEqual(r.url, `${base}/high/index.m3u8`);
      assert.ok(r.text.includes('seg0.ts'));
    });

    t('解析媒体清单：分片、序号、加密 key', () => {
      const p = hls.parseHlsMediaPlaylist(mediaPlaylist, `${base}/high/index.m3u8`);
      assert.strictEqual(p.segments.length, 3);
      assert.strictEqual(p.segments[0].seq, 10);
      assert.strictEqual(p.segments[2].seq, 12);
      assert.strictEqual(p.segments[0].key.method, 'AES-128');
      assert.strictEqual(p.segments[0].key.uri, `${base}/high/key.bin`);
      assert.strictEqual(hls.hlsIsFmp4(mediaPlaylist, p.segments, p.mapUrl), false);
    });

    t('fMP4：有 EXT-X-MAP 时判定为 mp4', () => {
      const text = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\nseg.m4s\n';
      const p = hls.parseHlsMediaPlaylist(text, `${base}/high/index.m3u8`);
      assert.strictEqual(p.mapUrl, `${base}/high/init.mp4`);
      assert.strictEqual(hls.hlsIsFmp4(text, p.segments, p.mapUrl), true);
    });

    await ta('下载并解密 AES-128 分片，按顺序拼接', async () => {
      const r = await hls.fetchHlsPlaylist(`${base}/master.m3u8`, {});
      const part = path.join(dir, 'movie.ts.part');
      let lastPct = 0;
      const got = await hls.downloadHlsSegments({
        playlistUrl: r.url, playlistText: r.text, headers: {},
        partPath: part,
        onProgress: (p) => { lastPct = p.percent; },
      });
      const out = fs.readFileSync(part);
      assert.strictEqual(got.segments, 3);
      assert.strictEqual(got.bytes, plainSegs.reduce((n, b) => n + b.length, 0));
      assert.deepStrictEqual(out, Buffer.concat(plainSegs));
      assert.strictEqual(lastPct, 99);
    });

    await ta('不支持的加密方式会失败并清掉 .part', async () => {
      const badDir = path.join(dir, 'bad');
      fs.mkdirSync(badDir, { recursive: true });
      const badPlaylist = '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key.bin"\n#EXTINF:2,\nseg0.ts\n';
      const part = path.join(badDir, 'bad.ts.part');
      let threw = false;
      try {
        await hls.downloadHlsSegments({
          playlistUrl: `${base}/high/index.m3u8`, playlistText: badPlaylist, headers: {}, partPath: part,
        });
      } catch { threw = true; }
      assert.ok(threw, '应抛出不支持加密方式的错误');
      assert.ok(!fs.existsSync(part), '失败后 .part 应被清掉');
    });
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\nHLS 缓存测试：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
