'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  UserState, emptyState, CATALOG_MANIFEST_URL, LEGACY_CATALOG_MANIFEST_URL, MUSE_CATALOG_SOURCE,
} = require('../src/state');
const { resolveSource, loadManifest } = require('../../../services/catalog/src/manifest');

function tempState(t, settings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ktv-catalog-source-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'user-state.json');
  fs.writeFileSync(file, JSON.stringify({ version: 3, queue: [], settings }), 'utf8');
  return file;
}

test('default catalog source is Muse official sync and mirror still resolves sibling shards', () => {
  assert.equal(emptyState().settings.catalogSource, MUSE_CATALOG_SOURCE);
  assert.equal(emptyState().settings.catalogToken, '');
  assert.equal(
    resolveSource(CATALOG_MANIFEST_URL, 'muse.db.gz.000'),
    'https://raw.githubusercontent.com/xiaodong97/maidong-ktv/master/database_publish/database/muse.db.gz.000',
  );
});

test('legacy Gitee default and old GitHub mirror migrate to Muse sync and drop old token', (t) => {
  for (const legacy of [LEGACY_CATALOG_MANIFEST_URL, CATALOG_MANIFEST_URL]) {
    const file = tempState(t, { catalogSource: legacy, catalogToken: 'gitee-secret' });
    const settings = new UserState(file).load().getSettings();
    assert.equal(settings.catalogSource, MUSE_CATALOG_SOURCE);
    assert.equal(settings.catalogToken, '');
  }
});

test('custom Gitee fork source and its token are preserved', (t) => {
  const custom = 'https://gitee.com/lga0108/maidong-ktv/raw/master/database_publish/database/manifest.json';
  const file = tempState(t, { catalogSource: custom, catalogToken: 'fork-secret' });
  const settings = new UserState(file).load().getSettings();
  assert.equal(settings.catalogSource, custom);
  assert.equal(settings.catalogToken, 'fork-secret');
});

test('local catalog directory resolves manifest.json and sibling shards for offline install', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ktv-catalog-offline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manifest = {
    version: 'offline-fixture',
    original_size: 10,
    compressed_size: 10,
    sha256: 'abc',
    files: [{ file: 'muse.db.gz.000', size: 10, md5: 'def' }],
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf8');
  const parsed = await loadManifest(dir);
  assert.equal(parsed.version, 'offline-fixture');
  assert.equal(parsed.files[0].source, path.join(dir, 'muse.db.gz.000'));
});
