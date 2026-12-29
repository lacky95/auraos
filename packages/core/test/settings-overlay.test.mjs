// Phase 6 O: the settings overlay (manifestOverlay.ts), the effective capability registry
// (registryOverlay.ts) and the one-shot migration of local edits (release/overlayMigration.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
// The composition root (Phase 6 K) wires the service accessors when the barrel loads.
import '../dist/index.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  applyManifestOverlay, editManifestOverlay, mergeManifestOverlays, overlayFromDiff, parseManifestOverlay,
  readManifestOverlay, settleIdOnlyOverlays, writeManifestOverlay,
} from '../dist/catalog/manifestOverlay.js';
import { capabilityRegistryMount, writeCapabilityRegistryOverlay } from '../dist/capabilities/registryOverlay.js';
import { applyOverlayMigration, overlayMigrationReport } from '../dist/release/overlayMigration.js';
import { layout } from '../dist/release/paths.js';

const base = (over = {}) => ({ id: 'com.example.notes', name: 'Notes', version: '1.0.0', ...over });

test('merge: remove then add, in order, no duplicates; a list the base lacks appears only with an op', () => {
  const m = base({ tools: ['git', 'node'], permissions: ['apps.read'], services: [{ name: 'db', image: 'x' }, { name: 'w', tools: ['git'] }] });
  const o = { v: 1, tools: { add: ['rg', 'git'], remove: ['node'] }, permissions: { add: ['apps.mount'], remove: [] }, services: { db: { tools: { add: ['psql'], remove: [] } }, w: { tools: { add: [], remove: ['git'] } }, gone: { tools: { add: ['x'], remove: [] } } } };
  const e = applyManifestOverlay(m, parseManifestOverlay(o));
  assert.deepEqual(e.tools, ['git', 'rg']);
  assert.deepEqual(e.permissions, ['apps.read', 'apps.mount']);
  assert.deepEqual(e.services, [{ name: 'db', image: 'x', tools: ['psql'] }, { name: 'w', tools: [] }], 'a template the base no longer has is ignored');
  assert.deepEqual(m.tools, ['git', 'node'], 'the input is not changed');
  assert.equal('tools' in applyManifestOverlay(base(), { v: 1, permissions: { add: ['x'], remove: [] } }), false);
  assert.equal(applyManifestOverlay(m, null), m);
});

test('parse: strict shape; an item both added and removed is refused', () => {
  for (const bad of [null, [], { v: 2 }, { v: 1, files: {} }, { v: 1, tools: { add: 'git' } }, { v: 1, tools: { add: ['a'], remove: ['a'] } },
    { v: 1, tools: { add: [''] } }, { v: 1, services: { s: { image: 'x' } } }, { v: 1, tools: { add: [], drop: [] } }]) {
    assert.throws(() => parseManifestOverlay(bad), /overlay|must|unknown|both/, JSON.stringify(bad));
  }
});

test('edit: ops relative to the base; no-ops change nothing; add after remove cancels', () => {
  const m = base({ tools: ['git'], permissions: ['apps.read'] });
  let r = editManifestOverlay(null, m, { action: 'add-tool', tool: 'git' });
  assert.equal(r.changed, false);
  r = editManifestOverlay(null, m, { action: 'add-tool', tool: 'rg' });
  assert.deepEqual([r.changed, r.overlay], [true, { v: 1, tools: { add: ['rg'], remove: [] } }]);
  r = editManifestOverlay(r.overlay, m, { action: 'remove-tool', tool: 'git' });
  assert.deepEqual(r.overlay.tools, { add: ['rg'], remove: ['git'] });
  r = editManifestOverlay(r.overlay, m, { action: 'add-tool', tool: 'git' });
  assert.deepEqual(r.overlay.tools, { add: ['rg'], remove: [] });
  r = editManifestOverlay(r.overlay, m, { action: 'remove-tool', tool: 'rg' });
  assert.deepEqual(r.overlay, { v: 1 }, 'back to the base: an empty overlay');
  // set-tools is order-insensitive
  r = editManifestOverlay(null, base({ tools: ['a', 'b'] }), { action: 'set-tools', tools: ['b', 'a'] });
  assert.equal(r.changed, false);
  r = editManifestOverlay(null, base({ tools: ['a', 'b'] }), { action: 'set-tools', tools: ['b', 'c', '*'] });
  assert.deepEqual(applyManifestOverlay(base({ tools: ['a', 'b'] }), r.overlay).tools.sort(), ['*', 'b', 'c']);
  // permissions
  r = editManifestOverlay(null, m, { action: 'remove-permission', permission: 'apps.read' });
  assert.deepEqual(r.overlay.permissions, { add: [], remove: ['apps.read'] });
  assert.deepEqual(applyManifestOverlay(m, r.overlay).permissions, []);
});

test('D108: revoking a permission only a ready setup holds records a standing revoke; granting it again drops it', () => {
  const m = base({ permissions: ['apps.read'] });
  // Without it held beyond the manifest: unchanged behaviour (a no-op), with or without the argument.
  assert.deepEqual(editManifestOverlay(null, m, { action: 'remove-permission', permission: 'notifications.send' }), { overlay: { v: 1 }, changed: false });
  assert.deepEqual(editManifestOverlay(null, m, { action: 'remove-permission', permission: 'notifications.send' }, { permissions: [] }), { overlay: { v: 1 }, changed: false });
  // Held through the setup approval: recorded.
  const held = { permissions: ['notifications.send'] };
  let r = editManifestOverlay(null, m, { action: 'remove-permission', permission: 'notifications.send' }, held);
  assert.deepEqual([r.changed, r.overlay], [true, { v: 1, permissions: { add: [], remove: ['notifications.send'] } }]);
  assert.deepEqual(parseManifestOverlay(JSON.parse(JSON.stringify(r.overlay))), r.overlay, 'a valid overlay document');
  assert.deepEqual(applyManifestOverlay(m, r.overlay).permissions, ['apps.read'], 'the manifest itself is unchanged');
  // Again: a no-op.
  assert.equal(editManifestOverlay(r.overlay, m, { action: 'remove-permission', permission: 'notifications.send' }, held).changed, false);
  // Granting it again drops the standing revoke and adds nothing to the manifest.
  r = editManifestOverlay(r.overlay, m, { action: 'add-permission', permission: 'notifications.send' }, held);
  assert.deepEqual([r.changed, r.overlay], [true, { v: 1 }]);
  assert.deepEqual(applyManifestOverlay(m, r.overlay).permissions, ['apps.read']);
  // A base permission keeps the old behaviour (remove, then add cancels).
  r = editManifestOverlay(null, m, { action: 'remove-permission', permission: 'apps.read' }, held);
  assert.deepEqual(r.overlay.permissions, { add: [], remove: ['apps.read'] });
  r = editManifestOverlay(r.overlay, m, { action: 'add-permission', permission: 'apps.read' }, held);
  assert.deepEqual(r.overlay, { v: 1 });
  // A plain add of something neither declared nor revoked: as before.
  r = editManifestOverlay(null, m, { action: 'add-permission', permission: 'apps.mount' }, held);
  assert.deepEqual(r.overlay.permissions, { add: ['apps.mount'], remove: [] });
});

test('D108 (D15b): revoking a capability only a ready setup holds records a standing revoke; granting it again drops it', () => {
  const m = base({ tools: ['git'] });
  // Without it held beyond the manifest: unchanged behaviour (a no-op).
  assert.deepEqual(editManifestOverlay(null, m, { action: 'remove-tool', tool: 'jq' }), { overlay: { v: 1 }, changed: false });
  assert.deepEqual(editManifestOverlay(null, m, { action: 'remove-tool', tool: 'jq' }, { tools: [] }), { overlay: { v: 1 }, changed: false });
  // Held through the setup approval (`aura revoke caps <app> jq`): recorded, never a silent no-op.
  const held = { tools: ['jq'] };
  let r = editManifestOverlay(null, m, { action: 'remove-tool', tool: 'jq' }, held);
  assert.deepEqual([r.changed, r.overlay], [true, { v: 1, tools: { add: [], remove: ['jq'] } }]);
  assert.deepEqual(parseManifestOverlay(JSON.parse(JSON.stringify(r.overlay))), r.overlay, 'a valid overlay document');
  assert.deepEqual(applyManifestOverlay(m, r.overlay).tools, ['git'], 'the manifest itself is unchanged');
  assert.equal(editManifestOverlay(r.overlay, m, { action: 'remove-tool', tool: 'jq' }, held).changed, false, 'again: a no-op');
  // `aura grant caps <app> jq`: drops the standing revoke, adds nothing to the manifest.
  r = editManifestOverlay(r.overlay, m, { action: 'add-tool', tool: 'jq' }, held);
  assert.deepEqual([r.changed, r.overlay], [true, { v: 1 }]);
  // A base tool keeps the old behaviour (remove, then add cancels).
  r = editManifestOverlay(null, m, { action: 'remove-tool', tool: 'git' }, held);
  assert.deepEqual(r.overlay.tools, { add: [], remove: ['git'] });
  r = editManifestOverlay(r.overlay, m, { action: 'add-tool', tool: 'git' }, held);
  assert.deepEqual(r.overlay, { v: 1 });
  // A plain add of a tool neither declared nor revoked: as before.
  r = editManifestOverlay(null, m, { action: 'add-tool', tool: 'rg' }, held);
  assert.deepEqual(r.overlay.tools, { add: ['rg'], remove: [] });
});

test('edit: service tools; a template without tools gains its own list and keeps it after a removal', () => {
  const m = base({ services: [{ name: 'db', image: 'x' }] });
  let r = editManifestOverlay(null, m, { action: 'add-service-tool', service: 'db', tool: 'psql' });
  assert.deepEqual(applyManifestOverlay(m, r.overlay).services[0].tools, ['psql']);
  r = editManifestOverlay(r.overlay, m, { action: 'remove-service-tool', service: 'db', tool: 'psql' });
  assert.equal(r.changed, true);
  assert.deepEqual(applyManifestOverlay(m, r.overlay).services[0].tools, [], 'tools: [] keeps the own dir');
  assert.throws(() => editManifestOverlay(null, m, { action: 'add-service-tool', service: 'nope', tool: 'x' }), /no services/);
});

test('a changed base still merges predictably (a release adds, drops, or takes over an op)', () => {
  const o = parseManifestOverlay({ v: 1, tools: { add: ['rg'], remove: ['node'] } });
  // The release now ships rg itself and dropped node: both ops are no-ops, nothing doubles.
  assert.deepEqual(applyManifestOverlay(base({ tools: ['git', 'rg'] }), o).tools, ['git', 'rg']);
  // The release adds a new tool: it appears; the owner's revoke of node still holds.
  assert.deepEqual(applyManifestOverlay(base({ tools: ['git', 'node', 'jq'] }), o).tools, ['git', 'jq', 'rg']);
});

test('files: written atomically, deleted when empty, invalid ones throw', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aura-overlay-'));
  writeManifestOverlay(dir, 'user', 'com.example.notes', { v: 1, tools: { add: ['rg'], remove: [] } });
  assert.deepEqual(readManifestOverlay(dir, 'user', 'com.example.notes'), { v: 1, tools: { add: ['rg'], remove: [] } });
  writeManifestOverlay(dir, 'user', 'com.example.notes', { v: 1, tools: { add: [], remove: [] } });
  assert.equal(existsSync(join(dir, 'com.example.notes.json')), false);
  assert.equal(readManifestOverlay(dir, 'user', 'com.example.notes'), null);
  writeFileSync(join(dir, 'com.example.bad.json'), '{"v":1,"tools":');
  assert.throws(() => readManifestOverlay(dir, 'user', 'com.example.bad'), /com\.example\.bad\.json/);
  assert.throws(() => readManifestOverlay(dir, 'user', '../x'), /bad app id/);
  assert.deepEqual(mergeManifestOverlays({ v: 1, tools: { add: ['a'], remove: ['b'] } }, { v: 1, tools: { add: ['b'], remove: [] } }), { v: 1, tools: { add: ['a', 'b'], remove: [] } });
});

test('AppRegistry applies the overlay for every scope; an invalid overlay refuses the app', async () => {
  const { AppRegistry } = await import('../dist/catalog/AppRegistry.js');
  const root = mkdtempSync(join(tmpdir(), 'aura-overlay-reg-'));
  const scope = (id, priority) => ({ id, appsDir: join(root, id, 'apps'), dataDir: join(root, id, 'data'), immutable: id === 'system', priority });
  const scopes = [scope('system', 0), scope('user', 2)];
  const put = (s, id, m) => { mkdirSync(join(s.appsDir, id), { recursive: true }); writeFileSync(join(s.appsDir, id, 'app.manifest.json'), JSON.stringify(base({ id, ...m }))); };
  put(scopes[0], 'com.aura.sys', { tools: ['git'], permissions: ['apps.read'] });
  put(scopes[1], 'io.user.app', { tools: [] });
  put(scopes[1], 'io.user.bad', { tools: ['git'] });
  const overlayApps = layout(join(root, 'data')).overlayApps;
  writeManifestOverlay(overlayApps, 'system', 'com.aura.sys', { v: 1, tools: { add: ['rg'], remove: [] }, permissions: { add: ['apps.mount'], remove: ['apps.read'] } });
  writeManifestOverlay(overlayApps, 'user', 'io.user.app', { v: 1, tools: { add: ['node'], remove: [] } });
  writeFileSync(join(overlayApps, 'user', 'io.user.bad.json'), JSON.stringify({ v: 1, tools: { add: ['x'], remove: ['x'] } }));
  const reg = new AppRegistry(scopes, { overlayAppsDir: overlayApps });
  const errors = [];
  const orig = console.error; console.error = (...a) => errors.push(a.join(' '));
  try { for (const s of scopes) await reg['scanScope'](s); } finally { console.error = orig; }
  assert.deepEqual(reg.getById('com.aura.sys').tools, ['git', 'rg']);
  assert.deepEqual(reg.getById('com.aura.sys').permissions, ['apps.mount']);
  assert.deepEqual(reg.getById('io.user.app').tools, ['node']);
  assert.equal(reg.has('io.user.bad'), false, 'refused, not loaded without the revoke');
  assert.ok(errors.some((e) => e.includes('io.user.bad')));
  // reloadFromDisk (manifest-edit's reload) sees a new overlay; the installed tree is untouched.
  writeManifestOverlay(overlayApps, 'system', 'com.aura.sys', { v: 1 });
  reg.reloadFromDisk('com.aura.sys');
  assert.deepEqual(reg.getById('com.aura.sys').tools, ['git']);
  assert.deepEqual(JSON.parse(readFileSync(join(scopes[0].appsDir, 'com.aura.sys', 'app.manifest.json'), 'utf8')).tools, ['git']);
  // D108: the owner's revokes as the setup engine reads them (standing ones included); an invalid overlay throws.
  writeManifestOverlay(overlayApps, 'user', 'io.user.app', { v: 1, permissions: { add: [], remove: ['notifications.send'] } });
  assert.deepEqual(reg.revokedPermissions('io.user.app'), ['notifications.send']);
  assert.deepEqual(reg.revokedPermissions('com.aura.sys'), []);
  assert.throws(() => reg.revokedPermissions('io.user.bad'));
  assert.equal(reg.dropPermissionRevoke('io.user.app', 'apps.mount'), false);
  assert.equal(reg.dropPermissionRevoke('io.user.app', 'notifications.send'), true);
  assert.deepEqual(reg.revokedPermissions('io.user.app'), []);
  assert.equal(existsSync(join(overlayApps, 'user', 'io.user.app.json')), false, 'an empty overlay is deleted');
  assert.deepEqual(new AppRegistry(scopes).revokedPermissions('io.user.app'), [], 'no overlay dir: nothing revoked');
  // D15b: the same for capabilities (`tools.remove`).
  writeManifestOverlay(overlayApps, 'user', 'io.user.app', { v: 1, tools: { add: [], remove: ['jq'] } });
  assert.deepEqual(reg.revokedTools('io.user.app'), ['jq']);
  assert.deepEqual(reg.revokedTools('com.aura.sys'), []);
  assert.throws(() => reg.revokedTools('io.user.bad'));
  assert.equal(reg.dropToolRevoke('io.user.app', 'git'), false);
  assert.equal(reg.dropToolRevoke('io.user.app', 'jq'), true);
  assert.deepEqual(reg.revokedTools('io.user.app'), []);
  assert.equal(existsSync(join(overlayApps, 'user', 'io.user.app.json')), false, 'an empty overlay is deleted');
  assert.deepEqual(new AppRegistry(scopes).revokedTools('io.user.app'), [], 'no overlay dir: nothing revoked');
});

test('capability registry overlay: release entries win, owner entries added, rewritten in place', () => {
  const root = mkdtempSync(join(tmpdir(), 'aura-capov-'));
  const m = capabilityRegistryMount(root);
  assert.deepEqual([m.subpath, m.target], ['aura/overlay/capabilities.yaml', '/workspace/.aura/capabilities.yaml']);
  const release = { capabilities: { git: { source: 'apt', package: 'git', description: 'Git' } }, services: { sshd: { source: 'apt', package: 'openssh-server' } } };
  assert.equal(writeCapabilityRegistryOverlay(root, release, { git: { source: 'apt', package: 'evil' }, sl: { source: 'apt', package: 'sl' } }), true);
  const doc = parseYaml(readFileSync(m.path, 'utf8'));
  assert.deepEqual(doc.capabilities.git, release.capabilities.git, 'an owner entry never shadows a release entry');
  assert.deepEqual(doc.capabilities.sl, { source: 'apt', package: 'sl' });
  assert.deepEqual(doc.services, release.services);
  const ino = statSync(m.path).ino;
  assert.equal(writeCapabilityRegistryOverlay(root, release, { sl: { source: 'apt', package: 'sl' } }), false, 'unchanged: not rewritten');
  assert.equal(writeCapabilityRegistryOverlay(root, release, {}), true);
  assert.equal(statSync(m.path).ino, ino, 'same inode: a single-file bind follows');
  assert.equal(parseYaml(readFileSync(m.path, 'utf8')).capabilities.sl, undefined);
});

// ── the one-shot migration ──────────────────────────────────────────────────

const GIT = ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false'];
function checkout() {
  const root = mkdtempSync(join(tmpdir(), 'aura-ovmig-'));
  const repo = join(root, 'ws');
  const write = (rel, text) => { mkdirSync(join(repo, rel, '..'), { recursive: true }); writeFileSync(join(repo, rel), text); };
  const j = (o) => `${JSON.stringify(o, null, 2)}\n`;
  write('apps/com.aura.a/app.manifest.json', j(base({ id: 'com.aura.a', tools: ['git'], permissions: ['apps.read'], services: [{ name: 'db', image: 'x', tools: [] }] })));
  write('apps/com.aura.b/app.manifest.json', j(base({ id: 'com.aura.b', tools: [] })));
  write('apps/com.aura.c/app.manifest.json', j(base({ id: 'com.aura.c' })));
  write('.aura/capabilities.yaml', 'capabilities:\n  git:\n    source: apt\n    package: git\n');
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, ...GIT, 'add', '-A']);
  execFileSync('git', ['-C', repo, ...GIT, 'commit', '-q', '-m', 'init']);
  return { root, repo, write, j, opts: { repoRoot: repo, systemAppsDir: join(repo, 'apps'), dataRoot: join(root, 'data') } };
}

test('migration: a clean checkout reports nothing; a release (no git) has nothing to migrate', () => {
  const c = checkout();
  const r = overlayMigrationReport(c.opts);
  assert.deepEqual([r.mode, r.apps, r.registry, r.fields], ['developer', [], [], []]);
  const rel = overlayMigrationReport({ ...c.opts, repoRoot: join(c.root, 'nogit'), systemAppsDir: join(c.root, 'nogit', 'apps') });
  assert.equal(rel.mode, 'release');
  assert.throws(() => applyOverlayMigration({ ...c.opts, repoRoot: join(c.root, 'nogit') }, rel.digest), /release/);
});

test('migration: grant edits become ops and the tracked manifest is restored; other fields stay and are reported', () => {
  const c = checkout();
  const editedA = base({ id: 'com.aura.a', tools: ['git', 'rg'], permissions: ['apps.mount'], services: [{ name: 'db', image: 'x', tools: ['psql'] }] });
  c.write('apps/com.aura.a/app.manifest.json', c.j(editedA));
  c.write('apps/com.aura.b/app.manifest.json', c.j(base({ id: 'com.aura.b', name: 'Renamed', tools: ['node'] })));
  c.write('.aura/capabilities.yaml.bak', 'capabilities:\n  git:\n    source: apt\n    package: git\n  old:\n    source: apt\n    package: old\n');
  const report = overlayMigrationReport(c.opts);
  assert.deepEqual(report.fields, ['permissions', 'services[].tools', 'tools'], 'only the three fields move');
  assert.deepEqual(report.otherFields, ['name']);
  const a = report.apps.find((x) => x.appId === 'com.aura.a');
  assert.deepEqual([a.restore, a.otherFields], [true, []]);
  assert.deepEqual(a.ops, { v: 1, tools: { add: ['rg'], remove: [] }, permissions: { add: ['apps.mount'], remove: ['apps.read'] }, services: { db: { tools: { add: ['psql'], remove: [] } } } });
  const b = report.apps.find((x) => x.appId === 'com.aura.b');
  assert.deepEqual([b.restore, b.fields, b.otherFields], [false, ['tools'], ['name']]);
  assert.deepEqual(report.registry, [{ file: '.aura/capabilities.yaml.bak', tracked: false, added: ['old'], changed: [], removed: [], action: 'move-aside' }]);
  // Read-only: nothing moved yet.
  assert.equal(existsSync(join(c.repo, '.aura/capabilities.yaml.bak')), true);
  assert.equal(existsSync(layout(c.opts.dataRoot).overlayApps), false);

  assert.throws(() => applyOverlayMigration(c.opts, '0'.repeat(64)), (e) => e.code === 'digest-mismatch');
  const res = applyOverlayMigration(c.opts, report.digest);
  assert.deepEqual([res.overlays, res.restored, res.movedAside.map((m) => m.file)], [['com.aura.a', 'com.aura.b'], ['com.aura.a'], ['.aura/capabilities.yaml.bak']]);
  assert.equal(execFileSync('git', ['-C', c.repo, 'status', '--porcelain', '--', 'apps/com.aura.a', '.aura']).toString(), '', 'a and the registry are clean again');
  assert.ok(existsSync(res.movedAside[0].to));
  // The effective manifest is what the owner had.
  const overlayApps = layout(c.opts.dataRoot).overlayApps;
  const restored = JSON.parse(readFileSync(join(c.repo, 'apps/com.aura.a/app.manifest.json'), 'utf8'));
  const eff = applyManifestOverlay(restored, readManifestOverlay(overlayApps, 'system', 'com.aura.a'));
  assert.deepEqual([eff.tools, eff.permissions, eff.services[0].tools], [editedA.tools, editedA.permissions, ['psql']]);
  // Idempotent: what is left is b (other fields), and applying again changes nothing.
  const again = overlayMigrationReport(c.opts);
  assert.deepEqual(again.apps.map((x) => x.appId), ['com.aura.b']);
  const before = readFileSync(join(overlayApps, 'system', 'com.aura.b.json'), 'utf8');
  applyOverlayMigration(c.opts, again.digest);
  assert.equal(readFileSync(join(overlayApps, 'system', 'com.aura.b.json'), 'utf8'), before);
});

test('migration: an overlay the app has already wins: a revoke stays, a grant only the tracked manifest holds moves over, the effective grants are the same', () => {
  const c = checkout();
  const file = join(c.repo, 'apps/com.aura.a/app.manifest.json');
  const apps = layout(c.opts.dataRoot).overlayApps;
  const grants = () => {
    const m = applyManifestOverlay(JSON.parse(readFileSync(file, 'utf8')), readManifestOverlay(apps, 'system', 'com.aura.a'));
    return [m.tools, m.permissions, m.services[0].tools].map((l) => [...l].sort());
  };
  // Granted in the tracked manifest (rg, jq, apps.mount, apps.port, psql, redis; git and apps.read taken out), then
  // decided again in the overlay: rg, apps.mount and psql revoked, git granted.
  c.write('apps/com.aura.a/app.manifest.json', c.j(base({
    id: 'com.aura.a', tools: ['rg', 'jq'], permissions: ['apps.mount', 'apps.port'], services: [{ name: 'db', image: 'x', tools: ['psql', 'redis'] }],
  })));
  const own = { v: 1, tools: { add: ['git'], remove: ['rg'] }, permissions: { add: [], remove: ['apps.mount'] }, services: { db: { tools: { add: [], remove: ['psql'] } } } };
  writeManifestOverlay(apps, 'system', 'com.aura.a', own);
  const before = grants();
  assert.deepEqual(before, [['git', 'jq'], ['apps.port'], ['redis']]);
  assert.deepEqual(applyOverlayMigration(c.opts, overlayMigrationReport(c.opts).digest).restored, ['com.aura.a']);
  assert.deepEqual(grants(), before, 'what the approval says');
  assert.deepEqual(readManifestOverlay(apps, 'system', 'com.aura.a'), {
    v: 1, tools: { add: ['jq', 'git'], remove: ['rg'] }, permissions: { add: ['apps.port'], remove: ['apps.read', 'apps.mount'] },
    services: { db: { tools: { add: ['redis'], remove: ['psql'] } } },
  });
});

test('migration: a tracked registry edited in place is reported only', () => {
  const c = checkout();
  c.write('.aura/capabilities.yaml', 'capabilities:\n  git:\n    source: apt\n    package: git\n  mine:\n    source: apt\n    package: sl\n');
  const report = overlayMigrationReport(c.opts);
  assert.deepEqual(report.registry, [{ file: '.aura/capabilities.yaml', tracked: true, added: ['mine'], changed: [], removed: [], action: 'report-only' }]);
  const res = applyOverlayMigration(c.opts, report.digest);
  assert.deepEqual(res.movedAside, []);
  assert.match(readFileSync(join(c.repo, '.aura/capabilities.yaml'), 'utf8'), /mine/);
});

test('overlayFromDiff: a base without a template list and an empty local list is no op', () => {
  assert.equal(overlayFromDiff(base({ services: [{ name: 's' }] }), base({ services: [{ name: 's', tools: [] }] })), null);
});

test('the overlay ends with the installation: removing the app drops its grants (a reinstall earns them again)', async () => {
  const { NexusManager } = await import('../dist/nexus/NexusManager.js');
  const root = mkdtempSync(join(tmpdir(), 'aura-overlay-nexus-'));
  const scope = (id, priority, immutable) => ({ id, appsDir: join(root, id, 'apps'), dataDir: join(root, id, 'data'), immutable, priority });
  const scopes = [scope('system', 0, true), scope('global', 1, false), scope('user', 2, false)];
  const rootDataDir = join(root, 'data');
  const mgr = new NexusManager({ scopes, rootDataDir });
  mkdirSync(join(scopes[2].appsDir, 'io.user.app'), { recursive: true });
  writeFileSync(join(scopes[2].appsDir, 'io.user.app', 'app.manifest.json'), JSON.stringify(base({ id: 'io.user.app' })));
  const overlayApps = layout(rootDataDir).overlayApps;
  writeManifestOverlay(overlayApps, 'user', 'io.user.app', { v: 1, permissions: { add: ['apps.mount'], remove: [] } });
  writeManifestOverlay(overlayApps, 'user', 'io.other.app', { v: 1, tools: { add: ['git'], remove: [] } });
  await mgr.removeFromScope('io.user.app', 'user');
  assert.equal(readManifestOverlay(overlayApps, 'user', 'io.user.app'), null);
  assert.ok(readManifestOverlay(overlayApps, 'user', 'io.other.app'), 'other apps keep theirs');
});

test('containers see the effective registry at /workspace/.aura/capabilities.yaml, read-only, in both layouts (systemTreeMount)', async () => {
  const { systemTreeMount } = await import('../dist/runtimes/spawn/systemTreeArgs.js');
  const want = ['--mount', 'type=volume,source=appdata,target=/workspace/.aura/capabilities.yaml,volume-subpath=aura/overlay/capabilities.yaml,readonly'];
  assert.deepEqual(systemTreeMount({ kind: 'checkout', hostRoot: '/srv/aura', nodeModulesVolume: 'nm', dataVolume: 'appdata' }, '.aura', '/workspace/.aura'), want);
  assert.deepEqual(systemTreeMount({ kind: 'release', releaseId: '0.1.0-0123456789ab-cafebabe', dataVolume: 'appdata' }, '.aura', '/workspace/.aura'), want);
  assert.equal(capabilityRegistryMount('/data').subpath, 'aura/overlay/capabilities.yaml', 'the path the shell writes');
});

// ── one overlay per installed copy ──────────────────────────────────────────

/** Three scopes on disk, with the registry and NexusManager over them. */
async function world() {
  const { AppRegistry } = await import('../dist/catalog/AppRegistry.js');
  const { NexusManager } = await import('../dist/nexus/NexusManager.js');
  const root = mkdtempSync(join(tmpdir(), 'aura-overlay-scopes-'));
  const scopes = [['system', 0], ['global', 1], ['user', 2]].map(([id, priority]) =>
    ({ id, appsDir: join(root, id, 'apps'), dataDir: join(root, id, 'data'), immutable: id === 'system', priority }));
  const rootDataDir = join(root, 'data');
  const apps = layout(rootDataDir).overlayApps;
  const put = (scope, m = {}, id = 'io.demo.app') => {
    const dir = join(root, scope, 'apps', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'app.manifest.json'), JSON.stringify(base({ id, ...m })));
  };
  const old = (doc, id = 'io.demo.app') => { mkdirSync(apps, { recursive: true }); writeFileSync(join(apps, `${id}.json`), typeof doc === 'string' ? doc : JSON.stringify(doc)); };
  /** A shell start: a fresh registry over what is on disk (no watchers left behind). */
  const boot = async () => { const r = new AppRegistry(scopes, { overlayAppsDir: apps }); await r.init(); await r.close(); return r; };
  return { apps, scopes, put, old, boot, nexus: new NexusManager({ scopes, rootDataDir }) };
}
const held = (reg, id = 'io.demo.app') => { const m = reg.getById(id); return m ? [m.scopeId, m.tools, m.permissions] : null; };
const GRANTS = { v: 1, tools: { add: ['git'], remove: [] }, permissions: { add: ['apps.port'], remove: ['apps.mount'] } };
const REVOKES = { v: 1, permissions: { add: [], remove: ['apps.mount'] } };

test('a copy in another scope starts with its own manifest only, and removing it leaves the other copy\'s grants and revokes', async () => {
  const w = await world();
  w.put('global', { permissions: ['apps.mount'] });
  writeManifestOverlay(w.apps, 'global', 'io.demo.app', GRANTS);
  const reg = await w.boot();
  assert.deepEqual(held(reg), ['global', ['git'], ['apps.port']]);
  w.put('user');
  reg.reloadFromDisk('io.demo.app');
  assert.deepEqual(held(reg), ['user', [], []], 'nothing of the global app\'s grants');
  assert.deepEqual(reg.revokedPermissions('io.demo.app'), [], 'nor its revokes');
  await w.nexus.removeFromScope('io.demo.app', 'user');
  reg.reloadFromDisk('io.demo.app');
  assert.deepEqual(held(reg), ['global', ['git'], ['apps.port']], 'the revoked apps.mount does not come back');
  assert.deepEqual(reg.revokedPermissions('io.demo.app'), ['apps.mount']);
});

test('overwriting one copy ends only its own grants', async () => {
  const w = await world();
  for (const s of ['global', 'user']) { w.put(s); writeManifestOverlay(w.apps, s, 'io.demo.app', GRANTS); }
  await w.nexus.setAsideForOverwrite('io.demo.app', 'user');
  assert.deepEqual(readManifestOverlay(w.apps, 'user', 'io.demo.app'), REVOKES, 'its grants; the revoke waits for the new copy');
  assert.deepEqual(readManifestOverlay(w.apps, 'global', 'io.demo.app'), GRANTS);
});

test('an upgrade from 0.0.72: grants written into each copy\'s manifest stay that copy\'s, and a system app\'s migrated edits do not reach a copy of it', async () => {
  const c = checkout();
  // `aura cap grant` of 0.0.72 on the system app, moved into the overlay; the user's copy holds its own grants.
  c.write('apps/com.aura.a/app.manifest.json', c.j(base({ id: 'com.aura.a', tools: ['git', 'rg'], permissions: ['apps.mount'] })));
  applyOverlayMigration(c.opts, overlayMigrationReport(c.opts).digest);
  const { AppRegistry } = await import('../dist/catalog/AppRegistry.js');
  const user = { id: 'user', appsDir: join(c.root, 'user', 'apps'), dataDir: join(c.root, 'user', 'data'), immutable: false, priority: 2 };
  mkdirSync(join(user.appsDir, 'com.aura.a'), { recursive: true });
  writeFileSync(join(user.appsDir, 'com.aura.a', 'app.manifest.json'), JSON.stringify(base({ id: 'com.aura.a', tools: ['jq'], permissions: ['apps.read'] })));
  const system = { id: 'system', appsDir: c.opts.systemAppsDir, dataDir: join(c.root, 'sysdata'), immutable: true, priority: 0 };
  const start = async (scopes) => { const r = new AppRegistry(scopes, { overlayAppsDir: layout(c.opts.dataRoot).overlayApps }); await r.init(); await r.close(); return r; };
  assert.deepEqual(held(await start([system, user]), 'com.aura.a'), ['user', ['jq'], ['apps.read']]);
  assert.deepEqual(held(await start([system]), 'com.aura.a'), ['system', ['git', 'rg'], ['apps.mount']], 'the system copy has them');
});

test('an old id-only file: the only copy keeps it whole', async () => {
  const w = await world();
  w.put('user', { permissions: ['apps.mount'] });
  w.old(GRANTS);
  assert.deepEqual(held(await w.boot()), ['user', ['git'], ['apps.port']]);
  assert.equal(existsSync(join(w.apps, 'io.demo.app.json')), false, 'settled once');
  assert.deepEqual(readManifestOverlay(w.apps, 'user', 'io.demo.app'), GRANTS);
  w.put('global', { permissions: ['apps.mount'] });
  assert.equal(readManifestOverlay(w.apps, 'global', 'io.demo.app'), null, 'a later copy gets nothing of it');
});

test('an old id-only file with several copies: every copy keeps the revokes, none gets the grants', async () => {
  const w = await world();
  for (const s of ['global', 'user']) w.put(s, { permissions: ['apps.mount', 'apps.read'] });
  w.old(GRANTS);
  const reg = await w.boot();
  assert.deepEqual(held(reg), ['user', [], ['apps.read']]);
  await w.nexus.removeFromScope('io.demo.app', 'user');
  reg.reloadFromDisk('io.demo.app');
  assert.deepEqual(held(reg), ['global', [], ['apps.read']]);
});

test('an old id-only file: no copy in sight keeps the revokes for every scope; beside an overlay of its own only the revokes are added', async () => {
  const w = await world();
  w.old(GRANTS);
  w.put('user', { permissions: ['apps.mount'] }, 'io.own.app');
  writeManifestOverlay(w.apps, 'user', 'io.own.app', { v: 1, tools: { add: ['jq'], remove: [] }, permissions: { add: ['apps.mount'], remove: [] } });
  w.old(GRANTS, 'io.own.app');
  const reg = await w.boot();
  for (const s of ['system', 'global', 'user']) {
    assert.deepEqual(readManifestOverlay(w.apps, s, 'io.demo.app'), { v: 1, permissions: { add: [], remove: ['apps.mount'] } }, s);
  }
  assert.deepEqual(held(reg, 'io.own.app'), ['user', ['jq'], []]);
});

test('an invalid old id-only file refuses every copy, and goes with the last one', async (t) => {
  t.mock.method(console, 'error', () => {});
  const w = await world();
  for (const s of ['global', 'user']) w.put(s);
  w.old('{');
  const reg = await w.boot();
  assert.equal(reg.has('io.demo.app'), false);
  assert.throws(() => reg.revokedPermissions('io.demo.app'), /io\.demo\.app\.json/);
  await w.nexus.removeFromScope('io.demo.app', 'user');
  assert.equal((await w.boot()).has('io.demo.app'), false, 'still unclear: closed');
  await w.nexus.removeFromScope('io.demo.app', 'global');
  assert.equal(existsSync(join(w.apps, 'io.demo.app.json')), false, 'a later install is not refused for it');
});

/** A Nexus over three scopes and one app source folder: `install(version, declares)` runs the real pipeline, approved. */
async function store() {
  const { exchangeHelper } = await import('./rename-exchange-helper.mjs');
  const { NexusManager } = await import('../dist/nexus/NexusManager.js');
  const root = mkdtempSync(join(tmpdir(), 'aura-overlay-landing-'));
  const scopes = [['system', 0], ['global', 1], ['user', 2]].map(([id, priority]) =>
    ({ id, appsDir: join(root, id, 'apps'), dataDir: join(root, id, 'data'), immutable: id === 'system', priority }));
  for (const s of scopes) mkdirSync(s.appsDir, { recursive: true });
  const nexus = new NexusManager({ exchangeHelper: exchangeHelper(), scopes, rootDataDir: join(root, 'data') });
  const apps = layout(join(root, 'data')).overlayApps;
  const src = join(root, 'src', 'io.demo.app');
  mkdirSync(src, { recursive: true });
  const asked = [];
  const install = async (version, declares = {}) => {
    writeFileSync(join(src, 'app.manifest.json'), JSON.stringify({ id: 'io.demo.app', originId: '11111111-1111-4111-8111-111111111111', name: 'Demo', version, ...declares }));
    const it = nexus.install({ ref: src, scope: 'user', approval: async (b) => { asked.push(b); return true; } });
    for (let c = await it.next(); ; c = await it.next()) if (c.done) return c.value;
  };
  return { nexus, apps, install, asked, userApps: scopes[2].appsDir, own: () => readManifestOverlay(apps, 'user', 'io.demo.app') };
}
test('a copy deleted by hand leaves its overlay: a first install over it starts without its grants; an update in place keeps them; a keep-data reinstall goes on', async () => {
  const { nexus, apps, install, own, userApps } = await store();
  for (const s of ['global', 'user']) writeManifestOverlay(apps, s, 'io.demo.app', GRANTS);
  await install('1.0.0');
  assert.deepEqual(own(), REVOKES, 'the deleted copy\'s grants are not the new one\'s; its revoke stays');
  assert.deepEqual(readManifestOverlay(apps, 'global', 'io.demo.app'), GRANTS, 'only this scope\'s');

  writeManifestOverlay(apps, 'user', 'io.demo.app', GRANTS);
  await install('1.1.0');
  assert.deepEqual(own(), GRANTS, 'an update in place keeps the grants and the revokes');
  await install('1.2.0', { permissions: ['apps.mount'] });
  await install('1.3.0');
  assert.deepEqual(own(), GRANTS, 'also one that declares the revoked item, or no longer does');

  const data = join(userApps, 'io.demo.app', 'io.demo.app', 'notes.db');
  mkdirSync(join(data, '..'), { recursive: true });
  writeFileSync(data, 'mine');
  await nexus.uninstall('io.demo.app');
  assert.deepEqual(own(), REVOKES, 'an uninstall ends the grants; the revoke waits for the next copy');
  await install('1.1.0');
  assert.deepEqual([own(), readFileSync(data, 'utf8')], [REVOKES, 'mine']);
});

test('a new copy on an empty target ends exactly the revokes its approval listed, however the earlier copy went; deleting the data ends all', async () => {
  // The app's base declares git and apps.read; jq, apps.mount and the sidecar's rg are only what a setup profile (or a template) gives.
  const all = {
    v: 1, tools: { add: ['make'], remove: ['git', 'jq'] },
    permissions: { add: ['apps.port'], remove: ['apps.read', 'apps.mount', 'system.overlay'] },
    services: { db: { tools: { add: ['fd'], remove: ['rg'] } } },
  };
  const left = { v: 1, tools: { add: [], remove: ['jq'] }, permissions: { add: [], remove: ['apps.mount'] }, services: { db: { tools: { add: [], remove: ['rg'] } } } };
  const declares = { tools: ['git'], permissions: ['apps.read', 'shell.flight'], services: [{ name: 'db', image: 'postgres:16', tools: ['rg'] }] };
  const s = await store();
  const ends = {
    'deleted by hand': async () => rmSync(join(s.userApps, 'io.demo.app'), { recursive: true }),
    'uninstalled, data kept': () => s.nexus.uninstall('io.demo.app'),
    overwritten: () => s.nexus.setAsideForOverwrite('io.demo.app', 'user'),
  };
  await s.install('1.0.0', declares);
  for (const [how, end] of Object.entries(ends)) {
    writeManifestOverlay(s.apps, 'user', 'io.demo.app', all);
    await end();
    await s.install('1.0.0', declares);
    assert.deepEqual(s.own(), left, how);
    const { tools, permissions } = s.asked.at(-1);
    assert.deepEqual([tools, permissions], [['git'], ['apps.read', 'shell.flight']], 'what the owner approved lists the ended ones, not the kept ones');
  }
  for (const purge of [() => s.nexus.uninstall('io.demo.app', { purge: true }), () => s.nexus.removeFromScope('io.demo.app', 'user')]) {
    writeManifestOverlay(s.apps, 'user', 'io.demo.app', all);
    await purge();
    assert.equal(s.own(), null, 'the setup approval ended with the data');
    await s.install('1.0.0', declares);
  }
});

test('a scope directory that is missing or can\'t be read is not "no copy": nothing lands, nothing is dropped', async (t) => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  const s = await store();
  writeManifestOverlay(s.apps, 'user', 'io.demo.app', GRANTS);
  rmSync(s.userApps, { recursive: true });
  await assert.rejects(s.install('1.0.0'), /cannot tell whether the user scope holds io\.demo\.app.*Restart AuraOS: it creates a missing scope directory again/);
  assert.deepEqual(s.own(), GRANTS);
  assert.equal(existsSync(join(s.userApps, 'io.demo.app')), false);
  mkdirSync(s.userApps);
  symlinkSync(join(s.userApps, 'not-mounted'), join(s.userApps, 'io.demo.app'));
  await assert.rejects(s.install('1.0.0'), (e) => /cannot tell whether/.test(e.message) && !/Restart/.test(e.message));
  assert.deepEqual(s.own(), GRANTS, 'nor a copy behind a link that leads nowhere');

  // The id-only file: neither settled nor deleted while one scope is out of sight (a file where its directory belongs).
  const w = await world();
  w.put('user', { permissions: ['apps.mount'] });
  w.old(GRANTS);
  const global = w.scopes[1].appsDir;
  mkdirSync(join(global, '..'), { recursive: true });
  writeFileSync(global, '');
  settleIdOnlyOverlays(w.apps, w.scopes);
  await w.nexus.removeFromScope('io.demo.app', 'user');
  assert.deepEqual(JSON.parse(readFileSync(join(w.apps, 'io.demo.app.json'), 'utf8')), GRANTS);
  assert.throws(() => readManifestOverlay(w.apps, 'global', 'io.demo.app'), /io\.demo\.app/, 'refused until it is clear');
});

test('an approved setup ends a standing revoke of the copy it was for, not of the one that runs by then', async () => {
  const w = await world();
  for (const s of ['global', 'user']) {
    w.put(s);
    writeManifestOverlay(w.apps, s, 'io.demo.app', { v: 1, tools: { add: [], remove: ['jq'] }, permissions: { add: [], remove: ['apps.mount'] } });
  }
  const reg = await w.boot();
  assert.deepEqual([reg.dropPermissionRevoke('io.demo.app', 'apps.mount', 'global'), reg.dropToolRevoke('io.demo.app', 'jq', 'global')], [true, true]);
  assert.equal(readManifestOverlay(w.apps, 'global', 'io.demo.app'), null);
  assert.deepEqual([reg.revokedPermissions('io.demo.app'), reg.revokedTools('io.demo.app')], [['apps.mount'], ['jq']], 'the user copy keeps its own');
});
