// @security-test inv.shell-private-state
// Phase 5 stream H: the kernel Home Resolver (D65, D67, D72, D74, D79), lazy
// creation, Private Home seeding as its owner, the import, reset and delete
// operations, the ownership apply with its journal (P5-2, D70), the App Home
// ownership rows (P5-3) and the warm-pool home rule.
//
// Runs as root (the shell's identity): creation and chown are real.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, chownSync, cpSync, existsSync, lchownSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { kernelHomeResolver, ensureHomeDir, HOME_DIR_MODE } from '../dist/homes/HomeResolver.js';
import { HomeDeniedError } from '../dist/homes/types.js';
import { RuntimeCapabilityError } from '../dist/runtimes/types.js';
import { ContainerRunner } from '../dist/app-manager/ContainerRunner.js';
import { ProotRunner } from '../dist/app-manager/ProotRunner.js';
import {
  importIntoAppHome, resetAppHome, deleteInstallationHomes, normalizeHomePath, AppHomeAdminError,
} from '../dist/homes/appHomeAdmin.js';
import { seedHomeAs } from '../dist/sessions/homeSeed.js';
import { loadHomeImportMarkers } from '../dist/homes/importMarkers.js';
import { appOwnershipSpecs, applyAppOwnership } from '../dist/identity/appOwnership.js';
import { buildOwnershipReport } from '../dist/identity/ownershipReport.js';
import {
  applyOwnershipRequest, applyOwnershipRows, checkApplyRows, openApprovedRow, revertOwnershipJournal, runOwnershipApply, selectApplyRows,
} from '../dist/identity/ownershipApply.js';
import {
  LifecycleEngine, ownerHomeAwaitsOwnership, ownershipPendingMessage, sessionHostEffectiveIdentity, poolMemberIdentityMatches,
} from '../dist/app-manager/LifecycleEngine.js';
import {
  createServiceSupervisor, refillBackoffDelay, REFILL_BACKOFF_BASE_MS, REFILL_BACKOFF_MAX_MS, REFILL_MAX_FAILURES,
} from '../dist/supervisor/index.js';

const CONTAINER = ContainerRunner.prototype.capabilities.call({});
const PROOT = ProotRunner.prototype.capabilities.call({});
/** What stream J declares once in-environment sessions exist. */
const SESSIONS = { ...CONTAINER, sessionExec: true, privateHomeSession: true };
const APP = { uid: 200001, gid: 200001 };
/** The shipped import markers (os/home-import/markers.json, data: audit #11). */
const MARKERS = loadHomeImportMarkers({ AURA_HOME_IMPORT_MARKERS: new URL('../../../os/home-import/markers.json', import.meta.url).pathname });
const OWNER = { userId: 'default', role: 'owner' };
const MEMBER = { userId: 'u-bob', role: 'member' };
const USERS = { default: { uid: 1000, gid: 1000, homePath: '/home/lukas' }, 'u-bob': { uid: 100000, gid: 100000, homePath: '/home/bob' } };

function resolver(dataDir, over = {}) {
  return kernelHomeResolver({
    dataDir,
    userIdentity: async (id) => USERS[id] ?? null,
    mayJumpApp: async (p, inst) => p.userId === 'u-bob' && inst === 'inst-granted',
    ...over,
  });
}
const tmp = () => mkdtempSync(join(tmpdir(), 'aura-homes-'));
const req = (o) => ({ installationId: 'inst-1', environmentScope: 'global', executionContext: 'application', runtime: CONTAINER, appIdentity: APP, ...o });
const mode = (p) => statSync(p).mode & 0o7777;
const owner = (p) => { const s = lstatSync(p); return `${s.uid}:${s.gid}`; };

// ─── resolution rules ─────────────────────────────────────────────────────

test('application: the global App Home, created empty, app-owned 0700 under root-owned 0711 parents', async () => {
  const d = tmp();
  const h = await resolver(d).resolve(req({}));
  assert.deepEqual(h, {
    kind: 'app-global', hostPath: join(d, 'aura/apphomes/inst-1/global'), volumeSubpath: 'aura/apphomes/inst-1/global',
    logicalPath: '/home/aura', uid: 200001, gid: 200001, mode: HOME_DIR_MODE,
  });
  assert.equal(owner(h.hostPath), '200001:200001');
  assert.equal(mode(h.hostPath), 0o700);
  assert.deepEqual(readdirSync(h.hostPath), [], 'App Homes start empty (Q15)');
  for (const p of ['aura/apphomes', 'aura/apphomes/inst-1']) {
    assert.equal(owner(join(d, p)), '0:0', p);
    assert.equal(mode(join(d, p)), 0o711, p);
  }
});

test('application: a user-scope App Home per owner; scopes coexist, never merged (D65 §14)', async () => {
  const d = tmp();
  const r = resolver(d);
  const u = await r.resolve(req({ environmentScope: 'user', userId: 'default' }));
  assert.equal(u.kind, 'app-user');
  assert.equal(u.volumeSubpath, 'aura/apphomes/inst-1/users/default');
  assert.equal(mode(join(d, 'aura/apphomes/inst-1/users')), 0o711);
  writeFileSync(join(u.hostPath, 'keep'), 'x');
  const g = await r.resolve(req({}));
  assert.notEqual(g.hostPath, u.hostPath);
  assert.ok(existsSync(join(u.hostPath, 'keep')), 'a scope change deletes nothing');
  await assert.rejects(r.resolve(req({ environmentScope: 'user' })), (e) => e instanceof HomeDeniedError && e.reason === 'user-required');
});

test('application and sidecar: never a Private Home; a root app gets a root-owned App Home', async () => {
  const d = tmp();
  const r = resolver(d);
  for (const executionContext of ['application', 'sidecar']) {
    await assert.rejects(r.resolve(req({ executionContext, principal: OWNER })), (e) => e instanceof HomeDeniedError && e.reason === 'private-home-not-allowed');
  }
  const root = await r.resolve(req({ installationId: 'inst-root', appIdentity: { uid: 0, gid: 0 } }));
  assert.equal(owner(root.hostPath), '0:0');
  assert.equal(mode(root.hostPath), 0o700);
});

test('fail closed: no installation, no identity, a bad id', async () => {
  const r = resolver(tmp());
  await assert.rejects(r.resolve(req({ installationId: null })), (e) => e.reason === 'installation-unresolved');
  await assert.rejects(r.resolve(req({ installationId: '../x' })), (e) => e.reason === 'installation-unresolved');
  await assert.rejects(r.resolve(req({ appIdentity: null })), (e) => e.reason === 'identity-unresolved');
  await assert.rejects(r.resolve(req({ executionContext: 'terminal-session', userId: 'nobody', principal: { userId: 'nobody', role: 'member' }, appIdentity: { uid: 0, gid: 0 } })),
    (e) => e.reason === 'identity-unresolved');
});

// D107 S2: `user-environment`; `terminal-session` is its read alias for one release (same rules).
for (const executionContext of ['user-environment', 'terminal-session']) test(`${executionContext}: the user's own Private Home on a namespace runtime; never PRoot, never another user or an app uid`, async () => {
  const d = tmp();
  const r = resolver(d);
  const h = await r.resolve(req({ executionContext, userId: 'default', principal: OWNER, appIdentity: { uid: 0, gid: 0 } }));
  assert.equal(h.kind, 'private');
  assert.equal(h.volumeSubpath, 'aura/home/default');
  assert.equal(owner(h.hostPath), '1000:1000', 'created lazily for its user');
  assert.equal(mode(h.hostPath), 0o700);
  const asUser = await r.resolve(req({ executionContext, userId: 'default', principal: OWNER, appIdentity: { uid: 1000, gid: 1000 } }));
  assert.equal(asUser.hostPath, h.hostPath);
  await assert.rejects(r.resolve(req({ executionContext, userId: 'default', principal: OWNER, appIdentity: { uid: 0, gid: 0 }, runtime: PROOT })),
    (e) => e instanceof RuntimeCapabilityError && e.missing.includes('isolation'));
  await assert.rejects(r.resolve(req({ executionContext, userId: 'default', principal: MEMBER, appIdentity: { uid: 0, gid: 0 } })),
    (e) => e.reason === 'not-authorized');
  await assert.rejects(r.resolve(req({ executionContext, userId: 'default', principal: OWNER, appIdentity: APP })),
    (e) => e.reason === 'not-authorized', 'an app identity never gets a Private Home');
  await assert.rejects(r.resolve(req({ executionContext, userId: 'default' })), (e) => e.reason === 'user-required');
});

test('jump: private and ephemeral need session capabilities and a non-root target; app needs authorization (D74, D79, J.5)', async () => {
  const d = tmp();
  const r = resolver(d);
  const jump = (o) => req({ executionContext: 'jump', principal: OWNER, ...o });
  // Stream J: the container runtime opens in-environment sessions; PRoot never (J.5): every PRoot jump fails closed.
  assert.equal(CONTAINER.sessionExec && CONTAINER.privateHomeSession, true);
  for (const jumpHomeMode of ['private', 'app', 'ephemeral']) {
    await assert.rejects(r.resolve(jump({ jumpHomeMode, runtime: PROOT })), (e) => e instanceof RuntimeCapabilityError && e.missing.includes('sessionExec'), `proot ${jumpHomeMode}`);
  }
  assert.equal((await r.resolve(jump({ runtime: CONTAINER }))).kind, 'private');
  const priv = await r.resolve(jump({ runtime: SESSIONS }));
  assert.equal(priv.kind, 'private', 'the default mode is private');
  assert.equal(priv.uid, 1000);
  await assert.rejects(r.resolve(jump({ runtime: SESSIONS, appIdentity: { uid: 0, gid: 0 } })), (e) => e.reason === 'root-instance');
  await assert.rejects(r.resolve(jump({ runtime: SESSIONS, jumpHomeMode: 'ephemeral', appIdentity: { uid: 0, gid: 0 } })), (e) => e.reason === 'root-instance');
  await assert.rejects(r.resolve(jump({ runtime: SESSIONS, userId: 'u-bob' })), (e) => e.reason === 'not-authorized', 'another user\'s Private Home');
  const eph = await r.resolve(jump({ runtime: SESSIONS, jumpHomeMode: 'ephemeral' }));
  assert.deepEqual([eph.kind, eph.hostPath, eph.volumeSubpath, eph.uid], ['ephemeral', null, null, 1000]);
  // --home app: the App Home with the app's identity; the owner, or a member with app.jump.
  const app = await r.resolve(jump({ runtime: SESSIONS, jumpHomeMode: 'app', appIdentity: { uid: 0, gid: 0 } }));
  assert.deepEqual([app.kind, app.uid], ['app-global', 0], 'a root instance may be entered with --home app');
  await assert.rejects(r.resolve(jump({ runtime: SESSIONS, jumpHomeMode: 'app', principal: MEMBER })), (e) => e.reason === 'not-authorized');
  const granted = await r.resolve(jump({ runtime: SESSIONS, jumpHomeMode: 'app', principal: MEMBER, installationId: 'inst-granted' }));
  assert.equal(granted.uid, APP.uid);
  await assert.rejects(r.resolve(jump({ runtime: SESSIONS, principal: undefined })), (e) => e.reason === 'user-required');
});

test('a preview gets its own App Home per user, never the installed app\'s', async () => {
  const d = tmp();
  const r = resolver(d);
  const p = await r.resolve(req({ preview: true, userId: 'default' }));
  assert.equal(p.volumeSubpath, 'aura/apphomes/inst-1/previews/default');
  await assert.rejects(r.resolve(req({ preview: true })), (e) => e.reason === 'user-required');
});

test('lazy creation never changes an existing home and refuses links', async () => {
  const d = tmp();
  const existing = join(d, 'aura/home/default');
  mkdirSync(existing, { recursive: true });
  chmodSync(existing, 0o755);
  const r = resolver(d);
  const h = await r.resolve(req({ executionContext: 'terminal-session', userId: 'default', principal: OWNER, appIdentity: { uid: 0, gid: 0 } }));
  assert.equal(owner(h.hostPath), '0:0', 'the ownership apply hands an existing Private Home over, not the resolver');
  assert.equal(mode(h.hostPath), 0o755);
  // A link where a home belongs: refused, never followed.
  const outside = join(d, 'outside');
  mkdirSync(outside);
  mkdirSync(join(d, 'aura/apphomes/inst-2'), { recursive: true });
  symlinkSync(outside, join(d, 'aura/apphomes/inst-2/global'));
  await assert.rejects(r.resolve(req({ installationId: 'inst-2' })), (e) => e.reason === 'home-unsafe');
  symlinkSync(outside, join(d, 'aura/apphomes/inst-3'));
  await assert.rejects(r.resolve(req({ installationId: 'inst-3' })), (e) => e.reason === 'home-unsafe');
  assert.deepEqual(readdirSync(outside), []);
  assert.throws(() => ensureHomeDir(d, join(d, 'elsewhere/x'), APP), (e) => e.reason === 'home-unsafe');
  // Report mode decides without creating.
  const rep = await resolver(d, { create: false }).resolve(req({ installationId: 'inst-9' }));
  assert.equal(existsSync(rep.hostPath), false);
});

// ─── seeding ──────────────────────────────────────────────────────────────

test('a Private Home owned by its user is seeded as that user: files are theirs, planted links are not followed as root', () => {
  const d = tmp();
  const seed = join(d, 'seed');
  mkdirSync(join(seed, '.claude'), { recursive: true });
  writeFileSync(join(seed, 'AGENTS.md'), '# hi\n');
  writeFileSync(join(seed, '.claude', 'CLAUDE.md'), '@~/AGENTS.md\n');
  writeFileSync(join(seed, '.codex.toml'), 'x');
  chmodSync(d, 0o755);
  const home = join(d, 'home');
  mkdirSync(home, { mode: 0o700 });
  chownSync(home, 4242, 4242);
  // A link the user planted: root would write through it; the user can't.
  const target = join(d, 'rootonly');
  mkdirSync(target, { mode: 0o755 });
  symlinkSync(target, join(home, '.claude'));
  lchownSync(join(home, '.claude'), 4242, 4242);
  const warnings = [];
  const r = seedHomeAs(seed, home, (m) => warnings.push(m));
  assert.ok(r.copied.includes('AGENTS.md'));
  assert.equal(owner(join(home, 'AGENTS.md')), '4242:4242');
  assert.equal(existsSync(join(target, 'CLAUDE.md')), false, 'nothing written through the planted link');
  // A root-owned home (before the ownership apply) is seeded in-process, as before.
  const legacy = join(d, 'legacy');
  mkdirSync(legacy);
  seedHomeAs(seed, legacy);
  assert.equal(owner(join(legacy, '.claude', 'CLAUDE.md')), '0:0');
});

// ─── import, reset, delete ────────────────────────────────────────────────

function importFixture() {
  const d = tmp();
  const src = join(d, 'aura/home/default');
  mkdirSync(join(src, '.claude/projects'), { recursive: true });
  writeFileSync(join(src, '.claude.json'), '{"projects":{}}');
  chmodSync(join(src, '.claude.json'), 0o600);
  writeFileSync(join(src, '.claude/settings.json'), '{}');
  writeFileSync(join(src, '.claude/.credentials.json'), 'secret-not-read-by-the-test');
  writeFileSync(join(src, '.claude/projects/a.jsonl'), 'line');
  symlinkSync('/etc/hostname', join(src, '.claude/link'));
  mkdirSync(join(src, '.ssh'));
  writeFileSync(join(src, '.ssh/id_ed25519'), 'k');
  chownSync(src, 1000, 1000);
  return d;
}

test('import (owner D96 §7): all Private Home content is personal; only explicitly selected, confirmed items are copied; markers are hints', async () => {
  const d = importFixture();
  const home = await resolver(d).resolve(req({}));
  const src = join(d, 'aura/home/default');
  // An unknown product's login, which no marker names: never assumed safe.
  mkdirSync(join(src, '.unknown-agent'));
  writeFileSync(join(src, '.unknown-agent/token'), 'unknown-secret');
  mkdirSync(join(src, '.config/tool'), { recursive: true });
  writeFileSync(join(src, '.config/tool/state'), 's');
  const paths = ['.claude.json', '.claude', '.ssh', '.missing', '../etc'];
  assert.throws(() => importIntoAppHome({ source: src, target: home.hostPath, paths, owner: APP, markers: MARKERS, apply: false }), AppHomeAdminError);
  for (const whole of ['.', '', '.config', '.local/share', '.cache']) {
    assert.throws(() => importIntoAppHome({ source: src, target: home.hostPath, paths: [whole], owner: APP, markers: MARKERS, apply: false }), AppHomeAdminError, `${JSON.stringify(whole)} is not a resource`);
  }
  // Unconfirmed: a dry run measures and reports every item personal; an apply refuses and copies nothing.
  const dry = importIntoAppHome({ source: src, target: home.hostPath, paths: [...paths.slice(0, 4), '.unknown-agent'], owner: APP, markers: MARKERS, apply: false });
  assert.deepEqual(dry.items.map((i) => [i.path, i.action]), [['.claude', 'personal'], ['.claude.json', 'personal'], ['.missing', 'missing'], ['.ssh', 'personal'], ['.unknown-agent', 'personal']]);
  assert.throws(() => importIntoAppHome({ source: src, target: home.hostPath, paths: ['.unknown-agent'], owner: APP, markers: MARKERS, apply: true }), (e) => e.code === 'confirm-required');
  assert.deepEqual(readdirSync(home.hostPath), [], 'nothing copied without the confirmation');
  const claude = dry.items.find((i) => i.path === '.claude');
  assert.ok(claude.skipped.some((s) => s.includes('.credentials.json') && s.includes('marker hint')), 'inside a selected dir, a hinted login is left out');
  assert.ok(claude.skipped.some((s) => s.includes('link') && s.includes('symbolic link')));

  // Confirmed: exactly the selected items (a resource inside .config is fine; the hinted login inside .claude stays out).
  const done = importIntoAppHome({ source: src, target: home.hostPath, paths: ['.claude.json', '.claude', '.config/tool'], owner: APP, markers: MARKERS, apply: true, confirmPersonal: true });
  assert.equal(done.copiedFiles, 4, '.claude.json, settings.json, projects/a.jsonl, .config/tool/state');
  assert.equal(readFileSync(join(home.hostPath, '.claude.json'), 'utf-8'), '{"projects":{}}');
  assert.equal(owner(join(home.hostPath, '.claude.json')), '200001:200001');
  assert.equal(mode(join(home.hostPath, '.claude.json')), 0o600);
  assert.equal(owner(join(home.hostPath, '.claude/projects')), '200001:200001');
  assert.equal(existsSync(join(home.hostPath, '.claude/.credentials.json')), false);
  assert.equal(existsSync(join(home.hostPath, '.claude/link')), false);
  assert.equal(existsSync(join(home.hostPath, '.ssh')), false, 'not selected, not copied');
  assert.equal(existsSync(join(home.hostPath, '.unknown-agent')), false, 'not selected, not copied');
  assert.ok(existsSync(join(src, '.claude.json')), 'copied, never moved');

  // Never overwritten; a second run copies only what is new.
  writeFileSync(join(home.hostPath, '.claude.json'), 'mine');
  const again = importIntoAppHome({ source: src, target: home.hostPath, paths: ['.claude.json', '.claude'], owner: APP, markers: MARKERS, apply: true, confirmPersonal: true });
  assert.equal(readFileSync(join(home.hostPath, '.claude.json'), 'utf-8'), 'mine');
  assert.deepEqual(again.items.map((i) => [i.path, i.action]), [['.claude', 'exists'], ['.claude.json', 'exists']]);
  assert.equal(again.copiedFiles, 0);
  // A hinted login is copied only when selected by its own path (and confirmed).
  const own = importIntoAppHome({ source: src, target: home.hostPath, paths: ['.claude/.credentials.json'], owner: APP, markers: MARKERS, apply: true, confirmPersonal: true });
  assert.equal(own.copiedFiles, 1);
});

test('import: a link planted in the App Home (by the app) or the source is never followed', async () => {
  const d = importFixture();
  const home = await resolver(d).resolve(req({}));
  const src = join(d, 'aura/home/default');
  const victim = join(d, 'victim');
  mkdirSync(victim);
  symlinkSync(victim, join(home.hostPath, '.claude'));
  const r = importIntoAppHome({ source: src, target: home.hostPath, paths: ['.claude'], owner: APP, markers: MARKERS, apply: true, confirmPersonal: true });
  assert.equal(r.items[0].action, 'unsafe');
  assert.deepEqual(readdirSync(victim), []);
  mkdirSync(join(src, 'sub'));
  symlinkSync('/etc', join(src, 'sub/etc'));
  const r2 = importIntoAppHome({ source: src, target: home.hostPath, paths: ['sub/etc/hostname'], owner: APP, markers: MARKERS, apply: false });
  assert.equal(r2.items[0].action, 'unsafe');
  assert.equal(normalizeHomePath('a//b/'), 'a/b');
});

test('reset removes only an App Home; delete removes every App Home of the installation, never a Private Home', async () => {
  const d = tmp();
  const r = resolver(d);
  const g = await r.resolve(req({}));
  const u = await r.resolve(req({ environmentScope: 'user', userId: 'default' }));
  writeFileSync(join(g.hostPath, 'login'), 'x');
  const priv = await r.resolve(req({ executionContext: 'terminal-session', userId: 'default', principal: OWNER, appIdentity: { uid: 0, gid: 0 } }));
  assert.throws(() => resetAppHome(d, priv.hostPath), (e) => e.code === 'unsafe');
  assert.equal(resetAppHome(d, g.hostPath), true);
  assert.equal(existsSync(g.hostPath), false);
  assert.ok(existsSync(u.hostPath));
  assert.equal(resetAppHome(d, g.hostPath), false, 'nothing to reset');
  const again = await r.resolve(req({}));
  assert.deepEqual(readdirSync(again.hostPath), [], 'the next start gets it empty');
  assert.equal(deleteInstallationHomes(d, 'inst-1'), true);
  assert.equal(existsSync(join(d, 'aura/apphomes/inst-1')), false);
  assert.ok(existsSync(priv.hostPath), 'the Private Home stays');
  assert.equal(deleteInstallationHomes(d, 'inst-1'), false);
  assert.throws(() => deleteInstallationHomes(d, '../home'), (e) => e.code === 'invalid-path');
});

// ─── ownership ────────────────────────────────────────────────────────────

test('App Home rows: listed with the app\'s rows and handed over at a runAs: app start; never created by the rows', async () => {
  const d = tmp();
  const home = await resolver(d).resolve(req({ appIdentity: { uid: 0, gid: 0 } }));
  writeFileSync(join(home.hostPath, 'f'), 'x');
  const rows = appOwnershipSpecs({
    appId: 'org.x', installationId: 'inst-1', appDataRoot: join(d, 'none'), instanceDirs: [], appDir: d, devServed: false,
    identity: APP, appHomes: [home.hostPath, join(d, 'aura/apphomes/inst-1/users/gone')],
  });
  assert.deepEqual(rows.map((r) => [r.kind, r.mode]), [['app-home', '0700'], ['app-home', '0700']]);
  const r = applyAppOwnership(rows, APP);
  assert.equal(owner(home.hostPath), '200001:200001');
  assert.equal(owner(join(home.hostPath, 'f')), '200001:200001');
  assert.ok(r.skipped.some((s) => s.includes('no such App Home')));
  assert.equal(existsSync(join(d, 'aura/apphomes/inst-1/users/gone')), false);
});

test('ownership apply: only the approved planned rows, journaled; the journal reverts exactly', async () => {
  const d = tmp();
  const priv = join(d, 'aura/home/default');
  mkdirSync(join(priv, '.claude'), { recursive: true });
  chmodSync(priv, 0o755);
  writeFileSync(join(priv, '.claude/x'), 'x');
  symlinkSync('/etc/hostname', join(priv, 'ln'));
  const ws = join(d, 'ws');
  mkdirSync(join(ws, 'node_modules/p'), { recursive: true });
  writeFileSync(join(ws, 'a.ts'), 'a');
  const dev = join(d, 'devtree');
  mkdirSync(dev);
  const report = await buildOwnershipReport([
    { section: 'planned', path: priv, kind: 'private-home', owner: 'default', to: { uid: 1000, gid: 1000 }, mode: '0700', recursive: true },
    { section: 'planned', path: join(d, 'aura/workspaces/default'), kind: 'user-workspaces', owner: 'default', to: { uid: 1000, gid: 1000 }, recursive: true },
    { section: 'plannedUserPaths', path: ws, kind: 'own-app-source', to: { uid: 1000, gid: 200001 }, mode: 'g+rX, setgid dirs', recursive: true, exclude: ['node_modules'] },
    { section: 'plannedUserPaths', path: dev, kind: 'developer-mode-tree', to: { uid: 1000, gid: 1000 }, recursive: true, only: 'when Developer Mode is on' },
    { section: 'plannedAppPaths', path: join(d, 'appdata'), kind: 'app-data', to: APP, recursive: true },
    { section: 'reportOnly', path: d, kind: 'x', to: null, recursive: false },
  ], { refuseRoots: ['/', d] });
  const { rows, notApplied } = selectApplyRows(report, { holds: () => false });
  assert.deepEqual(rows.map((r) => r.kind).sort(), ['own-app-source', 'private-home']);
  assert.deepEqual(notApplied.map((n) => [n.kind, n.reason]).sort(), [
    ['developer-mode-tree', 'only when Developer Mode is on'], ['user-workspaces', 'does not exist'],
  ]);
  const journal = join(d, 'journal.ndjson');
  const res = applyOwnershipRows(rows, journal);
  assert.ok(res.every((r) => r.changed > 0));
  assert.equal(owner(priv), '1000:1000');
  assert.equal(mode(priv), 0o700);
  assert.equal(owner(join(priv, '.claude/x')), '1000:1000');
  assert.equal(owner(join(priv, 'ln')), '1000:1000', 'the link itself, never its target');
  assert.equal(owner('/etc/hostname'), '0:0');
  assert.equal(owner(join(ws, 'a.ts')), '1000:200001');
  assert.equal(mode(join(ws, 'a.ts')) & 0o040, 0o040, 'g+r');
  assert.equal(mode(ws) & 0o2000, 0o2000, 'setgid dir');
  assert.equal(owner(join(ws, 'node_modules/p')), '0:0', 'excluded');
  assert.equal(mode(journal), 0o600);
  assert.throws(() => applyOwnershipRows([], journal), /EEXIST/, 'a journal is never overwritten');
  assert.throws(() => applyOwnershipRows(rows, journal), /its owner changed \(0:0 → 1000:1000\)/, 'the applied rows no longer hold their approved facts');
  const rev = revertOwnershipJournal(journal);
  assert.equal(rev.skipped.length, 0);
  assert.equal(owner(priv), '0:0');
  assert.equal(mode(priv), 0o755);
  assert.equal(owner(join(ws, 'a.ts')), '0:0');
  assert.equal(mode(ws) & 0o2000, 0);
});

test('ownership apply runs in a child process, journaled under the data dir', async () => {
  const d = tmp();
  const priv = join(d, 'aura/home/default');
  mkdirSync(priv, { recursive: true });
  writeFileSync(join(priv, 'f'), 'x');
  const report = await buildOwnershipReport([
    { section: 'planned', path: priv, kind: 'private-home', to: { uid: 1000, gid: 1000 }, recursive: true, mode: '0700' },
  ], { refuseRoots: ['/', d] });
  const { rows } = selectApplyRows(report, { holds: () => false });
  // A row without the facts the owner approved never applies (fail closed).
  await assert.rejects(runOwnershipApply(d, 'a'.repeat(64), rows.map(({ expect: _e, ...r }) => r)), (err) => err.code === 'changed' && /no approved facts/.test(err.message));
  const r = await runOwnershipApply(d, 'a'.repeat(64), rows);
  assert.match(r.journal, /aura\/state\/ownership-journal\/.*-aaaaaaaaaaaa\.ndjson$/);
  assert.equal(owner(join(priv, 'f')), '1000:1000');
  assert.equal(mode(priv), 0o700);
  await assert.rejects(runOwnershipApply(d, 'nope', []), /invalid digest/);
});

test('ownership apply (D5): content and byte changes keep the digest and apply; a changed mode, owner, inode, filesystem, link or containment refuses before any change', async () => {
  const d = tmp();
  const priv = join(d, 'a', 'home');
  mkdirSync(join(priv, '.claude'), { recursive: true });
  chmodSync(priv, 0o755);
  writeFileSync(join(priv, '.claude', 'x'), 'x');
  const specs = [{ section: 'planned', path: priv, kind: 'private-home', owner: 'default', to: { uid: 1000, gid: 1000 }, mode: '0700', recursive: true }];
  const opts = { refuseRoots: ['/', d] };
  const dry = await buildOwnershipReport(specs, opts);
  const { rows } = selectApplyRows(dry, { holds: () => false });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].expect, { from: dry.planned[0].from, root: dry.planned[0].root });
  // An app writes ordinary data: same digest, the checks hold.
  writeFileSync(join(priv, '.claude', 'x'), 'a lot more bytes than before');
  mkdirSync(join(priv, 'new-dir'));
  writeFileSync(join(priv, 'new-dir', 'f'), 'f');
  const later = await buildOwnershipReport(specs, opts);
  assert.equal(later.digest, dry.digest);
  assert.notEqual(later.planned[0].entries, dry.planned[0].entries);
  assert.deepEqual(checkApplyRows(rows), []);
  const reasons = (fn, undo) => { fn(); try { return checkApplyRows(rows).join('\n'); } finally { undo(); } };
  // Mode.
  assert.match(reasons(() => chmodSync(priv, 0o777), () => chmodSync(priv, 0o755)), /its mode changed \(0755 → 0777\)/);
  // Owner (root only: chown).
  if (process.getuid?.() === 0) {
    assert.match(reasons(() => chownSync(priv, 4242, 4242), () => chownSync(priv, dry.planned[0].from.split(':').map(Number)[0], Number(dry.planned[0].from.split(':')[1]))), /its owner changed/);
  }
  // Another inode at the same path.
  assert.match(reasons(() => { renameSync(priv, `${priv}.old`); mkdirSync(priv); chmodSync(priv, 0o755); },
    () => { rmSync(priv, { recursive: true }); renameSync(`${priv}.old`, priv); }), /replaced or moved to another filesystem/);
  // A row root replaced by a symbolic link.
  assert.match(reasons(() => { renameSync(priv, `${priv}.old`); symlinkSync(`${priv}.old`, priv); },
    () => { rmSync(priv); renameSync(`${priv}.old`, priv); }), /became a symbolic link/);
  // Containment: the same directory (same inode), now reached through a link in its path.
  assert.match(reasons(() => { renameSync(join(d, 'a'), join(d, 'b')); symlinkSync(join(d, 'b'), join(d, 'a')); },
    () => { rmSync(join(d, 'a')); renameSync(join(d, 'b'), join(d, 'a')); }), new RegExp(`now resolves to ${join(d, 'b', 'home')}`));
  // Another filesystem (device): the approved fsid of another device.
  const moved = [{ ...rows[0], expect: { ...rows[0].expect, root: { ...rows[0].expect.root, fsid: `9999${rows[0].expect.root.fsid}` } } }];
  assert.match(checkApplyRows(moved).join(), /replaced or moved to another filesystem/);
  // Each of those also changes the digest; and a refused apply changed nothing and wrote no journal.
  chmodSync(priv, 0o777);
  assert.notEqual((await buildOwnershipReport(specs, opts)).digest, dry.digest);
  await assert.rejects(runOwnershipApply(d, dry.digest, rows), (err) => err.code === 'changed');
  assert.equal(mode(priv), 0o777);
  assert.equal(existsSync(join(d, 'aura', 'state', 'ownership-journal')) ? readdirSync(join(d, 'aura', 'state', 'ownership-journal')).length : 0, 0, 'no journal');
  chmodSync(priv, 0o755);
  // Back as approved: the apply proceeds with the old digest, the new data included.
  if (process.getuid?.() === 0) {
    const r = await runOwnershipApply(d, dry.digest, rows);
    assert.equal(r.rows[0].skipped, 0);
    assert.equal(owner(join(priv, 'new-dir', 'f')), '1000:1000');
    assert.equal(mode(priv), 0o700);
  }
});

test('D5 (owner 2026-11-29): the apply changes only the descriptors it checked; a swap after the check changes nothing at the path', async () => {
  const setup = async () => {
    const d = tmp();
    const priv = join(d, 'a', 'home');
    mkdirSync(join(priv, 'sub'), { recursive: true });
    chmodSync(priv, 0o755);
    writeFileSync(join(priv, 'sub', 'f'), 'f');
    const specs = [{ section: 'planned', path: priv, kind: 'private-home', owner: 'default', to: { uid: 1000, gid: 1000 }, mode: '0700', recursive: true }];
    const dry = await buildOwnershipReport(specs, { refuseRoots: ['/', d] });
    return { d, priv, rows: selectApplyRows(dry, { holds: () => false }).rows };
  };
  // Before the open: a directory swapped at the path is refused by its descriptor's dev:ino.
  {
    const { priv, rows } = await setup();
    renameSync(priv, `${priv}.old`); mkdirSync(priv); chmodSync(priv, 0o755);
    assert.match(String(openApprovedRow(rows[0])), /replaced or moved/);
  }
  if (process.getuid?.() !== 0) return;   // the rest chowns
  const journalOf = (d) => join(d, 'journal.ndjson');
  // After the check: the directory swapped for another one. The approved one (now elsewhere) is changed; the new
  // directory at the path is not touched.
  {
    const { d, priv, rows } = await setup();
    applyOwnershipRequest({ rows }, journalOf(d), { afterCheck: () => { renameSync(priv, `${priv}.old`); mkdirSync(join(priv, 'sub'), { recursive: true }); writeFileSync(join(priv, 'sub', 'f'), 'g'); } });
    assert.equal(owner(join(`${priv}.old`, 'sub', 'f')), '1000:1000', 'the checked directory');
    assert.equal(owner(join(priv, 'sub', 'f')), '0:0', 'the directory swapped in after the check is not changed');
    assert.equal(owner(priv), '0:0');
  }
  // After the check: a parent component swapped for a link to another tree. Nothing there is changed.
  {
    const { d, priv, rows } = await setup();
    const evil = join(d, 'evil');
    mkdirSync(join(evil, 'home', 'sub'), { recursive: true }); writeFileSync(join(evil, 'home', 'sub', 'f'), 'e');
    applyOwnershipRequest({ rows }, journalOf(d), { afterCheck: () => { renameSync(join(d, 'a'), join(d, 'b')); symlinkSync(evil, join(d, 'a')); } });
    assert.equal(owner(join(evil, 'home', 'sub', 'f')), '0:0', 'never through the link swapped in');
    assert.equal(owner(join(d, 'b', 'home', 'sub', 'f')), '1000:1000', 'the approved tree, where it is now');
  }
});

// ─── the warm pool ────────────────────────────────────────────────────────

const OWNER_SESSION = { uid: 1000, gid: 1000, range: 'owner', userId: 'default', account: 'owner' };
function poolSelf(members, dataDir = mkdtempSync(join(tmpdir(), 'pool-'))) {
  const self = {
    instances: new Map(members.map((m) => [m.instanceId, { inPool: true, state: 'resumed', ...m }])),
    poolHomes: new Map(), instanceHomes: new Map(), recycling: new Set(), stopped: [], dataDir,
    instanceAlive: () => true,
    savePoolIds() {},
    noteRespawn() {},
    getActivitiesByInstance: () => [],
    activities: { hasActivities: (id) => self.getActivitiesByInstance(id).length > 0 },
    registry: { getById: () => null },
    async stop(id) { self.stopped.push(id); },
  };
  for (const n of ['recycleStalePoolMember', 'poolMemberFits', 'claimFromPool']) self[n] = LifecycleEngine.prototype[n].bind(self);
  return self;
}

test('pool: a member warmed for a user is that user\'s only; one from before App Homes is replaced, never handed out', () => {
  const self = poolSelf([
    { instanceId: 't-1', appId: 'com.aura.terminal', pid: 1 },
    { instanceId: 't-2', appId: 'com.aura.terminal', pid: 2, runAs: 'user', uid: 1000, gid: 1000 },
  ]);
  self.poolHomes.set('t-2', 'default');
  assert.equal(self.claimFromPool('com.aura.terminal', 'u-bob', { ...OWNER_SESSION, range: 'user', uid: 1001, gid: 1001, userId: 'u-bob' }), null, 'warmed for the owner: never bob\'s');
  assert.deepEqual(self.stopped, ['t-1'], 'the pre-App-Home member is replaced');
  const got = self.claimFromPool('com.aura.terminal', 'default', OWNER_SESSION);
  assert.equal(got.instanceId, 't-2');
  assert.equal(got.owner, 'default');
  // A global App Home ('') is anyone's.
  self.instances.set('g-1', { instanceId: 'g-1', appId: 'org.g', inPool: true, state: 'resumed', pid: 3 });
  self.poolHomes.set('g-1', '');
  assert.equal(self.claimFromPool('org.g', 'u-bob', { uid: 0, gid: 0, range: 'root' }).owner, 'u-bob');
});

test('pool (Finding A): a member latched to another identity is rejected and replaced, never handed out', () => {
  // Live 2026-11-30: com.aura.terminal-8, warmed as root inside the deploy window, was handed to the owner after the apply.
  const self = poolSelf([
    { instanceId: 't-8', appId: 'com.aura.terminal', pid: 8, runAs: 'root', uid: 0, gid: 0 },
    { instanceId: 't-9', appId: 'com.aura.terminal', pid: 9, runAs: 'user', uid: 1001, gid: 1001 },
  ]);
  self.poolHomes.set('t-8', 'default').set('t-9', 'default');
  assert.equal(self.claimFromPool('com.aura.terminal', 'default', OWNER_SESSION), null, 'neither root nor another uid');
  assert.deepEqual(self.stopped.sort(), ['t-8', 't-9'], 'both misfits are reconciled');
  // Unknown identity (no installation, user without an active identity): none handed out, none stopped.
  const u = poolSelf([{ instanceId: 't-3', appId: 'com.aura.terminal', pid: 3, runAs: 'user', uid: 1000, gid: 1000 }]);
  u.poolHomes.set('t-3', 'default');
  assert.equal(u.claimFromPool('com.aura.terminal', 'default', null), null);
  assert.deepEqual(u.stopped, []);
  // A member someone holds a window on is never stopped by the reconcile.
  const held = poolSelf([{ instanceId: 't-4', appId: 'com.aura.terminal', pid: 4, runAs: 'root', uid: 0, gid: 0 }]);
  held.poolHomes.set('t-4', 'default');
  held.getActivitiesByInstance = () => [{ activityId: 't-4#1' }];
  assert.equal(held.claimFromPool('com.aura.terminal', 'default', OWNER_SESSION), null);
  assert.deepEqual(held.stopped, []);
  // A claimed (non-pool) root Terminal is never touched (terminal-6/-8 on live).
  const claimed = poolSelf([{ instanceId: 't-6', appId: 'com.aura.terminal', pid: 6, runAs: 'root', uid: 0, gid: 0, inPool: false, owner: 'default' }]);
  assert.equal(claimed.claimFromPool('com.aura.terminal', 'default', OWNER_SESSION), null);
  assert.deepEqual(claimed.stopped, []);
  // The matching member is handed out.
  const ok = poolSelf([{ instanceId: 't-10', appId: 'com.aura.terminal', pid: 10, runAs: 'user', uid: 1000, gid: 1000 }]);
  ok.poolHomes.set('t-10', 'default');
  assert.equal(ok.claimFromPool('com.aura.terminal', 'default', OWNER_SESSION).instanceId, 't-10');
});

test('pool (Finding A): inside the deploy window a root member fits only while the owner\'s Private Home is root\'s', () => {
  assert.equal(sessionHostEffectiveIdentity(OWNER_SESSION, { kind: 'private', hostPath: '/nonexistent-home' }, () => true), OWNER_SESSION, 'home not root\'s: the session identity');
  const home = mkdtempSync(join(tmpdir(), 'pool-home-'));   // the tests run as root: a root-owned home
  if (statSync(home).uid !== 0) return;
  assert.equal(sessionHostEffectiveIdentity(OWNER_SESSION, { kind: 'private', hostPath: home }, () => false), null, 'window closed: not started');
  assert.equal(sessionHostEffectiveIdentity(OWNER_SESSION, { kind: 'private', hostPath: home }, () => true).uid, 0, 'window open: root');
  assert.equal(sessionHostEffectiveIdentity({ ...OWNER_SESSION, userId: 'u-bob', range: 'user' }, { kind: 'private', hostPath: home }, () => true).uid, 1000, 'never a member\'s');
  // A root member warmed in the window, claimed after the apply (window closed): rejected.
  const self = poolSelf([{ instanceId: 't-8', appId: 'com.aura.terminal', pid: 8, runAs: 'root', uid: 0, gid: 0 }]);
  self.poolHomes.set('t-8', 'default');
  self.instanceHomes.set('t-8', { kind: 'private', hostPath: home });
  assert.equal(self.claimFromPool('com.aura.terminal', 'default', OWNER_SESSION), null);
  assert.deepEqual(self.stopped, ['t-8']);
  assert.equal(poolMemberIdentityMatches({ runAs: 'root', uid: 0, gid: 0 }, { uid: 0, gid: 0, range: 'root' }), true);
  assert.equal(poolMemberIdentityMatches({ runAs: 'app', uid: 1000, gid: 1000 }, OWNER_SESSION), false, 'runAs kind counts too');
});

test('pool refill backoff: bounded exponential, then paused (no docker run per reconcile tick)', async () => {
  assert.equal(refillBackoffDelay(1), REFILL_BACKOFF_BASE_MS);
  assert.equal(refillBackoffDelay(2), 2 * REFILL_BACKOFF_BASE_MS);
  for (let f = 1; f < REFILL_MAX_FAILURES; f++) assert.ok(refillBackoffDelay(f) <= REFILL_BACKOFF_MAX_MS);
  assert.equal(refillBackoffDelay(REFILL_MAX_FAILURES), null, 'paused');
  // scheduleRefill (the supervisor's): one failed spawn, then nothing until the delay passed, however often the reconciler asks.
  const spawns = [];
  let spawn = async (appId) => { spawns.push(appId); throw new Error('docker run failed (status=125)'); };
  const sup = createServiceSupervisor({
    catalog: { getManifest: () => ({ id: 'com.aura.terminal', warmPool: 1, instanceMode: 'multi' }), getManifests: () => [], isEnabled: () => true },
    lifecycle: { refillPaused: () => false, poolSize: () => 0, spawnPoolMember: (appId) => spawn(appId) },
    setup: null,
  });
  sup.skipBlocked = () => false;
  const self = { get refillBackoff() { return sup.refillBackoff; }, set spawnInstance(fn) { spawn = fn; } };
  const schedule = (appId) => sup.scheduleRefill(appId);
  const warn = console.warn; console.warn = () => {};
  try {
    schedule('com.aura.terminal');
    await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 20; i++) schedule('com.aura.terminal');
    await new Promise((r) => setImmediate(r));
    assert.equal(spawns.length, 1, 'one spawn, then the backoff holds');
    assert.equal(self.refillBackoff.get('com.aura.terminal').failures, 1);
    self.refillBackoff.get('com.aura.terminal').notBefore = 0;   // the delay passed
    schedule('com.aura.terminal');
    await new Promise((r) => setImmediate(r));
    assert.equal(spawns.length, 2);
    self.refillBackoff.set('com.aura.terminal', { failures: REFILL_MAX_FAILURES - 1, notBefore: 0 });
    schedule('com.aura.terminal');
    await new Promise((r) => setImmediate(r));
    assert.equal(self.refillBackoff.get('com.aura.terminal').notBefore, Infinity, 'capped: paused');
    self.spawnInstance = async () => 'com.aura.terminal-9';
    self.refillBackoff.get('com.aura.terminal').notBefore = 0;
    schedule('com.aura.terminal');
    await new Promise((r) => setImmediate(r));
    assert.equal(self.refillBackoff.has('com.aura.terminal'), false, 'a successful spawn resets it');
  } finally { console.warn = warn; }
});

test('homeRequirements: plain, serializable data per context and mode (5b requirementsOf, D85 A5)', async () => {
  const { homeRequirements } = await import('../dist/homes/HomeResolver.js');
  const app = homeRequirements({ executionContext: 'application' });
  assert.deepEqual(app, { executionContext: 'application', capabilities: {}, installation: true, principal: false, nonRootTarget: false, jumpAuthorization: false });
  assert.deepEqual(JSON.parse(JSON.stringify(app)), app);
  assert.deepEqual(homeRequirements({ executionContext: 'terminal-session' }).capabilities, { isolation: 'namespace' });
  const priv = homeRequirements({ executionContext: 'jump' });
  assert.deepEqual([priv.jumpHomeMode, priv.capabilities, priv.nonRootTarget], ['private', { sessionExec: true, privateHomeSession: true }, true]);
  const appJump = homeRequirements({ executionContext: 'jump', jumpHomeMode: 'app' });
  assert.deepEqual([appJump.capabilities, appJump.jumpAuthorization, appJump.nonRootTarget], [{ sessionExec: true }, true, false]);
});

test("5-main (VM finding): core finds its worker scripts when another build bundled it", async () => {
  const { coreWorkerPath } = await import("../dist/system/workerPath.js");
  const { realpathSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const real = (p) => realpathSync(p);
  const dist = (f) => real(fileURLToPath(new URL(`../dist/${f}`, import.meta.url)));
  // From core's own dist: next to the caller.
  const here = new URL("../dist/identity/ownershipApply.js", import.meta.url).href;
  assert.equal(real(coreWorkerPath(here, "ownershipApplyWorker.js", "ownership-apply")), dist("identity/ownershipApplyWorker.js"));
  // From a bundle elsewhere (the shell's chunks): through the declared export, to the real dist file.
  const bundled = new URL("../../shell/dist-prod/server/chunks/x.mjs", import.meta.url).href;
  assert.equal(real(coreWorkerPath(bundled, "ownershipApplyWorker.js", "ownership-apply")), dist("identity/ownershipApplyWorker.js"));
  assert.equal(real(coreWorkerPath(bundled, "homeSeedWorker.js", "home-seed")), dist("sessions/homeSeedWorker.js"));
  // Nothing found: an error, never another file.
  assert.throws(() => coreWorkerPath("file:///nonexistent/x.js", "ownershipApplyWorker.js", "ownership-apply"));
});

test("5-main (VM finding): <data>/aura/secrets is 0700, also when a first writer created it open; parents keep their mode", async () => {
  const { ensurePrivateDir } = await import("../dist/system/privateDir.js");
  const { InstanceTokens } = await import("../dist/app-manager/InstanceTokens.js");
  const { mkdtempSync, mkdirSync, statSync, chmodSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const mode = (p) => statSync(p).mode & 0o777;
  const root = mkdtempSync(join(tmpdir(), "aura-secrets-"));
  // Fresh: the parent /data/aura keeps the default mode, the secrets dir is 0700.
  ensurePrivateDir(join(root, "aura", "secrets"));
  assert.equal(mode(join(root, "aura", "secrets")), 0o700);
  assert.notEqual(mode(join(root, "aura")) & 0o055, 0, "the parent is not made private");
  // An install whose first writer created it open is repaired.
  const open = join(root, "b", "secrets");
  mkdirSync(open, { recursive: true }); chmodSync(open, 0o755);
  ensurePrivateDir(open);
  assert.equal(mode(open), 0o700);
  // The instance-token key (the first writer on a fresh install) goes through it.
  const c = join(root, "c");
  new InstanceTokens(join(c, "aura", "secrets", "instance-token.key")).mint("a-1");
  assert.equal(mode(join(c, "aura", "secrets")), 0o700);
  assert.equal(mode(join(c, "aura", "secrets", "instance-token.key")), 0o600);
  // An existing key in an open store: the next process repairs the store at its first read.
  chmodSync(join(c, "aura", "secrets"), 0o755);
  new InstanceTokens(join(c, "aura", "secrets", "instance-token.key")).mint("a-2");
  assert.equal(mode(join(c, "aura", "secrets")), 0o700, "repaired with the key already there");
});

// @security-test inv.shell-private-state (secrets/ stays 0700 when the state dir is repaired)
test("C13 P5: boot repairs exactly a pre-fix 0700/0750 state dir <data>/aura to 0755; anything else is left as it is", async () => {
  const { repairStateDirMode } = await import("../dist/system/privateDir.js");
  const { mkdtempSync, mkdirSync, statSync, chmodSync, symlinkSync, lstatSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const mode = (p) => statSync(p).mode & 0o7777;
  const me = process.getuid();
  const mk = (m) => { const d = mkdtempSync(join(tmpdir(), "aura-statedir-")); mkdirSync(join(d, "aura", "secrets"), { recursive: true, mode: 0o700 }); chmodSync(join(d, "aura"), m); return d; };
  // The pre-fix shape (installer write-data: recursive 0700 mkdir of secrets/): repaired, the secrets dir stays 0700.
  const pre = mk(0o700);
  assert.equal(repairStateDirMode(pre, me), "repaired");
  assert.equal(mode(join(pre, "aura")), 0o755);
  assert.equal(mode(join(pre, "aura", "secrets")), 0o700, "only the state dir itself changes");
  assert.equal(repairStateDirMode(pre, me), "unchanged", "idempotent");
  // The older pre-fix shape (the infra seed store's recursive 0750 mkdir first): repaired too.
  const seedFirst = mk(0o750);
  assert.equal(repairStateDirMode(seedFirst, me), "repaired");
  assert.equal(mode(join(seedFirst, "aura")), 0o755);
  // Another mode is the operator's: never touched (neither narrowed nor widened).
  for (const m of [0o755, 0o711, 0o751, 0o1700, 0o2750]) {
    const d = mk(m);
    assert.equal(repairStateDirMode(d, me), "unchanged", m.toString(8));
    assert.equal(mode(join(d, "aura")), m, m.toString(8));
  }
  // Another owner than the expected one (root on the shell): left as it is.
  const other = mk(0o700);
  assert.equal(repairStateDirMode(other, me + 1), "unchanged");
  assert.equal(mode(join(other, "aura")), 0o700);
  // A link in place of the state dir is never followed, its target never changed.
  const target = mk(0o700);
  const linked = mkdtempSync(join(tmpdir(), "aura-statedir-link-"));
  symlinkSync(join(target, "aura"), join(linked, "aura"));
  assert.equal(repairStateDirMode(linked, me), "unchanged");
  assert.equal(lstatSync(join(linked, "aura")).isSymbolicLink(), true);
  assert.equal(mode(join(target, "aura")), 0o700, "the link target is untouched");
  // No state dir (a fresh volume before the first write): nothing created.
  const empty = mkdtempSync(join(tmpdir(), "aura-statedir-none-"));
  assert.equal(repairStateDirMode(empty, me), "unchanged");
  assert.throws(() => statSync(join(empty, "aura")));
});

// ─── fresh install (R1.1, owner 2026-11-29): generic home provisioning ───
// A fresh install's first boot must leave the owner a Terminal with no host
// command: the Private Home is born as its user's mapped uid:gid (D70), never
// pre-created as root; an existing home is never changed (D5 flow); links are
// refused, never followed. The VM half is e2e hardening/phase5/fresh-install-home.

const REPO = new URL('../../../', import.meta.url).pathname;
const SEED = join(REPO, 'os/home-seed');
const TERM_OWNER = { executionContext: 'terminal-session', userId: 'default', principal: OWNER, appIdentity: { uid: 1000, gid: 1000 } };

/** A data dir as a fresh install's first boot leaves it (os/boot.sh: the master's home only). */
function freshDataDir() {
  const d = tmp();
  chmodSync(d, 0o755);
  mkdirSync(join(d, 'aura/home/master'), { recursive: true });
  return d;
}

test('fresh install: no boot step pre-creates a Private Home (as root): only the master\'s home', () => {
  for (const file of ['os/boot.sh', 'Dockerfile']) {
    const text = readFileSync(join(REPO, file), 'utf-8');
    const mkdirs = text.split('\n').flatMap((l) => l.split(/&&|;/)).filter((c) => /\bmkdir\b/.test(c) && /\/data\/aura\/home\b/.test(c));
    // os/boot.sh creates the master's home; the Dockerfile may create none at all (R3 removed its runtime stage).
    if (file === 'os/boot.sh') assert.ok(mkdirs.length > 0, `${file}: still creates the master's home`);
    for (const c of mkdirs) {
      const homes = c.match(/\/data\/aura\/home\/[^\s"']*/g) ?? [];
      assert.deepEqual(homes, ['/data/aura/home/master'], `${file}: ${c.trim()}`);
    }
  }
});

test('fresh install: the owner\'s Private Home is born 1000:1000 0700, empty, seeded as uid 1000; the Terminal gate lets it start', async () => {
  const d = freshDataDir();
  const h = await resolver(d).resolve(req(TERM_OWNER));
  assert.equal(h.hostPath, join(d, 'aura/home/default'));
  assert.equal(owner(h.hostPath), '1000:1000', 'the owner\'s mapped uid:gid (D70), not root');
  assert.equal(mode(h.hostPath), 0o700);
  assert.deepEqual(readdirSync(h.hostPath), [], 'born empty');
  assert.equal(owner(join(d, 'aura/home')), '0:0', 'the homes root stays root\'s');
  assert.equal(ownerHomeAwaitsOwnership(h, 'default'), false, 'no ownership apply needed: no host command');
  // Its files come from the seed, written as that identity (never as root into a user's home).
  const seed = join(d, 'seed');
  cpSync(SEED, seed, { recursive: true });
  const r = seedHomeAs(seed, h.hostPath);
  assert.ok(r.copied.includes('AGENTS.md'), JSON.stringify(r));
  for (const f of r.copied) assert.equal(owner(join(h.hostPath, f)), '1000:1000', f);
  // A second resolve (the next start) changes nothing.
  chmodSync(h.hostPath, 0o750);
  await resolver(d).resolve(req(TERM_OWNER));
  assert.equal(mode(h.hostPath), 0o750, 'an existing home is never changed');
});

test('fresh install: a member\'s Private Home is born the same way, as the member\'s uid:gid (user range), 0700', async () => {
  const d = freshDataDir();
  const h = await resolver(d).resolve(req({ executionContext: 'terminal-session', userId: 'u-bob', principal: MEMBER, appIdentity: { uid: 100000, gid: 100000 } }));
  assert.equal(h.hostPath, join(d, 'aura/home/u-bob'));
  assert.equal(owner(h.hostPath), '100000:100000');
  assert.equal(mode(h.hostPath), 0o700);
  assert.equal(ownerHomeAwaitsOwnership(h, 'u-bob'), false);
  // An App Home of the same fresh install: the same step, its app identity.
  const a = await resolver(d).resolve(req({ environmentScope: 'user', userId: 'u-bob' }));
  assert.equal(owner(a.hostPath), '200001:200001');
  assert.equal(mode(a.hostPath), 0o700);
});

test('fresh install: an existing root-owned Private Home is left alone (no recursive chown); the gate still refuses with the hint', async () => {
  const d = freshDataDir();
  const home = join(d, 'aura/home/default');
  mkdirSync(join(home, '.claude'), { recursive: true });
  chmodSync(home, 0o755);
  writeFileSync(join(home, '.claude', 'settings.json'), '{}');
  const h = await resolver(d).resolve(req(TERM_OWNER));
  assert.equal(owner(home), '0:0', 'left to the reviewed ownership apply (D5, D70)');
  assert.equal(mode(home), 0o755);
  assert.equal(owner(join(home, '.claude', 'settings.json')), '0:0', 'nothing inside changed');
  assert.equal(ownerHomeAwaitsOwnership(h, 'default'), true, 'the stream T gate refuses the uid-1000 Terminal');
  const msg = ownershipPendingMessage('com.aura.terminal');
  assert.match(msg, /aura admin homes ownership --dry-run/);
  assert.match(msg, /--apply <digest>/);
  assert.match(msg, /No root fallback/);
});

test('fresh install: a link where a home or a parent belongs is refused, never followed (nothing chowned through it)', async () => {
  const d = freshDataDir();
  const outside = join(d, 'outside');
  mkdirSync(outside, { mode: 0o755 });
  // The home itself a link.
  symlinkSync(outside, join(d, 'aura/home/default'));
  await assert.rejects(resolver(d).resolve(req(TERM_OWNER)), (e) => e instanceof HomeDeniedError && e.reason === 'home-unsafe');
  assert.equal(owner(outside), '0:0', 'the link\'s target was not chowned');
  assert.equal(mode(outside), 0o755);
  // A file where the home belongs.
  writeFileSync(join(d, 'aura/home/u-bob'), '');
  await assert.rejects(resolver(d).resolve(req({ executionContext: 'terminal-session', userId: 'u-bob', principal: MEMBER, appIdentity: { uid: 100000, gid: 100000 } })),
    (e) => e.reason === 'home-unsafe');
  // The homes root a link: nothing is created through it.
  const d2 = tmp();
  mkdirSync(join(d2, 'aura'), { recursive: true });
  const elsewhere = join(d2, 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(d2, 'aura/home'));
  await assert.rejects(resolver(d2).resolve(req(TERM_OWNER)), (e) => e.reason === 'home-unsafe');
  assert.deepEqual(readdirSync(elsewhere), []);
  // A parent of an App Home a link.
  mkdirSync(join(d2, 'aura/apphomes'), { mode: 0o711 });
  symlinkSync(elsewhere, join(d2, 'aura/apphomes/inst-1'));
  await assert.rejects(resolver(d2).resolve(req({})), (e) => e.reason === 'home-unsafe');
  assert.deepEqual(readdirSync(elsewhere), []);
  assert.throws(() => ensureHomeDir(d2, `${d2}/aura/home/../apphomes/x`, APP), (e) => e.reason === 'home-unsafe', 'an unnormalized path is refused');
});
