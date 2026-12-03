// D108 P3v (7c integration verification): the real engine over real records, P9 through the
// INT adapter. Owner items: 2 Private Home revocation, 3 the effective sidecar configuration
// (engine side), 4 initialization retry safety, 5 restart reconciliation, 6 decision 13,
// 7 decision 12. World: setup-verify-world.mjs.
//
//   node tools/run-tests.mjs --only=packages/core
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { AppManifestSchema } from '../dist/types/manifest.js';
import { payloadHash } from '../dist/approvals/state.js';
import { MAX_INIT_ATTEMPTS } from '../dist/index.js';
import { kvHarness, world, fakeStarter, until, openWebui, OPERATOR, OWNER, TERMINAL } from './setup-verify-world.mjs';

const h = kvHarness();
before(() => h.start());
after(() => h.stop());
beforeEach(() => h.reset());

const BASE = { name: 'Tools', version: '1.0.0', auraContract: 1 };
const profiled = (profiles, over = {}) => AppManifestSchema.parse({ id: 'com.example.tools', ...BASE, profiles, ...over });
const owui = (over = {}) => AppManifestSchema.parse({ ...openWebui(), ...over });
const okStarter = () => fakeStarter({ onSetup: () => ({ ok: true }) });

/** Open WebUI set up with `personal-private`: approved (operator for the owner), initialized, ready. */
async function privateOwui(o = {}) {
  const w = await world(h, owui(), { starter: okStarter(), ...o });
  const r = await w.svc.apply(w.appId, { profile: 'personal-private' }, OWNER);
  assert.equal(r.status, 'on-hold', JSON.stringify(r.error));
  const rec = await h.approvals.get(r.approvalId);
  assert.deepEqual([rec.class, rec.payload.adds.homePrivate, rec.payload.adds.homePrivateSidecars], ['forced', true, ['terminal']]);
  assert.equal((await h.approvals.approve(r.approvalId, OPERATOR)).ok, true);
  const done = await w.svc.resume(w.appId, OWNER);
  await w.svc.settled();
  assert.ok(['ready', 'initializing'].includes(done.status), JSON.stringify(done.error));
  assert.equal((await w.summary()).state, 'ready');
  w.stopped.length = 0;
  w.instances = [{ instanceId: `${w.appId}-1`, owner: 'default', runAs: 'user' }];
  w.sessions = [{ sessionId: 'sess-1', instanceId: `${w.appId}-1` }];
  return w;
}

// ── item 2: Private Home revocation ─────────────────────────────────────────

for (const [label, lose, restore] of [
  ['home.private revoked', (w) => w.revokeHome('home.private'), (w) => w.regrantHome('home.private')],
  ['home.private.sidecar:terminal revoked', (w) => w.revokeHome('home.private.sidecar:terminal'), (w) => w.regrantHome('home.private.sidecar:terminal')],
  ['D64 app-private-home = off', async (w) => { w.policy['app-private-home'] = 'off'; await w.svc.recheck(w.appId); }, async (w) => { w.policy['app-private-home'] = 'grant'; await w.svc.recheck(w.appId); }],
]) {
  test(`item 2: ${label}: instance, sidecars and sessions stopped, blocked, desired stays private, next start refused; re-authorized → ready without asking again`, async () => {
    const w = await privateOwui();
    const before = await w.summary();
    const record = await w.record();
    const creates = w.creates;
    w.svc.start();   // the BlockingWatcher: a grant change arrives as permissions:changed
    try {
      await lose(w);
      const s = await until(async () => ((await w.summary()).state === 'blocked' ? w.summary() : null));
      assert.ok(s, 'blocked');
      // D15/D15b amendment: a revoked Private Home grant names itself (kind grant) and how to re-authorize; a policy is no revocation.
      const grant = label.split(' ')[0];
      if (grant.startsWith('home.private')) {
        assert.ok(s.error.revoked.items.some((i) => i.kind === 'grant' && i.name === grant && i.regrant === `aura app setup ${w.appId} --resume`), JSON.stringify(s.error.revoked));
      } else {
        assert.equal(s.error.revoked, undefined, 'a D64 policy change is not reported as a revocation');
      }
      assert.equal(s.configDigest, before.configDigest, 'the digests stay those of the ready configuration');
      assert.deepEqual(w.stopped, [w.appId], 'the engine stops the workloads (instances with their sidecars)');
      await until(() => w.sessionsEnded.length > 0);
      assert.deepEqual(w.sessionsEnded, ['sess-1'], 'P9 teardown ends the sessions open in it');
      assert.deepEqual(w.instanceStops, [`${w.appId}-1`], 'and stops the instance running as the user');
      assert.ok(w.audits.some((a) => a.action === 'home.private.revoked'));
      const rec = await w.record();
      assert.equal(rec.profile, 'personal-private', 'desired stays private: never the App Home');
      assert.deepEqual(rec, record, 'the desired record is untouched');
      const g = await w.gate();
      assert.deepEqual([g.ok, g.block.error, g.block.category], [false, 'setup-blocked', 'needs-setup'], 'the next start is refused');
      assert.equal(w.svc.knownBlock(w.appId).error, 'setup-blocked');
      assert.equal(w.svc.manifestView(w.appId, w.manifest), w.manifest, 'a blocked app reads only its base');
      assert.equal(w.svc.effectiveHome(w.appId), null, 'no effective configuration while blocked');

      await restore(w);
      const back = await until(async () => ((await w.summary()).state === 'ready' ? w.summary() : null));
      assert.ok(back, 'ready again');
      assert.deepEqual([back.configDigest, back.grantDigest], [before.configDigest, before.grantDigest]);
      assert.equal(w.creates, creates, 'no approval asked again');
      assert.deepEqual(await w.record(), record, 'no value asked again');
      assert.equal((await w.gate()).ok, true);
    } finally {
      w.svc.stop();
    }
  });
}

// ── item 3: the effective sidecar configuration (engine and P9 facts) ───────

test('item 3: personal-private sets network instance and owner-environment only in its overlay: authorized; the view and P9\'s spawn facts carry it', async () => {
  const w = await privateOwui();
  const base = w.manifest;
  assert.equal(base.services.find((s) => s.name === 'webui').network, undefined, 'the base webui listens on the shared network');
  const view = w.svc.manifestView(w.appId, base);
  const svc = Object.fromEntries(view.services.map((s) => [s.name, s]));
  assert.equal(svc.webui.network, 'instance');
  assert.deepEqual([svc.terminal.home, svc.terminal.network], ['owner-environment', 'instance']);
  assert.equal(w.svc.effectiveHome(w.appId), 'private');
  // P9's spawn port (compose privateHomeForSpawn): facts from the effective view, re-checked at each start.
  const port = w.spawnPort();
  assert.equal(await port.homeEnvironmentFor(w.appId, 'default'), 'private');
  assert.equal(await port.sidecarAuthorized(w.appId, 'default', 'terminal'), true);
  assert.equal(await port.sidecarAuthorized(w.appId, 'default', 'webui'), false, 'webui is not an owner-environment sidecar');
  await assert.rejects(port.homeEnvironmentFor(w.appId, undefined), (e) => e.name === 'HomePrivateError', 'never for nobody (a pool member)');
  // The home port with the base manifest would refuse it: the overlay is what makes it authorized.
  assert.equal(await w.home.homePrivateAuthorized({ appId: w.appId, installationId: w.installationId, userId: 'default', manifest: base }), false);
  assert.equal(await w.home.homePrivateAuthorized({ appId: w.appId, installationId: w.installationId, userId: 'default', manifest: view }), true);
});

test('item 3: a Private Home profile that leaves the base shared listener is refused before any approval (fail closed)', async () => {
  const w = await world(h, owui(), { starter: okStarter() });
  const r = await w.svc.apply(w.appId, { profile: 'private-shared-listener' }, OWNER);
  assert.equal(r.status, 'refused');
  assert.equal(r.error.error, 'requirement-unsupported');
  assert.match(r.error.message, /webui/);
  assert.equal(w.creates, 0, 'no approval asked');
  assert.equal(await w.record(), null, 'nothing written');
  assert.equal(await w.summary(), null);
});

// ── item 4: initialization retry safety ─────────────────────────────────────

const hooked = () => profiled([{ id: 'p', title: 'P', overlay: {} }], { setup: { version: 1, fields: { url: { type: 'string', title: 'URL', default: 'x' } }, init: { hook: true, idempotent: true, timeoutSec: 30 } } });

test('item 4: an interrupted onSetup is called again with the same digest (next attempt); the interrupted run never marks ready', async () => {
  let release;
  const hang = new Promise((r) => { release = r; });
  const first = fakeStarter({ onSetup: () => hang.then(() => ({ ok: true })) });
  const w = await world(h, hooked(), { starter: first });
  const r = await w.svc.apply(w.appId, { profile: 'p' }, OWNER);
  assert.equal(r.status, 'initializing');
  const old = w.svc;
  // The kernel dies while onSetup runs; the new kernel retries.
  // The interrupted run's maintenance instance survives the restart (adopted): like LifecycleEngine.startMaintenance,
  // the retry's start is refused while it runs ("<app> runs: a maintenance start needs it stopped first").
  let leftover = true;
  const second0 = fakeStarter({ onSetup: () => ({ ok: true }) });
  const second = {
    calls: second0.calls,
    startMaintenance: (appId, opts) => (leftover
      ? { ok: false, error: { error: 'app-running', category: 'conflict', target: appId, message: `${appId} runs: a maintenance start needs it stopped first` } }
      : second0.startMaintenance(appId, opts)),
  };
  w.starter = second;
  const stopWorkloads = w.deps.stopWorkloads;
  w.deps.stopWorkloads = async (id) => { leftover = false; return stopWorkloads(id); };
  const svc = w.restart();
  await svc.recover();
  await svc.settled();
  const s = await w.summary();
  assert.equal(s.state, 'ready', JSON.stringify(s.error));
  assert.ok(w.stopped.includes(w.appId), 'the leftover maintenance instance is stopped before the retry');
  const a = first.calls.find((c) => c[0] === 'onSetup')[1];
  const b = second.calls.find((c) => c[0] === 'onSetup')[1];
  assert.equal(b.configDigest, a.configDigest, 'the same configuration');
  assert.equal(b.previousDigest, a.previousDigest);
  assert.deepEqual([a.attempt, b.attempt], [1, 2]);
  assert.equal(s.configDigest, a.configDigest);
  // The interrupted run finishes late: it does not write anything.
  release();
  await old.settled();
  const after = await w.summary();
  assert.deepEqual([after.state, after.updatedAt], ['ready', s.updatedAt], 'the stale run changed nothing');
});

test('item 4: a first setup of an app that runs although never ready (adopted from before the gate): stopped, then initialized', async () => {
  // Like LifecycleEngine.startMaintenance: refused while an instance of the app runs.
  let running = true;
  const inner = fakeStarter({ onSetup: () => ({ ok: true }) });
  const starter = {
    calls: inner.calls,
    startMaintenance: (appId, opts) => (running
      ? { ok: false, error: { error: 'app-running', category: 'conflict', target: appId, message: `${appId} runs: a maintenance start needs it stopped first` } }
      : inner.startMaintenance(appId, opts)),
  };
  const w = await world(h, hooked(), { starter });
  const stopWorkloads = w.deps.stopWorkloads;
  w.deps.stopWorkloads = async (id) => { running = false; return stopWorkloads(id); };
  const r = await w.svc.apply(w.appId, { profile: 'p' }, OWNER);
  await w.svc.settled();
  const s = await w.summary();
  assert.equal(s.state, 'ready', JSON.stringify([r.status, s.error]));
  assert.ok(w.stopped.includes(w.appId), 'the leftover instance is stopped before the maintenance start');
});

test('item 4: a failed init never becomes ready (no retry of an explicit failure, not on restart); the attempt cap gives setup-failed', async () => {
  let calls = 0;
  const w = await world(h, hooked(), { starter: fakeStarter({ onSetup: () => { calls++; return { ok: false, message: 'db unreachable' }; } }) });
  await w.svc.apply(w.appId, { profile: 'p' }, OWNER);
  await w.svc.settled();
  assert.deepEqual([(await w.summary()).state, calls], ['setup-failed', 1]);
  const svc = w.restart();
  await svc.recover();
  await svc.settled();
  assert.deepEqual([(await w.summary()).state, calls], ['setup-failed', 1], 'a restart does not retry or ready a failed run');
  assert.equal((await w.gate()).ok, false);
  assert.equal((await svc.resume(w.appId, null)).status, 'unchanged', 'resume without an actor changes nothing');

  // Interrupted MAX times: setup-failed, the hook is not called again.
  let s = await w.summary();
  s = await h.machine.transition(w.installationId, s, 'configuring');
  s = await h.machine.transition(w.installationId, s, 'initializing', { attempt: MAX_INIT_ATTEMPTS, step: 'init' });
  const again = w.restart();
  await again.recover();
  await again.settled();
  const f = await w.summary();
  assert.deepEqual([f.state, f.error.error, calls], ['setup-failed', 'setup-failed', 1]);
  assert.match(f.error.message, /interrupted/);
});

const power = () => profiled([{ id: 'power', title: 'Power', overlay: { permissions: ['apps.mount', 'notifications.popup'], tools: ['git'] } }]);

test('item 4: an app.setup.apply that expires across a restart is not reused; a new one is asked once (D102: no duplicate while it is pending)', async () => {
  const w = await world(h, power());
  const r1 = await w.svc.apply(w.appId, { profile: 'power' }, TERMINAL);
  assert.equal(r1.status, 'on-hold');
  const rec1 = await h.approvals.get(r1.approvalId);
  h.clock.t = rec1.expiresAt + 1;   // it expires while the kernel is down
  const svc = w.restart();
  const r2 = await svc.resume(w.appId, TERMINAL);
  assert.equal(r2.status, 'on-hold', JSON.stringify(r2.error));
  assert.notEqual(r2.approvalId, r1.approvalId, 'the expired approval is not reused');
  assert.equal((await h.approvals.get(r1.approvalId)).state, 'expired');
  const r3 = await svc.resume(w.appId, TERMINAL);
  assert.equal(r3.approvalId, r2.approvalId, 'resumed again: the same request');
  assert.equal((await h.approvals.listPending()).length, 1, 'one pending request');
  assert.equal((await w.svc.apply(w.appId, {}, TERMINAL)).approvalId, r2.approvalId, 'an empty apply resumes it too');
  // An approved one that expires before its use is not used either.
  await h.approvals.approve(r2.approvalId, OPERATOR);
  h.clock.t = (await h.approvals.get(r2.approvalId)).expiresAt + 1;
  const r4 = await w.restart().resume(w.appId, TERMINAL);
  assert.equal(r4.status, 'on-hold');
  assert.notEqual(r4.approvalId, r2.approvalId);
  assert.equal((await h.grants.listFor({ kind: 'app', id: w.appId })).length, 0, 'nothing granted from an expired approval');
  await h.approvals.approve(r4.approvalId, OPERATOR);
  assert.equal((await w.svc.resume(w.appId, TERMINAL)).status, 'ready');
});

// ── item 5: restart reconciliation ──────────────────────────────────────────

test('item 5: restart mid-configuring: the recorded step continues; the approval is asked once', async () => {
  const w = await world(h, power());
  let s = await h.machine.begin(w.installationId, w.manifest);
  s = await h.machine.transition(w.installationId, s, 'configuring', { step: 'approval' });
  await h.store.update({ installationId: w.installationId }, () => ({
    v: 1, setupVersion: 0, profile: 'power', values: {}, secrets: {}, overrides: {}, updatedAt: new Date().toISOString(), updatedBy: 'user:default',
  }));
  const svc = w.restart();
  await svc.recover();
  assert.equal((await w.summary()).state, 'configuring', 'recovery never acts for nobody in configuring');
  const r = await svc.resume(w.appId, OWNER);
  assert.equal(r.status, 'on-hold', JSON.stringify(r.error));
  assert.equal((await w.restart().resume(w.appId, OWNER)).approvalId, r.approvalId);
  assert.equal((await h.approvals.listPending()).length, 1);
});

test('item 5: restart mid-awaiting-approval with a held approval: revalidated against the current digests, then used once', async () => {
  const w = await world(h, power());
  const r = await w.svc.apply(w.appId, { profile: 'power' }, OWNER);
  await h.approvals.approve(r.approvalId, OPERATOR);
  const svc = w.restart();
  await svc.recover();
  assert.equal((await w.summary()).state, 'awaiting-approval', 'recovery does not consume it for nobody');
  const done = await svc.resume(w.appId, OWNER);
  assert.equal(done.status, 'ready', JSON.stringify(done.error));
  assert.equal((await h.approvals.get(r.approvalId)).state, 'consumed');
  assert.ok(await h.grants.get({ kind: 'app', id: w.appId }, 'notifications.popup'), 'the grantable part became a grant');
  // A second restart: ready, and the non-grantable approved requests still count (the ready grantDigest).
  const again = w.restart();
  await again.recover();
  assert.equal((await again.check(w.appId, w.manifest, { installationId: w.installationId })).ok, true);
  const view = again.manifestView(w.appId, w.manifest);
  assert.ok(view.permissions.includes('apps.mount') && view.tools.includes('git'), 'recovery restores the effective view of a ready app');
});

test('item 5: restart while blocked: stays blocked (gate refuses) until re-authorized, then ready with the same digests', async () => {
  const w = await world(h, power());
  const r = await w.svc.apply(w.appId, { profile: 'power' }, OWNER);
  await h.approvals.approve(r.approvalId, OPERATOR);
  await w.svc.resume(w.appId, OWNER);
  const ready = await w.summary();
  await h.grants.revoke({ kind: 'app', id: w.appId }, 'notifications.popup');
  await w.svc.recheck(w.appId);
  assert.equal((await w.summary()).state, 'blocked');
  const svc = w.restart();
  await svc.recover();
  assert.equal((await w.summary()).state, 'blocked', 'still blocked after the restart');
  assert.equal((await svc.check(w.appId, w.manifest, { installationId: w.installationId })).block.error, 'setup-blocked');
  assert.equal(svc.manifestView(w.appId, w.manifest), w.manifest);
  await h.grants.grant({ kind: 'app', id: w.appId }, 'notifications.popup', { by: { kind: 'operator' }, installationId: w.installationId, appScope: 'user' });
  const again = w.restart();
  await again.recover();
  const s = await w.summary();
  assert.deepEqual([s.state, s.configDigest, s.grantDigest], ['ready', ready.configDigest, ready.grantDigest]);
});

test('item 5 (revocation): the owner revokes a plain permission only the approved profile adds: blocked, never silently kept; granting it again: ready with the same digests', async () => {
  const w = await world(h, power());
  const r = await w.svc.apply(w.appId, { profile: 'power' }, OWNER);
  await h.approvals.approve(r.approvalId, OPERATOR);
  assert.equal((await w.svc.resume(w.appId, OWNER)).status, 'ready');
  const ready = await w.summary();
  assert.ok(w.svc.manifestView(w.appId, w.manifest).permissions.includes('apps.mount'), 'held through the setup approval');
  // `aura revoke perms <app> apps.mount`: the settings overlay records a standing revoke; the route re-checks now.
  w.overlayRevoked.add('apps.mount');
  await w.svc.recheck(w.appId);
  const blocked = await w.summary();
  assert.equal(blocked.state, 'blocked', 'the grantDigest is unchanged, but the owner\'s revoke wins over the approval');
  assert.equal(blocked.error.error, 'setup-blocked');
  assert.ok((blocked.error.missing ?? []).some((m) => /apps\.mount/.test(m)), JSON.stringify(blocked.error));
  assert.deepEqual(blocked.error.revoked.items, [{ kind: 'permission', name: 'apps.mount', regrant: `aura grant perms ${w.appId} apps.mount` }], 'D15 amendment: the persisted reason');
  assert.ok(w.stopped.includes(w.appId), 'workloads stopped');
  assert.equal((await w.svc.check(w.appId, w.manifest, { installationId: w.installationId })).ok, false, 'the gate refuses');
  assert.ok(!w.svc.manifestView(w.appId, w.manifest).permissions.includes('apps.mount'), 'the authorization view drops it');
  assert.equal((await w.record()).profile, 'power', 'the intended profile stays');
  // A restart keeps it blocked (the overlay persists).
  const svc = w.restart();
  await svc.recover();
  assert.equal((await w.summary()).state, 'blocked');
  // `aura grant perms <app> apps.mount`: the standing revoke goes; the approval counts again.
  w.overlayRevoked.delete('apps.mount');
  await svc.recheck(w.appId);
  const s = await w.summary();
  assert.deepEqual([s.state, s.configDigest, s.grantDigest], ['ready', ready.configDigest, ready.grantDigest]);
});

test('item 5 (revocation): a new setup approval that adds a revoked plain permission is the owner granting it again', async () => {
  const w = await world(h, power());
  w.overlayRevoked.add('apps.mount');
  const r = await w.svc.apply(w.appId, { profile: 'power' }, OWNER);
  assert.equal(r.status, 'on-hold', JSON.stringify(r.error));
  await h.approvals.approve(r.approvalId, OPERATOR);
  const done = await w.svc.resume(w.appId, OWNER);
  assert.equal(done.status, 'ready', JSON.stringify(done.error));
  assert.equal(w.overlayRevoked.has('apps.mount'), false, 'the consumed approval dropped the standing revoke');
});

test('item 5 (revocation): an unreadable settings overlay fails closed for a profile\'s plain permission', async () => {
  const w = await world(h, power());
  w.overlayRevoked = null;
  const r = await w.svc.apply(w.appId, { profile: 'power' }, OWNER);
  await h.approvals.approve(r.approvalId, OPERATOR);
  const done = await w.svc.resume(w.appId, OWNER);
  assert.notEqual(done.status, 'ready', 'never ready without being able to read the owner\'s revokes');
});

// D15b (owner 2026-12-03): the same strict rule for the Aura CLI capabilities a profile adds.
test('item 5 (D15b): the owner revokes a capability only the approved profile adds: blocked, never silently kept; granting it again: ready with the same digests', async () => {
  const w = await world(h, power());
  const r = await w.svc.apply(w.appId, { profile: 'power' }, OWNER);
  await h.approvals.approve(r.approvalId, OPERATOR);
  assert.equal((await w.svc.resume(w.appId, OWNER)).status, 'ready');
  const ready = await w.summary();
  assert.ok(!w.manifest.tools.includes('git'), 'the base does not declare it');
  assert.ok(w.svc.manifestView(w.appId, w.manifest).tools.includes('git'), 'held through the setup approval');
  // `aura revoke caps <app> git`: the settings overlay records a standing revoke; the route re-checks now.
  w.overlayRevokedTools.add('git');
  await w.svc.recheck(w.appId, { by: 'operator' });
  const blocked = await w.summary();
  assert.equal(blocked.state, 'blocked', 'the owner\'s revoke wins over the approval');
  assert.equal(blocked.error.error, 'setup-blocked');
  assert.ok((blocked.error.missing ?? []).some((m) => /git/.test(m)), JSON.stringify(blocked.error));
  assert.ok(w.stopped.includes(w.appId), 'workloads stopped');
  // D15/D15b amendment: the persisted reason names the capability, who and when, and both ways back.
  const { revokedAt, ...reason } = blocked.error.revoked;
  assert.ok(!Number.isNaN(Date.parse(revokedAt)), 'revokedAt is a time');
  assert.deepEqual(reason, {
    code: 'setup-requirement-revoked', revokedBy: 'operator', changeSetup: `aura app setup ${w.appId}`,
    items: [{ kind: 'capability', name: 'git', regrant: `aura grant caps ${w.appId} git` }],
  });
  assert.match(blocked.error.message, /capability git was revoked by operator.*can't start/);
  assert.match(blocked.error.hint, new RegExp(`aura grant caps ${w.appId} git.*aura app setup ${w.appId}`));
  const gate = await w.svc.check(w.appId, w.manifest, { installationId: w.installationId });
  assert.equal(gate.ok, false, 'the gate refuses');
  assert.deepEqual([gate.block.error, gate.block.details.revoked], ['setup-blocked', blocked.error.revoked], 'the start refusal carries the reason');
  assert.match(gate.block.hint, /aura grant caps/);
  assert.equal(w.svc.knownBlock(w.appId).details.revoked.items[0].name, 'git');
  assert.equal(w.notifications.length, 1, 'one pinned owner notification');
  assert.match(w.notifications[0].title, /stopped: a required grant was revoked/);
  assert.match(w.notifications[0].text, /capability git/);
  assert.ok(w.audits.some((a) => a.action === 'app.setup.blocked'), 'audited');
  assert.ok(w.events.some((e) => e.state === 'blocked' && e.previous === 'ready'), 'the existing app:setup-state event');
  assert.ok(!w.svc.manifestView(w.appId, w.manifest).tools.includes('git'), 'the authorization view (its /aura/my-tools) drops it');
  assert.equal((await w.record()).profile, 'power', 'the intended profile stays');
  // No automatic re-grant: a restart and a periodic pass keep it blocked.
  const svc = w.restart();
  await svc.recover();
  await svc.recheck(w.appId);
  const still = await w.summary();
  assert.equal(still.state, 'blocked');
  assert.deepEqual(still.error.revoked, blocked.error.revoked, 'the reason persists across a restart');
  const again = await svc.check(w.appId, w.manifest, { installationId: w.installationId });
  assert.deepEqual(again.block.details.revoked, blocked.error.revoked, 'the gate after a restart reads the persisted reason');
  // `aura grant caps <app> git`: the standing revoke goes; the approval counts again.
  w.overlayRevokedTools.delete('git');
  await svc.recheck(w.appId);
  const s = await w.summary();
  assert.deepEqual([s.state, s.configDigest, s.grantDigest], ['ready', ready.configDigest, ready.grantDigest]);
  assert.equal(s.error, undefined, 'ready again: no reason left');
  assert.equal((await svc.check(w.appId, w.manifest, { installationId: w.installationId })).ok, true);
});

test('item 5 (D15b amendment): recovery by changing the setup: a profile without the revoked capability → ready', async () => {
  const m = profiled([{ id: 'power', title: 'Power', overlay: { tools: ['jq'] } }, { id: 'lite', title: 'Lite', overlay: {} }]);
  const w = await world(h, m);
  const r = await w.svc.apply(w.appId, { profile: 'power' }, OWNER);
  await h.approvals.approve(r.approvalId, OPERATOR);
  assert.equal((await w.svc.resume(w.appId, OWNER)).status, 'ready');
  w.overlayRevokedTools.add('jq');
  await w.svc.recheck(w.appId);
  const blocked = await w.summary();
  assert.equal(blocked.state, 'blocked');
  assert.deepEqual(blocked.error.revoked.items, [{ kind: 'capability', name: 'jq', regrant: `aura grant caps ${w.appId} jq` }]);
  // `aura app setup <app> --profile lite`: nothing revoked is needed any more; the revoke stays (no re-grant).
  const done = await w.svc.apply(w.appId, { profile: 'lite' }, OWNER);
  const fin = done.status === 'on-hold' ? (await h.approvals.approve(done.approvalId, OPERATOR), await w.svc.resume(w.appId, OWNER)) : done;
  await w.svc.settled?.();
  assert.equal((await w.summary()).state, 'ready', JSON.stringify(fin));
  assert.equal(w.overlayRevokedTools.has('jq'), true, 'never granted again automatically');
  assert.ok(!w.svc.manifestView(w.appId, w.manifest).tools.includes('jq'));
});

test('item 5 (D15b): a new setup approval that adds a revoked capability is the owner granting it again', async () => {
  const w = await world(h, power());
  w.overlayRevokedTools.add('git');
  const r = await w.svc.apply(w.appId, { profile: 'power' }, OWNER);
  assert.equal(r.status, 'on-hold', JSON.stringify(r.error));
  await h.approvals.approve(r.approvalId, OPERATOR);
  const done = await w.svc.resume(w.appId, OWNER);
  assert.equal(done.status, 'ready', JSON.stringify(done.error));
  assert.equal(w.overlayRevokedTools.has('git'), false, 'the consumed approval dropped the standing revoke');
});

test('item 5 (D15b): an unreadable settings overlay fails closed for a profile\'s capability', async () => {
  const w = await world(h, power());
  w.overlayRevokedTools = null;
  const r = await w.svc.apply(w.appId, { profile: 'power' }, OWNER);
  await h.approvals.approve(r.approvalId, OPERATOR);
  const done = await w.svc.resume(w.appId, OWNER);
  assert.notEqual(done.status, 'ready', 'never ready without being able to read the owner\'s revokes');
});

test('item 5 (D15b): an app without setup or profiles is unchanged by the tool rule (golden)', async () => {
  const plain = AppManifestSchema.parse({ id: 'com.example.plain', ...BASE, tools: ['git'] });
  const w = await world(h, plain);
  assert.equal(w.svc.manifestView(w.appId, plain), plain, 'no setup: the manifest itself');
  w.overlayRevokedTools.add('jq');
  await w.svc.recheck(w.appId);
  assert.equal((await w.summary())?.state ?? null, null, 'no record, no state: ready by derivation');
});

// Coordinator 2026-12-03 (tests only): revocation takes effect for the profile fields `context` and
// `ownerEnvironmentSidecars` (the latter: item 2 above, `home.private.sidecar:terminal revoked`).
test('item 5 (revocation): a context key the approved profile adds: revoking its grant blocks the app; granting it again: ready', async () => {
  const w = await world(h, profiled([{ id: 'ctx', title: 'Ctx', overlay: { context: ['API_KEY'] } }]));
  const r = await w.svc.apply(w.appId, { profile: 'ctx' }, OWNER);
  assert.equal(r.status, 'on-hold', JSON.stringify(r.error));
  await h.approvals.approve(r.approvalId, OPERATOR);
  assert.equal((await w.svc.resume(w.appId, OWNER)).status, 'ready');
  const ready = await w.summary();
  assert.ok(w.svc.manifestView(w.appId, w.manifest).context.includes('API_KEY'));
  await h.grants.revoke({ kind: 'app', id: w.appId }, 'context.read:API_KEY');
  await w.svc.recheck(w.appId);
  const blocked = await w.summary();
  assert.equal(blocked.state, 'blocked');
  assert.ok((blocked.error.missing ?? []).some((m) => /API_KEY/.test(m)), JSON.stringify(blocked.error));
  assert.deepEqual(blocked.error.revoked.items, [{ kind: 'context', name: 'API_KEY', regrant: `aura grant ctx ${w.appId} API_KEY` }], 'the reason names the key (never its value)');
  assert.ok(w.stopped.includes(w.appId), 'workloads stopped');
  assert.ok(!w.svc.manifestView(w.appId, w.manifest).context.includes('API_KEY'), 'the key is no longer granted through the view');
  await h.grants.grant({ kind: 'app', id: w.appId }, 'context.read:API_KEY', { by: { kind: 'operator' }, installationId: w.installationId, appScope: 'user' });
  await w.svc.recheck(w.appId);
  const s = await w.summary();
  assert.deepEqual([s.state, s.configDigest, s.grantDigest], ['ready', ready.configDigest, ready.grantDigest]);
});

// ── item 6: owner decision 13 ───────────────────────────────────────────────

const twoProfiles = (over = {}) => profiled([
  { id: 'plain', title: 'Plain', overlay: { tools: ['git'] } },
  { id: 'more', title: 'More', overlay: { permissions: ['notifications.popup'] } },
], { setup: { version: 1, fields: { greeting: { type: 'string', title: 'Greeting', default: 'hi', pattern: '^[a-z]{1,10}$' } } }, tools: ['git'], ...over });

async function working(o = {}) {
  const w = await world(h, twoProfiles(), o);
  const r = await w.svc.apply(w.appId, { profile: 'plain' }, OWNER);
  await w.svc.settled();
  assert.equal((await w.summary()).state, 'ready', JSON.stringify(r.error));
  w.stopped.length = 0;
  w.old = { summary: await w.summary(), record: await w.record() };
  return w;
}

test('item 6: a reconfiguration\'s approval denial before execution leaves the working app untouched: ready, old digests, running, no stop', async () => {
  const w = await working();
  const r = await w.svc.reconfigure(w.appId, { profile: 'more' }, OWNER);
  assert.equal(r.status, 'on-hold');
  // While it waits, the running app keeps its validated configuration (a refused start does not take it away).
  assert.equal((await w.gate()).ok, false, 'a new start waits for the decision');
  assert.equal(w.svc.effectiveHome(w.appId), 'app', 'the running app keeps its validated configuration');
  await h.approvals.deny(r.approvalId, OPERATOR, 'no');
  const out = await w.svc.resume(w.appId, OWNER);
  assert.deepEqual([out.status, out.error.error, out.state.state], ['refused', 'approval-denied', 'ready']);
  const s = await w.summary();
  assert.deepEqual([s.state, s.configDigest, s.grantDigest, s.profile], ['ready', w.old.summary.configDigest, w.old.summary.grantDigest, 'plain']);
  assert.deepEqual((await w.record()).profile, 'plain', 'the desired configuration is the one it runs with');
  assert.deepEqual(w.stopped, [], 'never stopped');
  assert.equal((await w.gate()).ok, true, 'it starts with its old configuration');
  assert.equal((await h.grants.listFor({ kind: 'app', id: w.appId })).length, 0, 'nothing granted');
});

test('item 6 (INT): a kernel restart while the reconfiguration waits: a denial still keeps the working app ready (durable applied snapshot)', async () => {
  const w = await working();
  const r = await w.svc.reconfigure(w.appId, { profile: 'more' }, OWNER);
  assert.equal(r.status, 'on-hold');
  w.restart(); // the in-memory previous configuration is gone; P8's sealed applied snapshot is not
  await h.approvals.deny(r.approvalId, OPERATOR, 'no');
  const out = await w.svc.resume(w.appId, OWNER);
  assert.deepEqual([out.status, out.error.error, out.state.state], ['refused', 'approval-denied', 'ready']);
  const s = await w.summary();
  assert.deepEqual([s.state, s.configDigest, s.grantDigest, s.profile], ['ready', w.old.summary.configDigest, w.old.summary.grantDigest, 'plain']);
  assert.equal((await w.record()).profile, 'plain', 'the desired record is written back');
  assert.deepEqual(w.stopped, [], 'never stopped');
});

test('item 6: a validation failure before execution changes nothing (no write, no stop)', async () => {
  const w = await working();
  const r = await w.svc.reconfigure(w.appId, { values: { greeting: 'Not Valid!' } }, OWNER);
  assert.deepEqual([r.status, r.error.error], ['refused', 'config-invalid']);
  assert.deepEqual(await w.summary(), w.old.summary);
  assert.deepEqual(await w.record(), w.old.record);
  assert.deepEqual(w.stopped, []);
});

test('item 6: an approval that can\'t be requested (one already pending from here) leaves the working app ready', async () => {
  const w = await working();
  await h.approvals.create({ requester: { kind: 'user', userId: 'default' }, action: 'credential.store', payloadHash: payloadHash({ other: 1 }), display: { title: 'Store a secret', details: [], requestedBy: 'you' }, level: 'session', class: 'deferrable', payload: {} });
  const r = await w.svc.reconfigure(w.appId, { profile: 'more' }, OWNER);
  assert.equal(r.status, 'refused');
  const s = await w.summary();
  assert.deepEqual([s.state, s.configDigest], ['ready', w.old.summary.configDigest]);
  assert.equal((await w.record()).profile, 'plain');
  assert.deepEqual(w.stopped, []);
});

test('item 6: once an approved reconfiguration executes, an init failure leaves it stopped in setup-failed; no automatic restore', async () => {
  let fail = false;
  const w = await world(h, twoProfiles({ setup: { version: 1, fields: { greeting: { type: 'string', title: 'Greeting', default: 'hi' } }, init: { hook: true, idempotent: true } } }), {
    starter: fakeStarter({ onSetup: () => (fail ? { ok: false, message: 'migration failed' } : { ok: true }) }),
  });
  await w.svc.apply(w.appId, { profile: 'plain' }, OWNER);
  await w.svc.settled();
  const old = await w.summary();
  assert.equal(old.state, 'ready');
  w.stopped.length = 0;
  fail = true;
  const r = await w.svc.reconfigure(w.appId, { profile: 'more' }, OWNER);
  await h.approvals.approve(r.approvalId, OPERATOR);
  await w.svc.resume(w.appId, OWNER);
  await w.svc.settled();
  const s = await w.summary();
  assert.deepEqual([s.state, s.error.error, s.configDigest], ['setup-failed', 'hook-failed', old.configDigest]);
  assert.deepEqual(w.stopped, [w.appId], 'stopped when the execution began');
  assert.equal((await w.record()).profile, 'more', 'no automatic restore of the previous configuration');
  assert.equal((await w.gate()).ok, false);
  assert.equal(w.svc.manifestView(w.appId, w.manifest), w.manifest, 'a failed app reads only its base');
});

// ── item 7: decision 12 ─────────────────────────────────────────────────────

test('item 7: validated before the approval; the approval is bound to the validated plan', async () => {
  const w = await world(h, twoProfiles());
  const bad = await w.svc.apply(w.appId, { profile: 'more', values: { greeting: 'Not Valid!' } }, OWNER);
  assert.deepEqual([bad.status, bad.error.error, w.creates], ['refused', 'config-invalid', 0], 'no approval for an invalid plan');
  const plan = await w.svc.plan(w.appId, { profile: 'more' });
  const r = await w.svc.apply(w.appId, { profile: 'more' }, OWNER);
  const rec = await h.approvals.get(r.approvalId);
  assert.deepEqual([rec.payload.configDigest, rec.payload.grantDigest], [plan.configDigest, plan.grantDigest]);
  assert.equal(rec.payloadHash, payloadHash(rec.payload));
  assert.deepEqual(rec.payload, plan.approval);
});

for (const [label, change] of [
  ['the manifest (an update adds a tool to the profile)', (w) => { w.manifest = twoProfiles({ profiles: [{ id: 'plain', title: 'Plain', overlay: {} }, { id: 'more', title: 'More', overlay: { permissions: ['notifications.popup'], tools: ['jq'] } }] }); }],
  ['a value (another client)', (w) => h.store.update({ installationId: w.installationId }, (c) => ({ ...c, values: { greeting: 'yo' }, updatedAt: new Date().toISOString() }))],
]) {
  test(`item 7: revalidated before execution: ${label} changed after the approval → refused, asked anew, nothing granted or run`, async () => {
    const starter = okStarter();
    const w = await world(h, twoProfiles(), { starter });
    const r1 = await w.svc.apply(w.appId, { profile: 'more' }, OWNER);
    await h.approvals.approve(r1.approvalId, OPERATOR);
    await change(w);
    const r2 = await w.svc.resume(w.appId, OWNER);
    assert.equal(r2.status, 'on-hold', JSON.stringify(r2.error));
    assert.notEqual(r2.approvalId, r1.approvalId);
    assert.equal((await h.approvals.get(r1.approvalId)).state, 'cancelled', 'the approved plan is not executed');
    assert.equal((await h.grants.listFor({ kind: 'app', id: w.appId })).length, 0);
    assert.equal(starter.calls.length, 0, 'no init ran');
    assert.notEqual((await h.approvals.get(r2.approvalId)).payloadHash, (await h.approvals.get(r1.approvalId)).payloadHash);
  });
}

// ── item 9: the hook's own maintenance instance reads its pending configuration ──

test('item 9b (INT, P10): the sidecars a setup hook starts get the configuration it initializes (overlay + setup values); nobody else does', async () => {
  const m = profiled([{ id: 'p', title: 'P', overlay: { environmentScope: 'user' } }], { environmentScope: 'global', setup: { version: 1,
    fields: { key: { type: 'secret', title: 'Key', secret: { source: 'generate', length: 32 } } },
    init: { hook: true, idempotent: true } } });
  let w;
  const seen = {};
  const starter = fakeStarter({
    onSetup: async () => {
      const base = w.kernel.registry?.getById?.(w.appId) ?? m;
      seen.hookView = w.svc.manifestView(w.appId, base, null, `${w.appId}-m`).environmentScope;
      seen.otherView = w.svc.manifestView(w.appId, base, null, `${w.appId}-1`).environmentScope;
      seen.hookValues = await w.svc.sidecarValues(w.appId, `${w.appId}-m`);
      seen.otherValues = await w.svc.sidecarValues(w.appId, `${w.appId}-1`);
      return { ok: true };
    },
  });
  w = await world(h, m, { starter });
  await w.svc.apply(w.appId, { profile: 'p' }, OWNER);
  await w.svc.settled();
  assert.equal(seen.hookView, 'user', 'the hook instance sees the profile overlay');
  assert.equal(seen.otherView, 'global', 'another instance sees the base while initializing');
  assert.ok(seen.hookValues, "the hook instance's sidecars get setup values");
  assert.equal(seen.otherValues, null, 'another instance gets none while initializing');
  assert.equal((await w.summary()).state, 'ready');
  assert.equal(w.svc.manifestView(w.appId, m, null, `${w.appId}-1`).environmentScope, 'user', 'after ready: the ready view for everyone');
});

test('item 9: while initializing, only the app\'s own setup maintenance instance reads the configuration it initializes (handles only)', async () => {
  const m = profiled([{ id: 'p', title: 'P', overlay: {} }], { setup: { version: 1,
    fields: { url: { type: 'string', title: 'URL', default: 'https://x.example' }, key: { type: 'secret', title: 'Key', secret: { source: 'generate', length: 32 } } },
    init: { hook: true, idempotent: true } } });
  let w;
  const seen = {};
  const read = (instanceId, appId = w.appId) => w.svc.selfConfig({ appId, instanceId }).then((v) => v, (e) => e);
  const starter = fakeStarter({
    onSetup: async () => {
      seen.hook = await read(`${w.appId}-m`);
      seen.normal = await read(`${w.appId}-1`);
      seen.state = (await w.summary()).state;
      return { ok: true };
    },
  });
  w = await world(h, m, { starter });
  const other = await world(h, AppManifestSchema.parse({ ...m, id: 'com.example.other' }));
  await w.svc.apply(w.appId, { profile: 'p' }, OWNER);
  await w.svc.settled();
  assert.equal(seen.state, 'initializing');
  assert.equal(seen.hook.values?.url, 'https://x.example', `the hook's instance gets the view (${seen.hook.message ?? ''})`);
  assert.match(seen.hook.secrets.key, /^cred_/, 'a secret as its handle');
  assert.equal(seen.normal.name, 'SetupEngineError', 'a normal instance of the app is refused while initializing');
  assert.equal(seen.normal.code, 'setup-required');
  // Another app (its own setup not ready) never reads it; the hook instance id means nothing for it.
  const o = await other.svc.selfConfig({ appId: other.appId, instanceId: `${w.appId}-m` }).then((v) => v, (e) => e);
  assert.equal(o.name, 'SetupEngineError');
  // No secret value in the answer.
  const rec = await w.record();
  const value = await w.vault.reveal('default', (await w.vault.resolve('default', rec.secrets.key)).name, w.appId);
  assert.ok(value && value.length === 32);
  assert.equal(JSON.stringify(seen.hook).includes(value), false);
  // After the run: the hook instance is no longer special; ready serves every instance of the app.
  assert.equal((await w.summary()).state, 'ready');
  assert.equal((await read(`${w.appId}-1`)).values.url, 'https://x.example');
});
