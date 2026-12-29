// G-A (D139 mapping, app-profiles-setup-review.md §10.2 row 2 / §10.4; found by verification at R4 RC7 8389ba41).
//
// Rule (D9 / 5-main item 3, D102, D139 "a profile must never lower the approval level a request would
// get elsewhere"; the one list: core auth/privileged.ts): an `app.setup.apply` whose payload ADDS anything that installing the app
// (shell lib/approvals/display.ts `installRisks` / `installLevel`: `fresh`, class of nexus.install = forced)
// or an admin grant (shell lib/approvals/admin.ts `grantLevel` / `manifestEditLevel`: `fresh`) would ask the
// password for, is itself `forced` + `fresh`: sidecars.privileged, sidecars.anyImage, the docker tool, `*`,
// `#`, Context keys, and every GrantStore-privileged permission.
// Before the fix `setupApplyClass` was forced/fresh only for the Private Home, a home sidecar or root, so
// these profiles got a `session`, deferrable (holdable) approval.
//
//   node --test test/setup-approval-level.test.mjs     (after tsc; valkey-server on PATH)
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as core from '../dist/index.js';
import { endOverlayGrants, landOverlay, readManifestOverlay, writeManifestOverlay } from '../dist/catalog/index.js';
import { AppManifestSchema } from '../dist/types/manifest.js';
import { RUNTIME_FEATURE_IDS } from '../dist/runtimes/ari.js';
import { kvHarness, world, OPERATOR, OWNER } from './setup-verify-world.mjs';

const payload = (adds) => ({
  appId: 'com.example.ops', installationId: 'inst-1', profile: 'ops', configDigest: `sha256:${'a'.repeat(64)}`, grantDigest: `sha256:${'b'.repeat(64)}`,
  adds: { permissions: [], tools: [], context: [], homePrivate: false, homePrivateSidecars: [], ...adds },
});

/**
 * What install or an admin grant asks the password for (mirrors shell display.ts:19-20 RISKY_TOOLS /
 * RISKY_PERMISSIONS and installRisks:98-118; the shell twin of this suite compares against the real
 * functions). Each entry: the payload part a profile overlay would add.
 */
const HIGH_RISK_ADDS = [
  ['permission apps.view (GrantStore-privileged, app access)', { permissions: ['apps.view'] }],
  ['permission credential.read:TOKEN (GrantStore-privileged)', { permissions: ['credential.read:TOKEN'] }],
  ['permission system.kv.os.theme.write (GrantStore-privileged)', { permissions: ['system.kv.os.theme.write'] }],
  ['permission sidecars.privileged', { permissions: ['sidecars.privileged'] }],
  ['permission sidecars.anyImage', { permissions: ['sidecars.anyImage'] }],
  ['permission apps.mount', { permissions: ['apps.mount'] }],
  ['permission sidecars.mounts', { permissions: ['sidecars.mounts'] }],
  ['permission apps.port', { permissions: ['apps.port'] }],
  ['permission terminal.sessions.input (GrantStore-privileged)', { permissions: ['terminal.sessions.input'] }],
  ['permission notifications.popup (GrantStore-privileged)', { permissions: ['notifications.popup'] }],
  ['tool docker', { tools: ['docker'] }],
  ['tool * (every tool)', { tools: ['*'] }],
  ['tool # (all except named)', { tools: ['#'] }],
  ['context key OPENAI_API_KEY', { context: ['OPENAI_API_KEY'] }],
];

test('G-A pure: every high-risk item a profile adds makes app.setup.apply forced + fresh (as install/admin would)', () => {
  const wrong = [];
  for (const [name, adds] of HIGH_RISK_ADDS) {
    const p = payload(adds);
    const got = { class: core.approvalClassOf('app.setup.apply', p), fresh: core.setupApplyNeedsFresh(p) };
    if (got.class !== 'forced' || got.fresh !== true) wrong.push(`${name}: class=${got.class} fresh=${got.fresh}`);
  }
  assert.deepEqual(wrong, [], `setup approvals weaker than install/admin for:\n  ${wrong.join('\n  ')}`);
});

test('G-A control: a profile adding only plain items stays deferrable + session (a fix must not over-tighten)', () => {
  const p = payload({ permissions: ['network.internet'], tools: ['git', 'jq'] });
  assert.equal(core.approvalClassOf('app.setup.apply', p), 'deferrable');
  assert.equal(core.setupApplyNeedsFresh(p), false);
  // The existing forced parts stay forced.
  assert.equal(core.setupApplyNeedsFresh(payload({ homePrivate: true })), true);
});

// ── through the resolver: the payload the engine really builds ──────────────

const ALL = Object.fromEntries(RUNTIME_FEATURE_IDS.map((id) => [id, 'supported']));
const nothingHeld = {
  runtimeFeatures: (id) => (id === 'container' ? ALL : null), defaultRuntime: () => 'container',
  isAuthorized: () => false, capability: () => ({ installed: true, granted: false }), policy: () => null,
};
const opsApp = (overlay) => AppManifestSchema.parse({
  id: 'com.example.ops', name: 'Ops', version: '1.0.0', sandbox: 'container', auraContract: 1,
  permissions: ['apps.list'], tools: ['git'],
  services: [{ name: 'worker', image: 'example/worker:1' }],
  profiles: [{ id: 'basic', title: 'Basic', overlay: {} }, { id: 'ops', title: 'Ops', overlay }],
});
const desired = (profile) => ({ v: 1, setupVersion: 0, profile, values: {}, secrets: {}, overrides: {}, updatedAt: '2026-12-03T00:00:00Z', updatedBy: 'user:default' });

test('G-A resolver: a profile overlay adding sidecars.privileged, docker, * and a Context key builds a forced + fresh payload', () => {
  const m = opsApp({ permissions: ['sidecars.privileged'], tools: ['docker', '*'], context: ['OPENAI_API_KEY'] });
  const r = core.resolveEffective({ appId: m.id, installationId: 'inst-1', userId: 'default', manifest: m, desired: desired('ops'), userDesired: null }, nothingHeld);
  const p = core.setupApplyPayload(r, m);
  assert.ok(p, `the overlay adds privileges, so an approval payload exists (blocking: ${JSON.stringify(r.blocking?.map((b) => b.error))})`);
  assert.deepEqual([p.adds.permissions, p.adds.tools, p.adds.context], [['sidecars.privileged'], ['*', 'docker'], ['OPENAI_API_KEY']], 'the engine sees what the profile adds');
  assert.deepEqual({ class: core.approvalClassOf('app.setup.apply', p), fresh: core.setupApplyNeedsFresh(p) }, { class: 'forced', fresh: true },
    'a profile must not lower the approval level installing/granting the same items gets (D9 fresh, D139)');
});

// ── the real engine (SetupService over real valkey, D102 approval store, GrantStore) ──

const h = kvHarness();
before(() => h.start());
after(() => h.stop());
beforeEach(() => h.reset());

const SESSION_ONLY = { kind: 'user', userId: 'default', sessionId: 'sess-no-password', fresh: false };

for (const [name, overlay] of [
  ['sidecars.privileged', { permissions: ['sidecars.privileged'] }],
  ['the docker tool', { tools: ['docker'] }],
  ['a Context key', { context: ['OPENAI_API_KEY'] }],
]) {
  test(`G-A engine: a profile adding ${name}: the app.setup.apply record is forced + fresh; a password-less approve and a hold are refused`, async () => {
    const w = await world(h, opsApp(overlay));
    const r = await w.svc.apply(w.appId, { profile: 'ops' }, OWNER);
    assert.equal(r.status, 'on-hold', JSON.stringify(r.error));
    const rec = await h.approvals.get(r.approvalId);
    const observed = { level: rec.level, class: rec.class };
    // Evidence first: what a session-only owner click and a "Later" do today.
    const hold = await h.approvals.hold(r.approvalId, SESSION_ONLY);
    const approve = await h.approvals.approve(r.approvalId, SESSION_ONLY);
    let after = null;
    if (approve.ok) {
      const done = await w.svc.resume(w.appId, OWNER);
      await w.svc.settled?.();
      after = { status: done.status, state: (await w.summary())?.state, grants: (await h.grants.listFor({ kind: 'app', id: w.appId })).map((g) => g.permission) };
    }
    assert.deepEqual(
      { level: observed.level, class: observed.class, holdOk: hold.ok, approveWithoutPassword: approve.ok },
      { level: 'fresh', class: 'forced', holdOk: false, approveWithoutPassword: false },
      `observed: ${JSON.stringify({ observed, hold, approve: { ok: approve.ok, reason: approve.reason }, after })}`,
    );
  });
}

// D15b: approving app.setup.apply again (`aura app setup <app> --resume`) restores a revoked item; when the
// item is high-risk that approval follows the same fresh rule as the first one.
test('G-A engine (D15b re-grant): the owner revokes docker a profile added; the re-authorizing approval is forced + fresh again', async () => {
  const w = await world(h, opsApp({ tools: ['docker'] }));
  const r = await w.svc.apply(w.appId, { profile: 'ops' }, OWNER);
  assert.equal((await h.approvals.approve(r.approvalId, OPERATOR)).ok, true);
  assert.equal((await w.svc.resume(w.appId, OWNER)).status, 'ready');
  w.overlayRevokedTools.add('docker');
  await w.svc.recheck(w.appId, { by: 'operator' });
  assert.equal((await w.summary()).state, 'blocked');
  const again = await w.svc.apply(w.appId, { profile: 'ops' }, OWNER);
  assert.equal(again.status, 'on-hold', JSON.stringify(again.error));
  const rec = await h.approvals.get(again.approvalId);
  assert.deepEqual(rec.payload.adds.tools, ['docker'], 'the re-grant asks for the revoked item');
  assert.deepEqual({ level: rec.level, class: rec.class }, { level: 'fresh', class: 'forced' });
  assert.equal((await h.approvals.approve(again.approvalId, SESSION_ONLY)).ok, false, 'no re-grant without the password');
  assert.equal((await h.approvals.approve(again.approvalId, OPERATOR)).ok, true);
  assert.equal((await w.svc.resume(w.appId, OWNER)).status, 'ready');
  assert.equal(w.overlayRevokedTools.has('docker'), false, 'the consumed approval granted it again');
});

test('G-A engine control (D15b re-grant): a revoked plain tool is re-authorized with a session, deferrable approval', async () => {
  const w = await world(h, opsApp({ tools: ['jq'] }));
  const r = await w.svc.apply(w.appId, { profile: 'ops' }, OWNER);
  await h.approvals.approve(r.approvalId, OPERATOR);
  assert.equal((await w.svc.resume(w.appId, OWNER)).status, 'ready');
  w.overlayRevokedTools.add('jq');
  await w.svc.recheck(w.appId, { by: 'operator' });
  const again = await w.svc.apply(w.appId, { profile: 'ops' }, OWNER);
  assert.equal(again.status, 'on-hold', JSON.stringify(again.error));
  const rec = await h.approvals.get(again.approvalId);
  assert.deepEqual({ level: rec.level, class: rec.class }, { level: 'session', class: 'deferrable' });
});

test('a revoke of what only the approved profile adds outlives an uninstall that keeps the data: the reinstall is blocked until the owner approves it again', async () => {
  const w = await world(h, opsApp({ permissions: ['network.internet'], tools: ['jq'] }));
  const r = await w.svc.apply(w.appId, { profile: 'ops' }, OWNER);
  await h.approvals.approve(r.approvalId, OPERATOR);
  assert.equal((await w.svc.resume(w.appId, OWNER)).status, 'ready');

  // The user copy's real overlay behind the world's revokes: the owner takes both back.
  const root = mkdtempSync(join(tmpdir(), 'aura-landing-setup-'));
  const user = { id: 'user', appsDir: join(root, 'apps') };
  mkdirSync(user.appsDir);
  const overlay = join(root, 'overlay');
  writeManifestOverlay(overlay, 'user', w.appId, { v: 1, tools: { add: [], remove: ['jq'] }, permissions: { add: [], remove: ['network.internet'] } });
  const readRevokes = () => {
    const o = readManifestOverlay(overlay, 'user', w.appId);
    w.overlayRevoked = new Set(o?.permissions?.remove ?? []);
    w.overlayRevokedTools = new Set(o?.tools?.remove ?? []);
  };
  readRevokes();
  assert.equal((await w.svc.recheck(w.appId, { by: 'operator' }), await w.summary()).state, 'blocked');

  // Uninstall (data kept), then a reinstall of the same origin: the installation and its approved setup go on.
  const { source, originId } = await h.registry.getInstallation(w.installationId);
  endOverlayGrants(overlay, 'user', w.appId);
  await h.registry.reserve(w.installationId);
  landOverlay(overlay, [user], 'user', w.manifest);
  await h.registry.reactivate({ installationId: w.installationId, originId, source });
  readRevokes();
  w.restart();
  await w.svc.recheck(w.appId, { by: 'operator' });
  assert.notEqual((await w.summary()).state, 'ready', 'the kept approval does not bring them back');
  assert.equal((await w.gate()).ok, false);

  const restored = [];
  w.deps.grants.restorePermission = async (g) => { restored.push(g); w.overlayRevoked.delete(g.permission); };
  w.deps.grants.restoreTool = async (g) => { restored.push(g); w.overlayRevokedTools.delete(g.tool); };
  w.manifest = { ...w.manifest, scopeId: 'user' };
  const again = await w.svc.apply(w.appId, { profile: 'ops' }, OWNER);
  assert.equal(again.status, 'on-hold', JSON.stringify(again.error));
  const { adds } = (await h.approvals.get(again.approvalId)).payload;
  assert.deepEqual([adds.permissions, adds.tools], [['network.internet'], ['jq']], 'the owner is asked for exactly these');
  await h.approvals.approve(again.approvalId, OPERATOR);
  assert.equal((await w.svc.resume(w.appId, OWNER)).status, 'ready');
  assert.deepEqual(restored, [{ appId: w.appId, permission: 'network.internet', scope: 'user' }, { appId: w.appId, tool: 'jq', scope: 'user' }]);
});

test('G-A engine control: an operator approval still works for the high-risk profile (only the level changes)', async () => {
  const w = await world(h, opsApp({ permissions: ['sidecars.privileged'], tools: ['docker'] }));
  const r = await w.svc.apply(w.appId, { profile: 'ops' }, OWNER);
  assert.equal(r.status, 'on-hold', JSON.stringify(r.error));
  assert.equal((await h.approvals.approve(r.approvalId, OPERATOR)).ok, true);
  const done = await w.svc.resume(w.appId, OWNER);
  assert.ok(['ready', 'initializing'].includes(done.status), JSON.stringify(done.error));
});
