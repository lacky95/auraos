// Lifecycle defect (run 20261207-100808-vm2): after a keep-data uninstall, `aura dev new` of the same
// id was registered once (the scaffold's explicit reload) but no later change of its manifest was ever
// loaded: the scope-wide chokidar watch had lost that one app dir. An explicit reload (reloadFromDisk:
// install, uninstall, scaffold, clone, manifest edit) now re-arms a per-app watch on the current dir.
// These tests take the scope watch away (its loss is the defect) and prove the per-app watch alone
// keeps the registry current, follows a re-created dir, unregisters a removed manifest, and is never
// armed for an immutable scope or a registry that does not watch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppRegistry } from '../dist/catalog/AppRegistry.js';

const manifest = (id, extra = {}) => ({
  id, name: 'Watch', version: '0.1.0', ...extra,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(25); }
  return fn();
}

function world() {
  const root = mkdtempSync(join(tmpdir(), 'aura-reg-watch-'));
  const scope = (id, priority) => ({ id, appsDir: join(root, id, 'apps'), dataDir: join(root, id, 'data'), immutable: id === 'system', priority });
  const scopes = [scope('system', 0), scope('user', 2)];
  const put = (s, id, m) => {
    mkdirSync(join(s.appsDir, id), { recursive: true });
    writeFileSync(join(s.appsDir, id, 'app.manifest.json'), JSON.stringify(manifest(id, m)));
  };
  return { root, scopes, user: scopes[1], system: scopes[0], put };
}

/** A registry whose scope-wide watch is gone (the defect's state): init, then close only the scope watchers. */
async function withoutScopeWatch(scopes) {
  const reg = new AppRegistry(scopes);
  await reg.init();
  await Promise.all(reg['scopeWatchers'].splice(0).map((w) => w.close()));
  return reg;
}

test('an explicitly reloaded app stays current without the scope watch (in-place and atomic rewrite)', async () => {
  const w = world();
  const reg = await withoutScopeWatch(w.scopes);
  try {
    w.put(w.user, 'com.e2e.keep', {});
    reg.reloadFromDisk('com.e2e.keep'); // the scaffold route's registration
    assert.equal(reg.getById('com.e2e.keep')?.version, '0.1.0');
    w.put(w.user, 'com.e2e.keep', { version: '0.2.0' }); // in place
    assert.ok(await until(() => reg.getById('com.e2e.keep')?.version === '0.2.0'), 'in-place change loaded');
    const p = join(w.user.appsDir, 'com.e2e.keep', 'app.manifest.json');
    writeFileSync(`${p}.tmp`, JSON.stringify(manifest('com.e2e.keep', { version: '0.3.0' })));
    renameSync(`${p}.tmp`, p); // atomic rewrite
    assert.ok(await until(() => reg.getById('com.e2e.keep')?.version === '0.3.0'), 'atomic rewrite loaded');
    assert.equal(reg.getById('com.e2e.keep')?.scopeId, 'user');
  } finally { await reg.close(); rmSync(w.root, { recursive: true, force: true }); }
});

test('a re-created dir of the same id (keep-data uninstall, rm, dev new) is followed after its reload', async () => {
  const w = world();
  const reg = await withoutScopeWatch(w.scopes);
  try {
    const dir = join(w.user.appsDir, 'com.e2e.keep');
    w.put(w.user, 'com.e2e.keep', { version: '1.0.0' });
    mkdirSync(join(dir, '.data'), { recursive: true });
    reg.reloadFromDisk('com.e2e.keep'); // install
    // keep-data uninstall: the manifest leaves, the runtime data stays; the reload unregisters
    rmSync(join(dir, 'app.manifest.json'));
    reg.reloadFromDisk('com.e2e.keep');
    assert.equal(reg.has('com.e2e.keep'), false);
    assert.equal(reg['appWatches'].has('com.e2e.keep'), false, 'no watch for an unregistered app');
    rmSync(dir, { recursive: true, force: true });
    w.put(w.user, 'com.e2e.keep', {}); // dev new of the same id
    reg.reloadFromDisk('com.e2e.keep');
    assert.equal(reg.getById('com.e2e.keep')?.version, '0.1.0');
    w.put(w.user, 'com.e2e.keep', { description: 'patched' });
    assert.ok(await until(() => reg.getById('com.e2e.keep')?.description === 'patched'), 'change of the re-created app loaded');
    // a removed manifest unregisters (fail closed: never a stale entry)
    rmSync(join(dir, 'app.manifest.json'));
    assert.ok(await until(() => !reg.has('com.e2e.keep')), 'removed manifest unregistered');
  } finally { await reg.close(); rmSync(w.root, { recursive: true, force: true }); }
});

test('an invalid rewrite is refused, never loaded; the last valid manifest stays', async () => {
  const w = world();
  const reg = await withoutScopeWatch(w.scopes);
  const errors = [];
  const orig = console.error; console.error = (...a) => errors.push(a.join(' '));
  try {
    w.put(w.user, 'com.e2e.keep', {});
    reg.reloadFromDisk('com.e2e.keep');
    writeFileSync(join(w.user.appsDir, 'com.e2e.keep', 'app.manifest.json'), '{"id":"com.e2e.keep"}');
    assert.ok(await until(() => errors.some((e) => e.includes('com.e2e.keep'))), 'refusal reported');
    assert.equal(reg.getById('com.e2e.keep')?.version, '0.1.0');
  } finally { console.error = orig; await reg.close(); rmSync(w.root, { recursive: true, force: true }); }
});

test('no per-app watch for an immutable scope or a registry that does not watch', async () => {
  const w = world();
  w.put(w.system, 'com.aura.sys', {});
  w.put(w.user, 'com.e2e.keep', {});
  const idle = new AppRegistry(w.scopes); // never init(): scans by hand, watches nothing
  idle.reloadFromDisk('com.e2e.keep');
  assert.equal(idle['appWatches'].size, 0);
  const reg = await withoutScopeWatch(w.scopes);
  try {
    reg.reloadFromDisk('com.aura.sys');
    assert.equal(reg['appWatches'].has('com.aura.sys'), false);
    reg.reloadFromDisk('com.e2e.keep');
    assert.equal(reg['appWatches'].has('com.e2e.keep'), true);
    reg.reloadFromDisk('com.e2e.keep'); // re-armed, never doubled
    assert.equal(reg['appWatches'].size, 1);
  } finally { await reg.close(); rmSync(w.root, { recursive: true, force: true }); }
});
