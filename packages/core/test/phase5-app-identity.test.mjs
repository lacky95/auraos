// Phase 5 stream A (P5-3): non-root app processes. The runAs record and its
// flip, the identity provider (no root fallback), the spawn identity args and
// passwd files, the sidecar policy, the ownership rows and their race-safe
// apply, the start shell's non-root refusal, the builder provisioning shell,
// adoption, the privilege review and the D64 entry.
//
// Run via: node tools/run-tests.mjs --only=core

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
// The composition root (system/compose.ts, Phase 6 K) wires the service accessors when the barrel loads.
import '../dist/index.js';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KvServer, createRedis } from '@aura/kv-store';
import { createAppHostRegistry } from '../dist/app-hosts/AppHostRegistry.js';
import { AppHostLifecycle } from '../dist/app-hosts/lifecycle.js';
import { LinuxIdentityStore } from '../dist/identity/LinuxIdentityStore.js';
import { appIdentityProvider } from '../dist/identity/appIdentityProvider.js';
import { appOwnershipSpecs, applyAppOwnership, DEV_CACHE_DIRS } from '../dist/identity/appOwnership.js';
import { buildOwnershipReport } from '../dist/identity/ownershipReport.js';
import { APP_MIGRATION, buildPrivilegeReview, manifestPrivilegeNeeds } from '../dist/identity/privilegeReview.js';
import { newInstallationRunAs } from '../dist/identity/types.js';
import {
  containerIdentityArgs, identityFilesSubpath, inheritHomeUser, isRootInstallation, renderIdentityFiles, SidecarHomeError, sidecarIdentityArgs,
  verifiedNonRootUser, writeIdentityFiles,
} from '../dist/runtimes/spawn/identityArgs.js';
import {
  ASTRO_START_SHELL, BUILDER_CACHE_PATH, RAW_START_SHELL, builderProvisionEnv, builderProvisionShell, PROVISION_BEGIN,
} from '../dist/builds/provisioning.js';
import { adoptedIdentity } from '../dist/app-manager/LifecycleEngine.js';
import { composeAppManager } from '../dist/system/compose.js';
import { securityOption } from '../dist/security/options.js';

const TMP = mkdtempSync(join(tmpdir(), 'aura-p5a-'));
const server = new KvServer();
let redis;
const r = () => redis;
const isRoot = process.getuid?.() === 0;

before(async () => {
  redis = createRedis(await server.start({ dataDir: join(TMP, 'kv') }));
});
after(async () => {
  redis?.disconnect();
  await server.stop();
  rmSync(TMP, { recursive: true, force: true });
});
beforeEach(async () => { await redis.flushdb(); });

const SRC = { kind: 'oci', ref: 'reg.example/apps/notes:1.0.0' };
const APP = { uid: 200_007, gid: 200_007, range: 'app' };

// ── the installation record ─────────────────────────────────────────────────

test('runAs: new installations start as app, built-in ones as their shipped declaration (none: no runAs, never root); old records have none', async () => {
  assert.equal(newInstallationRunAs('global'), 'app');
  assert.equal(newInstallationRunAs('user'), 'app');
  assert.equal(newInstallationRunAs('system'), undefined, 'D117 R4 (owner 2026-12-02 §1): no implicit root');
  assert.equal(newInstallationRunAs('system', 'root'), 'root');
  const reg = createAppHostRegistry(r);
  const life = new AppHostLifecycle(reg);
  const g = (await life.sync({ appId: 'org.a.notes', originId: null, scope: 'global', source: SRC, systemIdentity: 'root' })).installation;
  const s = (await life.sync({ appId: 'com.aura.counter', originId: null, scope: 'system', source: { kind: 'system', ref: 'com.aura.counter' }, systemIdentity: 'root' })).installation;
  const u = (await life.sync({ appId: 'com.aura.undeclared', originId: null, scope: 'system', source: { kind: 'system', ref: 'com.aura.undeclared' } })).installation;
  assert.equal(g.runAs, 'app', 'a declaration never reaches another scope');
  assert.equal(s.runAs, 'root');
  assert.equal(u.runAs, undefined, 'an undeclared built-in app is recorded without a runAs (its start is refused)');
  const old = await reg.createInstallation({ appId: 'org.a.old', originId: null, scope: 'global', source: SRC });
  assert.equal(old.runAs, undefined, 'a record written without it (before 5-apps) stays without it');
  // An update of the same installation keeps its runAs.
  const updated = await reg.updateInstallation(g.installationId, { source: { ...SRC, ref: 'reg.example/apps/notes:2.0.0' } });
  assert.equal(updated.runAs, 'app');
});

test('setRunAs: the owner flip, compare-and-set, and the per-app rollback', async () => {
  const reg = createAppHostRegistry(r);
  const inst = await reg.createInstallation({ appId: 'org.a.flip', originId: null, scope: 'global', source: SRC });
  const up = await reg.setRunAs(inst.installationId, 'app', 'root');
  assert.equal(up.ok, true);
  assert.equal((await reg.getInstallation(inst.installationId)).runAs, 'app');
  assert.equal((await reg.setRunAs(inst.installationId, 'root', 'root')).ok, false, 'a stale decision is refused, not applied');
  assert.equal((await reg.getInstallation(inst.installationId)).runAs, 'app');
  assert.equal((await reg.setRunAs(inst.installationId, 'root', 'app')).ok, true, 'rollback of one app is a flip back');
  assert.equal((await reg.getInstallation(inst.installationId)).runAs, 'root');
  await assert.rejects(reg.setRunAs(inst.installationId, 'admin'), /invalid runAs/);
  assert.deepEqual(await reg.setRunAs('no-such-installation', 'app'), { ok: false, installation: null });
});

test('D117.8 setTypeReview: owner-set installation field, off = absent, an invalid stored value is rewritten', async () => {
  const reg = createAppHostRegistry(r);
  const inst = await reg.createInstallation({ appId: 'org.a.review', originId: null, scope: 'global', source: SRC });
  assert.equal(inst.typeReview, undefined, 'default off');
  assert.equal((await reg.setTypeReview(inst.installationId, true)).ok, true);
  assert.equal((await reg.getInstallation(inst.installationId)).typeReview, true);
  assert.equal((await reg.getInstallation(inst.installationId)).runAs, inst.runAs, 'nothing else changes');
  assert.equal((await reg.setTypeReview(inst.installationId, false)).ok, true);
  assert.equal('typeReview' in (await reg.getInstallation(inst.installationId)), false);
  await assert.rejects(reg.setTypeReview(inst.installationId, 'on'), /invalid type-review/);
  assert.deepEqual(await reg.setTypeReview('no-such-installation', true), { ok: false, installation: null });
});

test('run-as migration record: marked before the change (CAS, one at a time), cleared with the flip, which names its journal', async () => {
  const reg = createAppHostRegistry(r);
  const inst = await reg.createInstallation({ appId: 'org.a.migrate', originId: null, scope: 'global', source: SRC });
  const id = inst.installationId;
  const m = { to: 'app', digest: 'a'.repeat(64), journal: '2026-11-27T10-00-00-000Z-aaaaaaaaaaaa.ndjson', startedAt: 1 };
  await assert.rejects(reg.setRunAsMigration(id, 'root', { ...m, journal: '../x' }), /invalid run-as migration/);
  assert.equal((await reg.setRunAsMigration(id, 'app', m)).ok, false, 'from the runAs it is not: refused');
  assert.equal((await reg.setRunAsMigration(id, 'root', m)).ok, true);
  assert.deepEqual((await reg.getInstallation(id)).runAsMigration, m);
  assert.equal((await reg.setRunAsMigration(id, 'root', { ...m, digest: 'b'.repeat(64) })).ok, false, 'one migration at a time');
  // A plain flip (not the migration's) keeps the marker; the migration's flip ends it.
  const flipped = await reg.setRunAs(id, 'app', 'root', undefined, { journal: m.journal });
  assert.equal(flipped.ok, true);
  const rec = await reg.getInstallation(id);
  assert.deepEqual([rec.runAs, rec.runAsMigration, rec.runAsJournal], ['app', undefined, m.journal]);
  // Cleared without a flip (a restored failure or recovery).
  assert.equal((await reg.setRunAsMigration(id, 'app', { ...m, to: 'root' })).ok, true);
  assert.equal((await reg.setRunAsMigration(id, 'app', null)).ok, true);
  const back = await reg.getInstallation(id);
  assert.deepEqual([back.runAs, back.runAsMigration, back.runAsJournal], ['app', undefined, m.journal], 'the journal stays for the flip back');
});

test('an install that approves a root request flips only a new record; an app-uid installation keeps runAs app (its data moves with the migration)', async () => {
  const reg = createAppHostRegistry(r);
  const life = new AppHostLifecycle(reg);
  const approval = { runAs: 'root', digest: `sha256:${'c'.repeat(64)}`, approvedAt: 1, via: 'nexus.install' };
  const a = (await life.sync({ appId: 'org.a.rq1', originId: null, scope: 'global', source: SRC })).installation;
  assert.equal(a.runAs, 'app');
  await assert.rejects(life.approveExecution('org.a.rq1', 'global', approval), /run-as migration/);
  assert.equal((await reg.getInstallation(a.installationId)).runAs, 'app');
  const fresh = await life.approveExecution('org.a.rq1', 'global', approval, { newRecord: true });
  assert.deepEqual([fresh.runAs, fresh.execution.digest], ['root', approval.digest]);
});

// ── the identity provider: no root fallback ─────────────────────────────────

test('identity provider: root stays root; app gets its registry uid; failures never fall back to root', async () => {
  const store = new LinuxIdentityStore({ redis: r, hwmFile: join(mkdtempSync(join(TMP, 'hwm-')), 'hwm.json') });
  const p = appIdentityProvider(async () => store);
  assert.deepEqual(await p.identityFor({ appId: 'org.a.x', installationId: 'i-1' }), { uid: 0, gid: 0, range: 'root' });
  assert.deepEqual(await p.identityFor({ appId: 'org.a.x', installationId: 'i-1', runAs: 'root' }), { uid: 0, gid: 0, range: 'root' });
  const a = await p.identityFor({ appId: 'org.a.x', installationId: 'i-1', runAs: 'app' });
  assert.equal(a.range, 'app');
  assert.ok(a.uid >= 200_000 && a.uid <= 299_999 && a.gid === a.uid);
  assert.deepEqual(await p.identityFor({ appId: 'org.a.x', installationId: 'i-1', runAs: 'app' }), a, 'stable per installation');
  const b = await p.identityFor({ appId: 'org.a.x', installationId: 'i-2', runAs: 'app' });
  assert.notEqual(b.uid, a.uid, 'two installations of one app never share a uid');
  await assert.rejects(p.identityFor({ appId: 'org.a.x', installationId: null, runAs: 'app' }), /no root fallback/);
  const broken = appIdentityProvider(async () => ({ ensureApp: async () => { throw new Error('valkey down'); } }));
  await assert.rejects(broken.identityFor({ appId: 'org.a.x', installationId: 'i-1', runAs: 'app' }), /no root fallback/);
  await store.retire('app', 'i-1');
  await assert.rejects(p.identityFor({ appId: 'org.a.x', installationId: 'i-1', runAs: 'app' }), /retired/);
});

test('spawnContext: an app identity on a runtime without an enforced identity is refused (capability-missing)', async () => {
  const dataDir = mkdtempSync(join(TMP, 'mgr-'));
  const ident = { identityFor: async (req) => (req.runAs === 'app' ? { ...APP } : { uid: 0, gid: 0, range: 'root' }) };
  const homes = { resolve: async () => ({ kind: 'app-global', hostPath: '/h', volumeSubpath: 'h', logicalPath: '/home/aura', uid: 0, gid: 0, mode: 0o700 }) };
  const mgr = composeAppManager({ appsDir: join(dataDir, 'apps'), dataDir, baseRootfs: dataDir, toolchainDir: join(dataDir, 'tc'), identities: ident, homes });
  const manifest = { id: 'org.a.x', environmentScope: 'global' };
  const ctx = (identity, runAs) => mgr.lifecycle['spawnContext']('org.a.x', 'org.a.x', {
    manifest, runtime: { runtime: 'proot', capabilities: { identity } }, installation: { installationId: 'i-1', runAs },
  });
  await assert.rejects(ctx('none', 'app'), (e) => e.code === 'capability-missing' && /no root fallback/.test(e.message));
  assert.equal((await ctx('none', 'root')).identity.range, 'root', 'root on PRoot: unchanged');
  assert.deepEqual((await ctx('enforced', 'app')).identity, APP);
  // The installation record can't be read: no start (its runAs is unknown).
  mgr.registry.getScopeId = () => 'global';
  const svc = (await import('../dist/app-hosts/services.js')).getAppHostServices();
  const saved = svc.registry;
  svc.registry = { findInstallation: async () => { throw new Error('ECONNREFUSED'); } };
  try {
    await assert.rejects(mgr.installationRunAs('org.a.x'), /can't be read/);
  } finally { svc.registry = saved; }
});

// ── spawn args and identity files ───────────────────────────────────────────

test('container identity args: nothing for root; --user, cap-drop ALL, no-new-privileges and passwd for an app', () => {
  assert.deepEqual(containerIdentityArgs(undefined), []);
  assert.deepEqual(containerIdentityArgs({ uid: 0, gid: 0, range: 'root' }), []);
  assert.throws(() => containerIdentityArgs(APP), /identity files/);
  const a = containerIdentityArgs(APP, { appDataVolume: 'vol', instanceId: 'org.a.x-2' });
  assert.deepEqual(a.slice(0, 6), ['--user', '200007:200007', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']);
  assert.ok(a.includes('type=volume,source=vol,target=/etc/passwd,volume-subpath=aura/runtime/org.a.x-2/identity/passwd,readonly,volume-nocopy'));
  assert.ok(a.includes('type=volume,source=vol,target=/etc/group,volume-subpath=aura/runtime/org.a.x-2/identity/group,readonly,volume-nocopy'));
  assert.ok(!a.includes('--group-add'), 'no supplementary groups');
  assert.ok(!a.some((x) => /^--cap-add/.test(x)), 'no capability added back');
});

test('identity file mounts never ask Docker to copy image content into a file subpath (Engine < 29.5, moby#52546)', () => {
  // Live 2026-11-30 (Engine 29.1.3): every uid-1000 Terminal spawn failed with
  // "open /var/lib/docker/tmp/safe-mountNNN: not a directory": the passwd/group
  // file subpaths over the image's existing files went through volume copy-up.
  const session = { uid: 1000, gid: 1000, range: 'owner', userId: 'default', account: 'lukas' };
  const sets = [
    containerIdentityArgs(APP, { appDataVolume: 'vol', instanceId: 'org.a.x-2' }),
    containerIdentityArgs(session, { appDataVolume: 'vol', instanceId: 'com.aura.terminal-9' }),
    sidecarIdentityArgs({ image: 'aura-base', inheritHome: true }, APP, { appDataVolume: 'vol', instanceId: 'org.b.board', baseImage: 'aura-base' }),
  ];
  for (const a of sets) {
    const files = a.filter((x) => /target=\/etc\/(passwd|group),/.test(x));
    assert.equal(files.length, 2, 'passwd and group');
    for (const m of files) {
      const opts = m.split(',');
      assert.ok(opts.includes('type=volume') && opts.some((o) => o.startsWith('volume-subpath=')), m);
      assert.ok(opts.includes('readonly'), `read-only: ${m}`);
      assert.ok(opts.includes('volume-nocopy'), `no copy-up into a file subpath: ${m}`);
    }
  }
});

test('identity files: deterministic, the app account with pw_dir /home/aura, written read-only', () => {
  const f = renderIdentityFiles(APP, '3f1c2e7a-0000-4000-8000-000000000001');
  assert.deepEqual(renderIdentityFiles(APP, '3f1c2e7a-0000-4000-8000-000000000001'), f);
  assert.match(f.passwd, /^app-3f1c2e7a0000:x:200007:200007:AuraOS app:\/home\/aura:\/bin\/bash$/m);
  assert.match(f.passwd, /^root:x:0:0:/m);
  assert.match(f.group, /^app-3f1c2e7a0000:x:200007:$/m);
  const dir = mkdtempSync(join(TMP, 'idf-'));
  const out = writeIdentityFiles(dir, 'org.a.x', APP, '3f1c2e7a-0000-4000-8000-000000000001');
  assert.equal(out, join(dir, identityFilesSubpath('org.a.x')));
  assert.equal(readFileSync(join(out, 'passwd'), 'utf-8'), f.passwd);
  assert.equal(statSync(join(out, 'passwd')).mode & 0o777, 0o644);
});

test('sidecars keep their image user; every inheritHome sidecar runs as its app, whatever the image (B12)', () => {
  const opts = { appDataVolume: 'vol', instanceId: 'org.b.board', baseImage: 'aura-base' };
  const NO_PRIV = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
  assert.deepEqual(sidecarIdentityArgs({ image: 'trilium', inheritHome: false }, APP, opts), [], 'foreign image without the home');
  assert.deepEqual(sidecarIdentityArgs({ image: 'canvas', inheritHome: false, user: '0:0' }, APP, opts), [], 'explicit user wins without the home');
  assert.deepEqual(sidecarIdentityArgs({ image: 'aura-base', inheritHome: false }, APP, opts), [], 'aura-base without the home');
  // B12b: a root installation's home sidecar runs only as a verified non-root user, never with capabilities.
  assert.deepEqual(sidecarIdentityArgs({ image: 'aura-base', inheritHome: true }, { uid: 0, gid: 0, range: 'root' }, { ...opts, rootHomeUser: '1000:1000' }),
    ['--user', '1000:1000', ...NO_PRIV], 'root parent, verified user pinned');
  assert.deepEqual(sidecarIdentityArgs({ image: 'ghcr.io/x/webui:1', inheritHome: true }, undefined, { ...opts, rootHomeUser: '1000' }),
    ['--user', '1000', ...NO_PRIV], 'root parent, foreign image');
  // Never the image's root: no verified user (or root, or a name) fails closed.
  for (const rootHomeUser of [undefined, '', '0', '0:0', 'node', '1000:0']) {
    assert.throws(() => sidecarIdentityArgs({ image: 'aura-base', inheritHome: true }, undefined, { ...opts, ...(rootHomeUser !== undefined ? { rootHomeUser } : {}) }),
      /verified non-root user/, `root parent, rootHomeUser ${JSON.stringify(rootHomeUser)}`);
  }
  const s = sidecarIdentityArgs({ image: 'aura-base', inheritHome: true }, APP, opts);
  assert.deepEqual(s.slice(0, 6), ['--user', '200007:200007', ...NO_PRIV]);
  assert.ok(s.some((a) => a.includes('target=/etc/passwd')), 'aura-base: the identity files');
  // B12: a foreign image with the home runs as the app too (its own /etc/passwd stays).
  assert.deepEqual(sidecarIdentityArgs({ image: 'ghcr.io/x/webui:1', inheritHome: true }, APP, opts), ['--user', '200007:200007', ...NO_PRIV]);
  assert.equal(inheritHomeUser(APP), '200007:200007');
  assert.equal(inheritHomeUser({ uid: 0, gid: 0, range: 'root' }), null);
});

test('B12b: a root installation, a verifiably non-root user, the home sidecar refusals (owner decision 7)', () => {
  assert.equal(isRootInstallation(undefined), true);
  assert.equal(isRootInstallation({ uid: 0, gid: 0, range: 'root' }), true);
  assert.equal(isRootInstallation({ uid: 0, gid: 0, range: 'root', approvedRoot: true }), false, 'an approved root request is the app\'s identity');
  assert.equal(isRootInstallation(APP), false);
  // (a) numeric and non-root only: a name is resolved inside the container, so never assumed.
  for (const [user, want] of [['1000', '1000'], ['1000:1000', '1000:1000'], [' 1000:2000 ', '1000:2000'], ['0', null], ['0:0', null],
    ['1000:0', null], ['0:1000', null], ['', null], [undefined, null], ['node', null], ['root', null], ['1000:node', null], ['-1', null], ['99999999999', null]]) {
    assert.equal(verifiedNonRootUser(user), want, JSON.stringify(user));
  }
  const na = SidecarHomeError.notAuthorized('org.b.board', 'supervisor');
  assert.equal(na.status, 403);
  assert.deepEqual([na.body.error, na.body.category, na.body.permission], ['sidecar-home-not-authorized', 'missing-permission', 'home.inherit.sidecar:supervisor']);
  assert.match(na.body.hint, /aura admin apps run-as org\.b\.board app.*aura admin grant org\.b\.board home\.inherit\.sidecar:supervisor/);
  const ru = SidecarHomeError.rootUser('org.b.board', 'supervisor', 'aura-base', '');
  assert.deepEqual([ru.status, ru.body.error, ru.body.manifestField], [409, 'sidecar-home-root-user', 'services[supervisor].user']);
  assert.match(ru.message, /empty \(root\)/);
  const esc = SidecarHomeError.escalation('org.b.board', 'supervisor', 'container', 'no nosuid');
  assert.deepEqual([esc.status, esc.body.error, esc.body.category, esc.body.missing], [409, 'sidecar-home-escalation', 'unsupported-feature', ['nosuidHomeMount']]);
});

test('adoption keeps the latched identity from Config.User (D77)', () => {
  assert.deepEqual(adoptedIdentity(undefined), { runAs: 'root', uid: 0, gid: 0 });
  assert.deepEqual(adoptedIdentity(''), { runAs: 'root', uid: 0, gid: 0 });
  // 5-main item 3: only an approved root request sets an explicit --user 0:0 (no capabilities).
  assert.deepEqual(adoptedIdentity('0:0'), { runAs: 'root', uid: 0, gid: 0, approvedRoot: true });
  assert.deepEqual(adoptedIdentity('200007:200007'), { runAs: 'app', uid: 200007, gid: 200007 });
  assert.deepEqual(adoptedIdentity('200008'), { runAs: 'app', uid: 200008, gid: 200008 });
});

// ── ownership rows and apply ────────────────────────────────────────────────

function layout() {
  const root = mkdtempSync(join(TMP, 'own-'));
  const appDir = join(root, 'apps', 'org.a.x');        // the source tree (global/user scope)
  mkdirSync(join(appDir, 'src'), { recursive: true });
  mkdirSync(join(appDir, 'node_modules', 'astro'), { recursive: true });
  writeFileSync(join(appDir, 'src', 'index.astro'), 'x');
  const inst = join(appDir, 'org.a.x');                 // the instance data dir, inside the source
  mkdirSync(join(inst, 'db', 'deep'), { recursive: true });
  writeFileSync(join(inst, 'db', 'deep', 'a.sqlite'), 'data');
  mkdirSync(join(appDir, 'org.a.x-2'));
  return { root, appDir, inst };
}

test('ownership rows: the instance dirs and, for astro dev, the caches; the same rows feed the report', async () => {
  const { appDir } = layout();
  const base = { appId: 'org.a.x', installationId: 'i-1', appDataRoot: appDir, appDir, identity: APP };
  const prod = appOwnershipSpecs({ ...base, devServed: false });
  assert.deepEqual(prod.map((x) => [x.kind, x.path]), [['app-data', join(appDir, 'org.a.x')], ['app-data', join(appDir, 'org.a.x-2')]]);
  assert.ok(prod.every((x) => x.section === 'plannedAppPaths' && x.recursive && x.to.uid === APP.uid));
  assert.ok(!prod.some((x) => x.path === appDir), 'never the source tree itself');
  const dev = appOwnershipSpecs({ ...base, devServed: true });
  assert.deepEqual(dev.filter((x) => x.kind === 'dev-cache').map((x) => x.path), DEV_CACHE_DIRS.map((d) => join(appDir, d)));
  assert.equal(appOwnershipSpecs({ ...base, devServed: false, instanceDirs: ['org.a.x-2', 'other'] }).length, 1, 'only instance dirs of this app');
  const notYet = appOwnershipSpecs({ ...base, devServed: false, identity: null });
  assert.ok(notYet.every((x) => x.to === null));
  const report = await buildOwnershipReport(dev, { refuseRoots: ['/'] });
  assert.equal(report.plannedAppPaths.length, dev.length);
});

test('apply: the instance tree and the caches go to the app uid; the source stays root; idempotent', { skip: !isRoot && 'needs root (chown)' }, () => {
  const { appDir, inst } = layout();
  const rows = appOwnershipSpecs({ appId: 'org.a.x', installationId: 'i-1', appDataRoot: appDir, instanceDirs: ['org.a.x'], appDir, devServed: true, identity: APP });
  const res = applyAppOwnership(rows, APP);
  for (const p of [inst, join(inst, 'db'), join(inst, 'db', 'deep'), join(inst, 'db', 'deep', 'a.sqlite')]) {
    assert.equal(lstatSync(p).uid, APP.uid, p);
  }
  for (const d of DEV_CACHE_DIRS) {
    const st = lstatSync(join(appDir, d));
    assert.ok(st.isDirectory() && st.uid === APP.uid && (st.mode & 0o777) === 0o700, d);
  }
  assert.equal(res.created.length, DEV_CACHE_DIRS.length);
  for (const p of [appDir, join(appDir, 'src'), join(appDir, 'src', 'index.astro'), join(appDir, 'node_modules'), join(appDir, 'node_modules', 'astro'), join(appDir, 'org.a.x-2')]) {
    assert.equal(lstatSync(p).uid, 0, `untouched: ${p}`);
  }
  assert.equal(applyAppOwnership(rows, APP).changed, 0, 'a second apply changes nothing');
  // Root wrote into the app's tree later (a rollback period): the next apply hands it over, inside app-owned dirs too.
  writeFileSync(join(inst, 'db', 'deep', 'root-later'), 'r');
  assert.equal(applyAppOwnership(rows, APP).changed, 1);
  assert.throws(() => applyAppOwnership(rows, { uid: 0, gid: 0 }), /non-root/);
});

test('apply: symlinks are never followed, hard links are left alone, a symlinked row is refused', { skip: !isRoot && 'needs root (chown)' }, () => {
  const { appDir, inst } = layout();
  const outside = join(appDir, 'src', 'secret');
  writeFileSync(outside, 's');
  symlinkSync(outside, join(inst, 'link-to-file'));
  symlinkSync(join(appDir, 'src'), join(inst, 'link-to-dir'));
  linkSync(join(appDir, 'src', 'index.astro'), join(inst, 'hard'));
  const rows = appOwnershipSpecs({ appId: 'org.a.x', installationId: 'i-1', appDataRoot: appDir, instanceDirs: ['org.a.x'], appDir, devServed: false, identity: APP });
  const res = applyAppOwnership(rows, APP);
  assert.equal(lstatSync(outside).uid, 0, 'a link target stays root');
  assert.equal(lstatSync(join(appDir, 'src')).uid, 0, 'a linked dir is not entered');
  assert.equal(lstatSync(join(inst, 'link-to-file')).uid, APP.uid, 'the link itself is the app\'s');
  assert.equal(lstatSync(join(appDir, 'src', 'index.astro')).uid, 0, 'a hard-linked source file is not handed over');
  assert.ok(res.skipped.some((s) => /hard/.test(s) && /links/.test(s)));
  // A row whose own path is a symlink: refused.
  const { appDir: d2 } = layout();
  rmSync(join(d2, 'org.a.x'), { recursive: true });
  symlinkSync(join(d2, 'src'), join(d2, 'org.a.x'));
  const r2 = applyAppOwnership(appOwnershipSpecs({ appId: 'org.a.x', installationId: 'i', appDataRoot: d2, instanceDirs: ['org.a.x'], appDir: d2, devServed: false, identity: APP }), APP);
  assert.equal(lstatSync(join(d2, 'src')).uid, 0);
  assert.ok(r2.skipped.some((s) => /symbolic link/.test(s)));
});

// ── the start shell and the builder ─────────────────────────────────────────

function fakeApp(pkg) {
  const d = mkdtempSync(join(TMP, 'app-'));
  writeFileSync(join(d, 'package.json'), JSON.stringify(pkg));
  return d;
}
/** A PATH dir where `id -u` answers `uid` and `aura`/`npm` record their calls. */
function stubs(uid) {
  const bin = mkdtempSync(join(TMP, 'bin-'));
  writeFileSync(join(bin, 'id'), `#!/bin/sh\n[ "$1" = "-u" ] && echo ${uid} && exit 0\nexec /usr/bin/id "$@"\n`);
  writeFileSync(join(bin, 'aura'), '#!/bin/sh\necho "aura $*" >> calls.log\nmkdir -p node_modules/@aura/app-sdk\n');
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho "npm $*" >> calls.log\nmkdir -p node_modules/.bin\n');
  for (const f of ['id', 'aura', 'npm']) chmodSync(join(bin, f), 0o755);
  return bin;
}

test('a non-root start never installs: it reports "not provisioned" and exits non-zero', () => {
  const d = fakeApp({ name: 'raw', auraDependencies: { '@aura/app-sdk': '^0.0.1' } });
  writeFileSync(join(d, 'entrypoint.sh'), 'echo entry\n');
  const bin = stubs(200007);
  const r = spawnSync('bash', ['-c', RAW_START_SHELL, 'aura-raw', join(d, 'entrypoint.sh')],
    { cwd: d, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, APP_ID: 'org.a.raw' }, encoding: 'utf-8' });
  assert.notEqual(r.status, 0, 'fail closed');
  assert.match(r.stderr, /not provisioned: .*OS builder.*aura build app org\.a\.raw/);
  assert.ok(!r.stdout.includes('entry'), 'the app does not start');
  assert.ok(!r.stdout.includes(PROVISION_BEGIN));
  assert.ok(!existsSync(join(d, 'calls.log')), 'nothing was installed');
  assert.ok(ASTRO_START_SHELL.includes('not provisioned'), 'the Astro start has the same block');
  // Provisioned: a non-root start goes straight to the app.
  mkdirSync(join(d, 'node_modules', '@aura'), { recursive: true });
  const ok = spawnSync('bash', ['-c', RAW_START_SHELL, 'aura-raw', join(d, 'entrypoint.sh')],
    { cwd: d, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf-8' });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /^entry$/m);
});

test('the builder runs the same provisioning block, with the aura CLI and caches outside every home', () => {
  const sh = builderProvisionShell('raw');
  assert.ok(sh.includes('aura() { node /workspace/packages/aura-cli/dist/aura.cjs'));
  assert.ok(sh.includes(PROVISION_BEGIN));
  const env = builderProvisionEnv('org.a.x').filter((x) => x !== '-e');
  assert.ok(env.includes(`HOME=${BUILDER_CACHE_PATH}/home`));
  assert.ok(env.every((x) => !/AURA_INSTANCE_TOKEN|AURA_LIFECYCLE_TOKEN|\/home\/aura/.test(x)), 'no token, no user home');
  // As root in the builder it installs, then checks.
  const d = fakeApp({ name: 'raw', auraDependencies: { '@aura/app-sdk': '^0.0.1' } });
  const bin = stubs(0);
  const shell = sh.replace(/^aura\(\) .*$/m, ''); // the stub `aura` stands in for the CLI
  const out = execFileSync('bash', ['-c', shell], { cwd: d, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(d, 'h') }, encoding: 'utf-8' });
  assert.ok(out.includes(PROVISION_BEGIN));
  assert.equal(readFileSync(join(d, 'calls.log'), 'utf-8'), 'aura sdk install --quiet\n');
  // An install that leaves the tree missing fails the builder run.
  const d2 = fakeApp({ name: 'x', dependencies: { left: '1' } });
  const bad = stubs(0);
  writeFileSync(join(bad, 'npm'), '#!/bin/sh\nexit 0\n');
  writeFileSync(join(bad, 'aura'), '#!/bin/sh\nexit 0\n');
  const r = spawnSync('bash', ['-c', shell], { cwd: d2, env: { ...process.env, PATH: `${bad}:${process.env.PATH}`, HOME: join(d2, 'h') }, encoding: 'utf-8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /did not install/);
});

// ── the privilege review ────────────────────────────────────────────────────

test('privilege review: verdicts, elevated reasons and mismatched instances', () => {
  assert.equal(Object.keys(APP_MIGRATION).length, 23, 'the plan\'s 23 apps');
  const needs = manifestPrivilegeNeeds({
    id: 'io.x.steel', tools: ['docker'],
    services: [{ name: 'steel', image: 'steel' }, { name: 'sup', image: 'aura-base', inheritHome: true }, { name: 'p', image: 'p', user: '1000', privileged: true }],
  }, { id: 'container', identity: 'enforced' }, 'aura-base');
  assert.ok(needs.some((n) => n.level === 'blocks' && /Docker socket/.test(n.reason)));
  assert.ok(needs.some((n) => n.level === 'info' && /root sidecar steel/.test(n.reason)));
  assert.ok(needs.some((n) => /sup .*runs as the app's identity/.test(n.reason)));
  assert.ok(needs.some((n) => /p is privileged/.test(n.reason)));
  assert.ok(manifestPrivilegeNeeds({ id: 'a' }, { id: 'proot', identity: 'none' }, 'aura-base').some((n) => n.level === 'blocks'));
  const rv = buildPrivilegeReview([
    { appId: 'com.aura.counter', scope: 'system', installationId: 'i1', runAs: 'app', identity: { uid: 200001, gid: 200001 }, needs: [], instances: [{ instanceId: 'c', uid: 200001 }] },
    { appId: 'com.aura.registry', scope: 'system', installationId: 'i2', runAs: 'root', identity: null, needs: [], instances: [{ instanceId: 'r', uid: 200002 }] },
    { appId: 'com.aura.docs', scope: 'system', installationId: 'i3', runAs: 'root', identity: null, needs: [], instances: [] },
    { appId: 'dev.box', scope: 'global', installationId: 'i4', runAs: 'root', identity: null, needs: [], instances: [] },
    { appId: 'io.x.steel', scope: 'global', installationId: 'i5', runAs: 'root', identity: null, needs, instances: [] },
    { appId: 'org.unknown', scope: 'user', installationId: null, runAs: null, identity: null, needs: [], instances: [] },
  ], () => 0);
  const v = Object.fromEntries(rv.rows.map((x) => [x.appId, x.verdict]));
  assert.deepEqual(v, {
    'com.aura.counter': 'app', 'com.aura.registry': 'ready', 'com.aura.docs': 'needs-review', 'dev.box': 'blocked',
    'io.x.steel': 'blocked', 'org.unknown': 'root',
  });
  assert.deepEqual(rv.rows.find((x) => x.appId === 'com.aura.registry').mismatched, ['r']);
  assert.ok(rv.rows.find((x) => x.appId === 'com.aura.docs').elevated[0].startsWith('needs elevated privileges: '));
  assert.equal(rv.summary.blocked, 2);
});

const APP_UID = 200_007;
const OWNER_UID = 1000;
const PRIVATE = { environment: 'private', userUid: OWNER_UID };
/** One `runAs: app` installation with one running instance, reviewed. */
const reviewed = (instance, over = {}) => {
  const row = buildPrivilegeReview([{
    appId: 'org.p.webui', scope: 'user', installationId: 'i', runAs: 'app', identity: { uid: APP_UID, gid: APP_UID }, needs: [],
    instances: [{ instanceId: 'w', ...instance }], ...over,
  }], () => 0).rows[0];
  const { uid, expectedUid, expectedReason, state, restartHelps, missing } = row.instances[0];
  return { ok: row.mismatched.length === 0 && row.notJudged.length === 0, mismatched: row.mismatched, notJudged: row.notJudged, uid, expectedUid, expectedReason, state, restartHelps, missing };
};

test('privilege review: an app with an authorized Private Home is expected to run as its user, and only as that user', () => {
  const right = reviewed({ uid: OWNER_UID, runAs: 'user', home: PRIVATE });
  assert.deepEqual([right.ok, right.expectedUid], [true, OWNER_UID]);
  assert.match(right.expectedReason, /runs as its user: Private Home, authorized by a home\.private grant/);
  for (const [name, instance] of Object.entries({
    'another user': { uid: 100_000, runAs: 'user' },
    'uid 0': { uid: 0, runAs: 'root' },
    'the app uid where the user\'s is expected': { uid: APP_UID, runAs: 'app' },
    'an unknown uid': { uid: null, runAs: null },
    'the user\'s uid, not started as the user': { uid: OWNER_UID, runAs: 'app' },
    'the user\'s uid, how it was started unknown': { uid: OWNER_UID },
  })) {
    const r = reviewed({ ...instance, home: PRIVATE });
    assert.deepEqual([r.ok, r.expectedUid], [false, OWNER_UID], name);
  }
});

test('privilege review: without an authorized Private Home the user\'s uid stays a mismatch', () => {
  const app = reviewed({ uid: OWNER_UID, runAs: 'user', home: { environment: 'app' } });
  assert.deepEqual([app.ok, app.expectedUid, app.expectedReason], [false, APP_UID, 'its app identity']);
  const ordinary = reviewed({ uid: APP_UID, runAs: 'app', home: { environment: 'app' } });
  assert.deepEqual([ordinary.ok, ordinary.expectedUid], [true, APP_UID]);
  // A root installation never gets a Private Home, whatever is claimed for the instance.
  const root = reviewed({ uid: OWNER_UID, runAs: 'user', home: PRIVATE }, { runAs: 'root', identity: null });
  assert.deepEqual([root.ok, root.expectedUid], [false, 0]);
});

test('privilege review: an unknown state is a mismatch whatever the uid is, never ok', () => {
  for (const [name, home, reason] of [
    ['revoked or unreadable', { environment: 'unknown', reason: 'the grant was revoked' }, /not known to be authorized: the grant was revoked/],
    ['not given', undefined, /not known to be authorized: not read/],
    ['a user without an identity', { environment: 'private', userUid: null }, /no active Linux identity/],
    ['a user recorded as uid 0', { environment: 'private', userUid: 0 }, /no active Linux identity/],
  ]) {
    for (const [uid, runAs] of [[OWNER_UID, 'user'], [APP_UID, 'app'], [0, 'root'], [null, null]]) {
      const r = reviewed({ uid, runAs, ...(home ? { home } : {}) });
      assert.deepEqual([r.ok, r.expectedUid], [false, null], `${name}, uid ${uid}`);
      assert.match(r.expectedReason, reason);
    }
  }
  const none = reviewed({ uid: null, runAs: null, home: { environment: 'app' } }, { identity: null });
  assert.deepEqual([none.ok, none.expectedUid], [false, null], 'no uid and no identity never compare as equal');
});

const ROOT = { runAs: 'root', identity: null };
const TERMINAL = { appId: 'com.aura.terminal', scope: 'system', ...ROOT };

test('privilege review: an instance without a uid is not judged while it is created or after a failed start; a running one is a mismatch', () => {
  for (const [name, over, home] of [['root', ROOT, undefined], ['app', {}, { environment: 'app' }], ['private', {}, PRIVATE], ['unknown home', {}, undefined]]) {
    for (const state of ['creating', 'error']) {
      const r = reviewed({ uid: null, runAs: null, state, ...(home ? { home } : {}) }, over);
      assert.deepEqual([r.ok, r.mismatched, r.notJudged, r.state, r.restartHelps], [false, [], ['w'], state, undefined], `${name}, ${state}`);
    }
    for (const state of ['created', 'starting', 'started', 'resumed', 'paused', undefined]) {
      const r = reviewed({ uid: null, runAs: null, state, ...(home ? { home } : {}) }, over);
      assert.deepEqual([r.mismatched, r.notJudged], [['w'], []], `${name}, ${state}`);
    }
  }
  // A uid that is known is judged in every state.
  for (const state of ['creating', 'error']) assert.deepEqual(reviewed({ uid: 0, runAs: 'root', state, home: { environment: 'app' } }).mismatched, ['w']);
  const host = reviewed({ uid: null, state: 'resumed' }, TERMINAL);
  assert.deepEqual([host.mismatched, host.notJudged], [[], ['w']], 'a session host with an unknown uid: not judged, as before, and now said so');
});

test('privilege review: a root installation is expected as uid 0, and only uid 0 is ok', () => {
  const right = reviewed({ uid: 0, runAs: 'root', state: 'resumed' }, ROOT);
  assert.deepEqual([right.ok, right.expectedUid, right.expectedReason], [true, 0, 'its installation runs as root']);
  for (const uid of [null, OWNER_UID, APP_UID]) {
    const r = reviewed({ uid, state: 'resumed' }, ROOT);
    assert.deepEqual([r.mismatched, r.expectedUid, r.restartHelps, r.missing], [['w'], 0, true, undefined], `uid ${uid}`);
  }
});

test('privilege review: a restart is advised only where it would start the app with the uid it should have', () => {
  const advice = (instance, over) => { const r = reviewed({ state: 'resumed', ...instance }, over); assert.deepEqual(r.mismatched, ['w']); return [r.restartHelps, r.missing]; };
  const home = { environment: 'app' };
  assert.deepEqual(advice({ uid: 0, runAs: 'root', home }), [true, undefined]);
  assert.deepEqual(advice({ uid: 0 }, TERMINAL), [true, undefined]);
  // No uid is right: the expected reason says what is missing.
  assert.deepEqual(advice({ uid: APP_UID, runAs: 'app', home: { environment: 'unknown', reason: 'revoked' } }), [false, undefined]);
  assert.deepEqual(advice({ uid: APP_UID, runAs: 'app', home: { environment: 'unknown', reason: 'it is blocked' } }, { startRefused: 'it is blocked' }), [false, undefined], 'said once');
  const request = { rootRequest: { digest: 'sha256:x', reason: 'r' } };
  const approve = 'its root request is not approved: use a version of the app without the request, or approve root (aura admin apps run-as org.p.webui root)';
  assert.deepEqual(advice({ uid: APP_UID, runAs: 'app', home }, { ...ROOT, ...request }), [false, approve]);
  assert.deepEqual(advice({ uid: 0, runAs: 'root', home }, request), [false, approve]);
  // A private app switched to root, still running as its user.
  assert.deepEqual(advice({ uid: OWNER_UID, runAs: 'user', home: { environment: 'unknown', reason: 'no Private Home for root' } }, ROOT), [false, 'no Private Home for root']);
  assert.deepEqual(advice({ uid: OWNER_UID, runAs: 'user', home }, { runAs: null, installationId: null, identity: null }), [false, 'it has no installation record']);
  assert.deepEqual(advice({ uid: 0, runAs: 'root', home }, { startRefused: 'its setup is blocked' }), [false, 'its setup is blocked']);
  // An instance that runs as it should carries no advice.
  assert.deepEqual(Object.keys(buildPrivilegeReview([{ appId: 'a.b', scope: 'user', installationId: 'i', needs: [], ...ROOT, instances: [{ instanceId: 'w', uid: 0 }], startRefused: 'x' }]).rows[0].instances[0]).sort(),
    ['expectedReason', 'expectedUid', 'instanceId', 'uid']);
});

test('D64: the per-installation runAs is listed in the security options registry', () => {
  const o = securityOption('app-run-as');
  assert.deepEqual([o.source, o.type, o.change], ['record', 'record', 'fresh']);
  assert.match(o.record, /apphost:install:/);
});
