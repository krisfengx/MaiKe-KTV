/**
 * 封面服务测试
 * ============
 * 曲库没有封面数据，封面是按歌名去网易云查的 —— 所以这套东西必须：
 *   - 查过一次就不再请求（否则每翻一页都重查）
 *   - 查不到也记一笔（否则每次翻回来都白试一遍）
 *   - 严格限速（一页 30 首，不限速会被风控）
 * 这里用假的 fetchCover，不联网。
 * 假封面 URL 用 fake:// 而不是 https://：真实服务会把 http(s) 图片下载成本地文件，
 * 用 https:// 假地址会让测试卡在图片下载超时上，与被测逻辑无关。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CoverService, coverStemForItem } = require('../src/covers');
const http = require('http');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log('  [PASS] ' + name); pass++; }
  catch (e) { console.log('  [FAIL] ' + name + ' - ' + e.message); fail++; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log('');
  console.log('封面服务测试');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ktv-covers-'));
  const cacheFile = path.join(dir, 'covers.json');

  await t('没缓存时 lookup 返回空，并把未知项入队', async () => {
    const calls = [];
    const svc = new CoverService({
      cacheFile,
      fetchCover: async (n, s) => { calls.push(n + '/' + s); return 'fake://img/' + n + '.jpg'; },
    }).init();
    const known = svc.lookup([{ id: 'a', name: '阴天', singer: '莫文蔚' }]);
    assert.deepStrictEqual(known, {}, '第一次不该有已知封面');
    await sleep(600);
    assert.deepStrictEqual(calls, ['阴天/莫文蔚']);
    assert.strictEqual(svc.stats().count, 1);
  });

  await t('解析完会回调 onReady', async () => {
    const ready = [];
    const svc = new CoverService({
      cacheFile: path.join(dir, 'c2.json'),
      fetchCover: async () => 'fake://img/x.jpg',
    }).init();
    svc.onReady = (id, url) => ready.push([id, url]);
    svc.lookup([{ id: 'z', name: '歌', singer: '' }]);
    await sleep(600);
    assert.deepStrictEqual(ready, [['z', 'fake://img/x.jpg']]);
  });

  await t('第二次 lookup 直接命中，不再请求', async () => {
    const cacheFile2 = path.join(dir, 'c3.json');
    let calls = 0;
    const svc = new CoverService({
      cacheFile: cacheFile2,
      fetchCover: async () => { calls++; return 'fake://img/a.jpg'; },
    }).init();
    svc.lookup([{ id: 'a', name: '歌A', singer: '' }]);
    await sleep(600);
    assert.strictEqual(calls, 1);
    const known = svc.lookup([{ id: 'a', name: '歌A', singer: '' }]);
    assert.deepStrictEqual(known, { a: 'fake://img/a.jpg' }, '第二次应直接返回');
    await sleep(500);
    assert.strictEqual(calls, 1, '不该再发请求');
  });

  await t('查不到也记一笔（不重复重试）', async () => {
    let calls = 0;
    const svc = new CoverService({
      cacheFile: path.join(dir, 'c4.json'),
      fetchCover: async () => { calls++; return null; },
    }).init();
    svc.lookup([{ id: 'nope', name: '查不到的歌', singer: '' }]);
    await sleep(600);
    assert.strictEqual(calls, 1);
    const known = svc.lookup([{ id: 'nope', name: '查不到的歌', singer: '' }]);
    assert.deepStrictEqual(known, {}, '查不到就不返回 URL');
    await sleep(500);
    assert.strictEqual(calls, 1, '查不到也不该重复请求');
  });

  await t('同一首并发 lookup 只入队一次', async () => {
    let calls = 0;
    const svc = new CoverService({
      cacheFile: path.join(dir, 'c5.json'),
      fetchCover: async () => { calls++; return 'fake://img/d.jpg'; },
    }).init();
    svc.lookup([{ id: 'd', name: '并发歌', singer: '' }]);
    svc.lookup([{ id: 'd', name: '并发歌', singer: '' }]);
    svc.lookup([{ id: 'd', name: '并发歌', singer: '' }]);
    await sleep(700);
    assert.strictEqual(calls, 1, '应只请求一次，实际 ' + calls);
  });

  await t('限速：多个请求之间有间隔', async () => {
    const stamps = [];
    const svc = new CoverService({
      cacheFile: path.join(dir, 'c6.json'),
      fetchCover: async () => { stamps.push(Date.now()); return 'fake://img/e.jpg'; },
    }).init();
    svc.lookup([
      { id: 'r1', name: 'A', singer: '' },
      { id: 'r2', name: 'B', singer: '' },
      { id: 'r3', name: 'C', singer: '' },
    ]);
    await sleep(1600);
    assert.strictEqual(stamps.length, 3, '三次都应完成');
    const gap1 = stamps[1] - stamps[0];
    const gap2 = stamps[2] - stamps[1];
    assert.ok(gap1 >= 300 && gap2 >= 300, '间隔应 >= 300ms，实际 ' + gap1 + '/' + gap2);
  });

  await t('缓存落盘后新实例能直接命中', async () => {
    const f = path.join(dir, 'c7.json');
    let calls = 0;
    const s1 = new CoverService({ cacheFile: f, fetchCover: async () => { calls++; return 'fake://img/f.jpg'; } }).init();
    s1.lookup([{ id: 'f1', name: '持久化', singer: '' }]);
    await sleep(600);
    await s1.save();
    const s2 = new CoverService({ cacheFile: f, fetchCover: async () => { calls++; return 'fake://img/f2.jpg'; } }).init();
    assert.deepStrictEqual(s2.lookup([{ id: 'f1', name: '持久化', singer: '' }]), { f1: 'fake://img/f.jpg' });
    assert.strictEqual(calls, 1, '不该再请求');
  });

  await t('fetchCover 抛错不会卡住队列', async () => {
    const svc = new CoverService({
      cacheFile: path.join(dir, 'c8.json'),
      fetchCover: async () => { throw new Error('网络炸了'); },
    }).init();
    svc.lookup([{ id: 'x1', name: '会失败', singer: '' }, { id: 'x2', name: '下一首', singer: '' }]);
    await sleep(1200);
    assert.strictEqual(svc.stats().queued, 0, '队列应清空');
    assert.strictEqual(svc.stats().count, 2, '失败也要记账，避免反复重试');
  });

  await t('正在播放的封面 urgent 插队首', async () => {
    const svc = new CoverService({
      cacheFile: path.join(dir, 'c9.json'),
      fetchCover: async (name) => 'fake://img/' + name,
    }).init();
    svc.lookup([{ id: 'n1', name: '列表封面1', singer: '' }, { id: 'n2', name: '列表封面2', singer: '' }]);
    svc.lookup([{ id: 'cur', name: '正在播放', singer: '' }], true);
    assert.strictEqual(svc.queue[0].id, 'cur', 'urgent 应在队首');
  });

  await t('封面文件名与缓存媒体同名，且删除媒体时一起删封面', async () => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 1)]));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      const f = path.join(dir, 'c10.json');
      const svc = new CoverService({
        cacheFile: f,
        fetchCover: async () => `http://127.0.0.1:${port}/cover.jpg`,
      }).init();
      svc.lookup([{ id: 'online:qq:1', name: '晴天', singer: '周杰伦', fileBase: '晴天 - 周杰伦' }]);
      await sleep(700);
      const coverPath = path.join(dir, 'img', '晴天 - 周杰伦.jpg');
      assert.ok(fs.existsSync(coverPath), '封面应按媒体同名落盘');
      assert.ok(svc.lookup([{ id: 'online:qq:1', name: '晴天', singer: '周杰伦', fileBase: '晴天 - 周杰伦' }])['online:qq:1'].startsWith('file://'));
      const removed = svc.removeForMedia('晴天 - 周杰伦.mp3');
      assert.ok(removed > 0, '应删除对应封面');
      assert.ok(!fs.existsSync(coverPath), '封面文件应被删除');
      assert.strictEqual(svc.stats().count, 0, '映射也应清掉');
    } finally {
      srv.close();
    }
  });

  await t('封面文件名推导：优先 fileBase，否则 歌名 - 歌手', async () => {
    assert.strictEqual(coverStemForItem({ name: '一眼万年', singer: '林俊杰' }), '一眼万年 - 林俊杰');
    assert.strictEqual(coverStemForItem({ name: '晴天', singer: '周杰伦', fileBase: '晴天 - 周杰伦 (2)' }), '晴天 - 周杰伦 (2)');
    assert.strictEqual(coverStemForItem({ name: 'a/b:c', singer: 'd' }), 'a b c - d');
  });

  await t('纯在线模式封面只留内存远程 URL，不落盘', async () => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 2)]));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const f = path.join(dir, 'c12.json');
      const url = `http://127.0.0.1:${srv.address().port}/c.jpg`;
      const svc = new CoverService({ cacheFile: f, fetchCover: async () => url }).init().setMemoryOnly(true);
      svc.lookup([{ id: 'mem1', name: '纯在线', singer: '', fileBase: '纯在线' }]);
      await sleep(500);
      const known = svc.lookup([{ id: 'mem1', name: '纯在线', singer: '', fileBase: '纯在线' }]);
      assert.strictEqual(known.mem1, url, '内存模式应直接返回远程 URL');
      assert.ok(!fs.existsSync(f), '不该写 covers.json');
      assert.ok(!fs.existsSync(path.join(dir, 'img', '纯在线.jpg')), '不该写封面图片');
    } finally { srv.close(); }
  });

  await t('旧哈希命名封面启动迁移成同名文件', async () => {
    const imgDir = path.join(dir, 'img');
    fs.mkdirSync(imgDir, { recursive: true });
    const oldFile = path.join(imgDir, 'oldhash.jpg');
    fs.writeFileSync(oldFile, 'x');
    const svc = new CoverService({ cacheFile: path.join(dir, 'c11.json'), fetchCover: async () => null }).init();
    svc.map.set('online:qq:9', { url: require('url').pathToFileURL(oldFile).toString(), remote: '', at: Date.now() });
    const moved = svc.migrateToStem('online:qq:9', '稻香 - 周杰伦');
    assert.strictEqual(moved, 1, '应迁移 1 个');
    assert.ok(fs.existsSync(path.join(imgDir, '稻香 - 周杰伦.jpg')), '应改成同名文件');
    assert.ok(!fs.existsSync(oldFile), '旧哈希文件应删除');
  });

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('');
  console.log('封面服务测试：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
