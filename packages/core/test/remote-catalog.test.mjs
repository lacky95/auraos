// A remote provider's catalog projected into the AppRegistry (ADR 0052 of the
// native host): the wire feature `catalog` (runtimes/remote/catalog.ts), the
// whitelist (forced sandbox, no permissions, namespace, priority), multi-part
// snapshots, the grace period after a disconnect, persistence across a kernel
// restart, provided manifests and their precedence in the AppRegistry, and the
// image icon (types/iconImage.ts). Run via: node tools/run-tests.mjs --only=core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AppManifestSchema, AppRegistry, OsEventBus, iconImageInfo, isIconImage, ICON_IMAGE_MAX_BYTES,
  parseCatalogEntry, projectCatalog, parseProviderMessage, RuntimeRegistry,
} from '../dist/index.js';
import { RemoteRuntimeHub } from '../dist/runtimes/remote/index.js';
import { connectionPair, enrolledHub, mockRemoteProvider, providerKey, MOCK_RUNTIME } from './ari-conformance/remote-mock.mjs';

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const NO_CODES = { claimOperatorCode: async () => false };

/** A structurally valid PNG of w×h (signature, IHDR, IEND; CRCs are not checked), padded to `bytes`. */
function png(w = 96, h = 96, bytes = 0) {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0); ihdr.write('IHDR', 4, 'latin1'); ihdr.writeUInt32BE(w, 8); ihdr.writeUInt32BE(h, 12);
  ihdr[16] = 8; ihdr[17] = 6;
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  let buf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, iend]);
  if (bytes > buf.length) buf = Buffer.concat([buf, Buffer.alloc(bytes - buf.length)]);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

const ENTRY = (over = {}) => ({
  id: 'org.k.editor', name: 'Editor', description: 'Edits text', category: 'productivity', icon: png(),
  entry: 'org.k.Editor.desktop', activityMode: 'multi',
  intentFilters: [{ action: 'aura.intent.action.VIEW', dataMime: ['text/plain'] }],
  hostAccount: { reason: 'runs as the desktop user' },
  ...over,
});

function connect(hub, key, opts) {
  const { kernel, provider } = connectionPair();
  hub.accept(kernel, NO_CODES);
  return mockRemoteProvider(provider, key, opts);
}

// ── image icon ────────────────────────────────────────────────────────────────

test('[icon image] a PNG data URL within the limits is accepted; SVG, other MIME types, oversize and broken data are refused', () => {
  assert.deepEqual(iconImageInfo(png(96, 64)), { mime: 'image/png', width: 96, height: 64, bytes: 45 });
  assert.equal(isIconImage(png(256, 256)), true);
  assert.equal(isIconImage(png(257, 16)), false, 'side > 256');
  assert.equal(isIconImage(png(0, 16)), false);
  assert.equal(isIconImage(png(96, 96, ICON_IMAGE_MAX_BYTES)), true);
  assert.equal(isIconImage(png(96, 96, ICON_IMAGE_MAX_BYTES + 1)), false, 'more than 48 KiB');
  const svg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64')}`;
  assert.equal(isIconImage(svg), false, 'never an SVG');
  assert.equal(isIconImage(png().replace('image/png', 'image/gif')), false);
  assert.equal(isIconImage(`data:image/png;base64,${Buffer.from('GIF89a not a png at all, padded to be long enough').toString('base64')}`), false, 'signature checked');
  assert.equal(isIconImage(png().slice(0, -2) + '!!'), false, 'base64 only');
  assert.equal(isIconImage('https://example.com/icon.png'), false, 'no remote reference');
  assert.equal(isIconImage(42), false);
});

test('[icon image] the manifest takes iconImage and runtimeEntry; the glyph icon stays as it was', () => {
  const base = { id: 'org.k.app', name: 'App', version: '1.0.0' };
  const m = AppManifestSchema.parse({ ...base, icon: 'AP', iconImage: png(), runtimeEntry: 'org.k.App.desktop' });
  assert.equal(m.iconImage, png());
  assert.equal(m.runtimeEntry, 'org.k.App.desktop');
  assert.throws(() => AppManifestSchema.parse({ ...base, iconImage: 'data:image/svg+xml;base64,PHN2Zy8+' }), /iconImage/);
  assert.throws(() => AppManifestSchema.parse({ ...base, runtimeEntry: 'has space' }), /runtimeEntry/);
  assert.throws(() => AppManifestSchema.parse({ ...base, runtimeEntry: '../etc' }), /runtimeEntry/);
});

// ── the whitelist ─────────────────────────────────────────────────────────────

test('[remote catalog] whitelist: sandbox forced to the runtime, no permissions, priority -1, namespace confined, unknown fields refused', () => {
  const { manifests, refused } = projectCatalog([
    ENTRY(),
    ENTRY({ id: 'org.k.plain', name: 'Plain', icon: undefined, intentFilters: undefined, hostAccount: undefined, description: undefined, category: undefined, activityMode: undefined }),
    ENTRY({ id: 'com.other.app' }),                         // outside the namespace
    ENTRY({ id: 'org.k.perm', permissions: ['storage.write'] }),
    ENTRY({ id: 'org.k.root', execution: { runAs: 'root', reason: 'x' } }),
    ENTRY({ id: 'org.k.sb', sandbox: 'container' }),
    ENTRY({ id: 'org.k.svg', icon: 'data:image/svg+xml;base64,PHN2Zy8+' }),
    ENTRY({ id: 'org.k.cat', category: 'weird' }),
    ENTRY({ id: 'org.k.filter', intentFilters: [{ action: 'aura.intent.action.VIEW', priority: 100 }] }),
    ENTRY({ id: 'org.k.editor', name: 'Duplicate' }),
    ENTRY({ id: 'org.k.name', name: '' }),
  ].map((e) => JSON.parse(JSON.stringify(e))), MOCK_RUNTIME, 'org');
  assert.deepEqual(manifests.map((m) => m.id), ['org.k.editor', 'org.k.plain']);
  assert.equal(refused.length, 9, refused.join('\n'));
  const m = AppManifestSchema.parse(manifests[0]);
  assert.equal(m.sandbox, MOCK_RUNTIME, 'sandbox forced to the provider\'s runtime');
  assert.deepEqual(m.permissions, []);
  assert.deepEqual(m.tools, []);
  assert.equal(m.execution, undefined);
  assert.deepEqual(m.services ?? [], []);
  assert.deepEqual(m.provides, []);
  assert.deepEqual(m.hosts, []);
  assert.equal(m.runtimeEntry, 'org.k.Editor.desktop');
  assert.equal(m.iconImage, png());
  assert.equal(m.activityMode, 'multi');
  assert.deepEqual(m.intentFilters, [{ action: 'aura.intent.action.VIEW', category: [], dataMime: ['text/plain'], dataScheme: [], priority: -1 }]);
  assert.deepEqual(m.hostAccount, { reason: 'runs as the desktop user' }, 'a declaration only');
  const plain = AppManifestSchema.parse(manifests[1]);
  assert.equal(plain.category, 'utility');
  assert.equal(plain.hostAccount, undefined);
  assert.equal(plain.iconImage, undefined);
  assert.ok(/permissions/.test(refused.join(' ')) && /execution/.test(refused.join(' ')) && /sandbox/.test(refused.join(' ')));
  assert.ok('error' in parseCatalogEntry(ENTRY({ id: 'orgx.k.app' }), 'org'), 'a namespace is a whole id segment');
});

test('[remote catalog] wire: catalog frames are validated (gen ≥ 1, part ≥ 0, last, entries ≤ 1024); ready lists the feature', async () => {
  assert.ok(parseProviderMessage(JSON.stringify({ op: 'catalog', gen: 1, part: 0, last: true, entries: [] })));
  for (const bad of [{ gen: 0 }, { gen: 1.5 }, { part: -1 }, { last: 'yes' }, { entries: {} }, { entries: new Array(1025).fill({}) }]) {
    assert.equal(parseProviderMessage(JSON.stringify({ op: 'catalog', gen: 1, part: 0, last: true, entries: [], ...bad })), null, JSON.stringify(bad).slice(0, 40));
  }
  const key = providerKey();
  const { hub } = enrolledHub(key);
  const mock = connect(hub, key, {});
  await tick();
  assert.deepEqual(mock.log.features, ['catalog']);
});

// ── snapshots, grace, persistence ─────────────────────────────────────────────

test('[remote catalog] a snapshot is applied only on its last part, replaces the previous one; out-of-order parts and old gens are dropped', async () => {
  const key = providerKey();
  const calls = [];
  const { hub } = enrolledHub(key, { catalog: (rt, ms) => calls.push([rt, ms && ms.map((m) => m.id)]) });
  const mock = connect(hub, key, { catalog: [ENTRY()] });
  await tick();
  assert.deepEqual(calls, [[MOCK_RUNTIME, ['org.k.editor']]], 'published after state');
  // Three parts: nothing until the last.
  const send = (m) => mock.conn.send(JSON.stringify(m));
  send({ op: 'catalog', gen: 5, part: 0, last: false, entries: [ENTRY({ id: 'org.k.a', name: 'A' })] });
  send({ op: 'catalog', gen: 5, part: 1, last: false, entries: [ENTRY({ id: 'org.k.b', name: 'B' })] });
  assert.equal(calls.length, 1);
  send({ op: 'catalog', gen: 5, part: 2, last: true, entries: [] });
  assert.deepEqual(calls.at(-1), [MOCK_RUNTIME, ['org.k.a', 'org.k.b']], 'replaces the previous snapshot');
  // Out of order: dropped, never half-applied.
  send({ op: 'catalog', gen: 6, part: 1, last: true, entries: [ENTRY({ id: 'org.k.c', name: 'C' })] });
  // An old gen: ignored.
  send({ op: 'catalog', gen: 4, part: 0, last: true, entries: [] });
  assert.equal(calls.length, 2);
  assert.equal(mock.log.errors.length, 0, 'the connection stays');
  assert.deepEqual(hub.get(MOCK_RUNTIME).catalog().map((e) => e.id), ['org.k.a', 'org.k.b']);
});

test('[remote catalog] disconnect: entries stay for the grace period, a reconnect keeps them, a provider that stays away withdraws them', async () => {
  const key = providerKey();
  const calls = [];
  const { hub } = enrolledHub(key, { catalogGraceMs: 40, catalog: (rt, ms) => calls.push(ms && ms.map((m) => m.id)) });
  let mock = connect(hub, key, { catalog: [ENTRY()] });
  await tick();
  mock.conn.close();
  await tick(20);
  mock = connect(hub, key, {});   // back within the grace period (no catalog of its own yet)
  await tick(60);
  assert.deepEqual(calls, [['org.k.editor']], 'kept across a short disconnect');
  mock.conn.close();
  await tick(80);
  assert.deepEqual(calls, [['org.k.editor'], null], 'withdrawn after the grace period');
  assert.equal(hub.get(MOCK_RUNTIME).catalog(), null);
});

test('[remote catalog] kernel restart: the last snapshot is persisted (0600), published by the new hub at once, withdrawn after the grace period without the provider', async () => {
  const key = providerKey();
  const first = enrolledHub(key, { catalog: () => {} });
  const mock = connect(first.hub, key, { catalog: [ENTRY(), ENTRY({ id: 'org.k.two', name: 'Two' })] });
  await tick();
  const file = join(first.dir, MOCK_RUNTIME, 'catalog.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  mock.conn.close();
  const calls = [];
  const reg = new RuntimeRegistry();
  new RemoteRuntimeHub({ dir: first.dir, register: (m) => reg.register(m), log: () => {}, catalogGraceMs: 30, catalog: (rt, ms) => calls.push([rt, ms && ms.map((m) => m.id)]) });
  assert.deepEqual(calls, [[MOCK_RUNTIME, ['org.k.editor', 'org.k.two']]], 'in the catalog before the provider is back');
  await tick(60);
  assert.deepEqual(calls.at(-1), [MOCK_RUNTIME, null]);
  assert.equal(existsSync(file), false);
});

// ── provided manifests in the AppRegistry ─────────────────────────────────────

function scopes() {
  const root = mkdtempSync(join(tmpdir(), 'aura-registry-'));
  const def = (id, priority) => ({ id, appsDir: join(root, id, 'apps'), dataDir: join(root, id, 'data'), immutable: id === 'system', priority });
  return [def('system', 0), def('global', 1), def('user', 2)];
}
function writeManifest(scope, m) {
  mkdirSync(join(scope.appsDir, m.id), { recursive: true });
  writeFileSync(join(scope.appsDir, m.id, 'app.manifest.json'), JSON.stringify({ version: '0.1.0', ...m }));
}
function events() {
  const seen = [];
  const on = (type) => (e) => seen.push([type, e.appId]);
  const a = on('installed'), r = on('removed');
  OsEventBus.on('app:installed', a); OsEventBus.on('app:removed', r);
  return { seen, off: () => { OsEventBus.off('app:installed', a); OsEventBus.off('app:removed', r); } };
}
const provided = (id, over = {}) => projectCatalog([ENTRY({ id, name: id, ...over })], MOCK_RUNTIME, 'org').manifests[0];

test('[registry] provided manifests: installed in the source scope with providedBy; withdrawn with app:removed; the sandbox must be the runtime', () => {
  const s = scopes();
  const reg = new AppRegistry(s);
  const ev = events();
  try {
    const c = reg.setProvided({ runtime: MOCK_RUNTIME, scopeId: 'user' }, [provided('org.k.editor'), { ...provided('org.k.bad'), sandbox: 'container' }]);
    assert.deepEqual(c, { installed: ['org.k.editor'], removed: [], changed: [] });
    const m = reg.getById('org.k.editor');
    assert.equal(m.scopeId, 'user');
    assert.equal(m.providedBy, MOCK_RUNTIME);
    assert.equal(m.appDir, join(s[2].appsDir, 'org.k.editor'));
    assert.equal(reg.has('org.k.bad'), false, 'another runtime\'s sandbox is refused');
    // Same snapshot again: nothing changes, no event.
    assert.deepEqual(reg.setProvided({ runtime: MOCK_RUNTIME, scopeId: 'user' }, [provided('org.k.editor')]), { installed: [], removed: [], changed: [] });
    // A changed entry: changed in place, no install event.
    assert.deepEqual(reg.setProvided({ runtime: MOCK_RUNTIME, scopeId: 'user' }, [provided('org.k.editor', { name: 'Renamed' })]).changed, ['org.k.editor']);
    assert.equal(reg.getById('org.k.editor').name, 'Renamed');
    assert.deepEqual(reg.setProvided({ runtime: MOCK_RUNTIME, scopeId: 'user' }, null), { installed: [], removed: ['org.k.editor'], changed: [] });
    assert.equal(reg.has('org.k.editor'), false);
    assert.deepEqual(ev.seen, [['installed', 'org.k.editor'], ['removed', 'org.k.editor']]);
    // Another runtime offering an id one already offers: the first keeps it.
    reg.setProvided({ runtime: MOCK_RUNTIME, scopeId: 'user' }, [provided('org.k.editor')]);
    reg.setProvided({ runtime: 'otherrt', scopeId: 'user' }, [{ ...provided('org.k.editor'), sandbox: 'otherrt' }]);
    assert.equal(reg.getById('org.k.editor').providedBy, MOCK_RUNTIME);
  } finally { ev.off(); }
});

test('[registry] precedence: the catalog supersedes a directory copy that names the same runtime; any other directory manifest wins; withdrawal unmasks it', () => {
  const s = scopes();
  const reg = new AppRegistry(s);
  // A stale copy of the runtime's own app (a generated manifest) in the user scope, and a real app in global.
  writeManifest(s[2], { id: 'org.k.editor', name: 'Generated', sandbox: MOCK_RUNTIME });
  writeManifest(s[1], { id: 'org.k.real', name: 'Real app' });
  reg.reloadFromDisk('org.k.editor');
  reg.reloadFromDisk('org.k.real');
  assert.equal(reg.getById('org.k.editor').name, 'Generated');
  const ev = events();
  try {
    reg.setProvided({ runtime: MOCK_RUNTIME, scopeId: 'user' }, [provided('org.k.editor'), provided('org.k.real')]);
    assert.equal(reg.getById('org.k.editor').providedBy, MOCK_RUNTIME, 'the catalog supersedes the same-runtime copy');
    assert.equal(reg.getById('org.k.real').providedBy, undefined, 'never replaces an app on another runtime');
    assert.equal(reg.getById('org.k.real').name, 'Real app');
    // The directory copy changes or is reloaded: the catalog keeps it.
    reg.reloadFromDisk('org.k.editor');
    assert.equal(reg.getById('org.k.editor').providedBy, MOCK_RUNTIME);
    // Withdrawn: the directory copy is back.
    reg.setProvided({ runtime: MOCK_RUNTIME, scopeId: 'user' }, null);
    assert.equal(reg.getById('org.k.editor').name, 'Generated');
    assert.equal(reg.getById('org.k.editor').providedBy, undefined);
    assert.deepEqual(ev.seen, [['installed', 'org.k.editor'], ['installed', 'org.k.editor']], 'each source change is an install event (same scope: same installation)');
  } finally { ev.off(); }
});
