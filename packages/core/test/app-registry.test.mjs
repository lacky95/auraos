// AppRegistry: manifests edited outside the OS are re-read (changedOnDisk),
// and a manifest caught mid-edit never drops or downgrades a registered app.
//   pnpm --filter @aura/core build && node --test test/app-registry.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AppRegistry } from '../dist/app-manager/AppRegistry.js';

const manifest = (extra = {}) => JSON.stringify({ id: 'io.test.app', name: 'App', version: '0.2.0', permissions: ['storage.write'], ...extra });

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'aura-reg-'));
  const scope = (id, priority) => ({ id, appsDir: join(root, id, 'apps'), dataDir: join(root, id, 'data'), immutable: priority === 0, priority });
  const scopes = [scope('system', 0), scope('global', 1), scope('user', 2)];
  const dir = join(scopes[2].appsDir, 'io.test.app');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'app.manifest.json'), manifest());
  const reg = new AppRegistry(scopes);
  await reg.init();
  return { reg, scopes, dir, file: join(dir, 'app.manifest.json') };
}

test('a manifest replaced by a rename (git) is reported and re-read', async (t) => {
  const { reg, dir, file } = await fixture();
  t.after(() => reg.close());
  assert.deepEqual(reg.changedOnDisk(), [], 'nothing changed since the boot scan');

  const tmp = join(dir, '.app.manifest.json.tmp');
  writeFileSync(tmp, manifest({ version: '0.2.1', permissions: ['storage.write', 'sidecars.spawn'], context: ['TRILIUM_TOKEN'] }));
  renameSync(tmp, file);
  assert.deepEqual(reg.changedOnDisk(), ['io.test.app']);
  reg.reloadFromDisk('io.test.app');
  const m = reg.getById('io.test.app');
  assert.deepEqual([m.version, m.permissions, m.context], ['0.2.1', ['storage.write', 'sidecars.spawn'], ['TRILIUM_TOKEN']]);
  assert.deepEqual(reg.changedOnDisk(), [], 'read: no longer reported');

  writeFileSync(file, manifest({ version: '0.2.2' }));
  assert.deepEqual(reg.changedOnDisk(), ['io.test.app'], 'an in-place write is reported too');
});

test('a manifest caught mid-edit keeps the app as it was, and is retried only once it changes', async (t) => {
  const { reg, scopes, file } = await fixture();
  t.after(() => reg.close());
  // A lower scope's copy must not take over while the user copy is broken.
  mkdirSync(join(scopes[1].appsDir, 'io.test.app'), { recursive: true });
  writeFileSync(join(scopes[1].appsDir, 'io.test.app', 'app.manifest.json'), manifest({ version: '0.1.0' }));

  writeFileSync(file, '{ "id": "io.test.app", "name": ');
  assert.deepEqual(reg.changedOnDisk(), ['io.test.app']);
  reg.reloadFromDisk('io.test.app');
  const kept = reg.getById('io.test.app');
  assert.deepEqual([kept.version, kept.scopeId], ['0.2.0', 'user'], 'neither dropped nor the global copy');
  assert.deepEqual(reg.changedOnDisk(), [], 'the broken file is not re-read every tick');

  writeFileSync(file, manifest({ version: '0.3.0' }));
  assert.deepEqual(reg.changedOnDisk(), ['io.test.app']);
  reg.reloadFromDisk('io.test.app');
  assert.equal(reg.getById('io.test.app').version, '0.3.0');
});

test('an app whose manifest is gone from every scope is removed', async (t) => {
  const { reg, dir } = await fixture();
  t.after(() => reg.close());
  rmSync(dir, { recursive: true });
  assert.deepEqual(reg.changedOnDisk(), [], 'removal is the watcher\'s and the install flows\'');
  reg.reloadFromDisk('io.test.app');
  assert.equal(reg.getById('io.test.app'), undefined);
});
