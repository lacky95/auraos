// @security-test inv.setup-requests-never-grant
// D108 P3: the setup engine (SetupService) against a REAL valkey-server: P2's sealed
// store and state machine, the App Host registry, D102 approvals (ValkeyApprovalStore),
// the vault on an in-memory Context KV; resolver ports, grants, home and the
// maintenance start are fakes.
//
//   node tools/run-tests.mjs --only=packages/core
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KvServer, createRedis } from '@aura/kv-store';
import { createAppHostRegistry } from '../dist/app-hosts/AppHostRegistry.js';
import { AppHostLifecycle } from '../dist/app-hosts/lifecycle.js';
import { PermissionManager } from '../dist/permissions/PermissionManager.js';
import { createAppHostServices } from '../dist/system/compose.js';
import { ValkeyApprovalStore } from '../dist/approvals/ValkeyApprovalStore.js';
import { payloadHash } from '../dist/approvals/state.js';
import { AppManifestSchema } from '../dist/types/manifest.js';
import { RUNTIME_FEATURE_IDS } from '../dist/runtimes/ari.js';
import * as core from '../dist/index.js';
import {
  CredentialVault, SetupConfigStore, SetupStateMachine, SetupService, MAX_INIT_ATTEMPTS, NO_MAINTENANCE_HINT, blockingDecision,
  setupApprovalItems, askSecretName,
} from '../dist/index.js';

const ROOT = mkdtempSync(join(tmpdir(), 'aura-setup-service-'));
const KEY_FILE = join(ROOT, 'identity.key');
const server = new KvServer();
const SRC = { kind: 'oci', ref: 'reg.example/apps/mailer:1.0.0' };
const OPERATOR = { kind: 'operator' };
const OWNER = { kind: 'user', userId: 'default' };
const TERMINAL = { kind: 'terminal', userId: 'default', instanceId: 'com.aura.terminal-1' };
const ALL = Object.fromEntries(RUNTIME_FEATURE_IDS.map((id) => [id, 'supported']));
let redis;
let registry;
let store;
let machine;
let approvals;

function memoryKv() {
  const m = new Map();
  return {
    m,
    kv: () => ({
      async get(ns, key) { return m.get(`${ns}|${key}`) ?? null; },
      async set(ns, key, value) { const e = { value: JSON.parse(JSON.stringify(value)), updatedAt: 1 }; m.set(`${ns}|${key}`, e); return e; },
      async del(ns, key) { return m.delete(`${ns}|${key}`); },
      async list(ns) { return [...m.keys()].filter((k) => k.startsWith(`${ns}|`)).map((k) => k.slice(ns.length + 1)); },
    }),
  };
}

const authKey = (r) => ({
  permission: () => `permission:${r.permission}`, tool: () => `tool:${r.tool}`, context: () => `context:${r.key}`,
  grant: () => r.grant, 'home-private': () => 'home.private', 'home-private-sidecar': () => `home.private.sidecar:${r.sidecar}`,
})[r.kind]();

const BASE = { name: 'Mailer', version: '1.0.0', auraContract: 1 };
const mailer = (setup = {}, over = {}) => AppManifestSchema.parse({
  id: 'com.example.mailer', ...BASE,
  setup: {
    version: 1,
    fields: {
      smtpHost: { type: 'string', title: 'SMTP host', required: true },
      smtpPort: { type: 'integer', title: 'Port', default: 587, minimum: 1, maximum: 65535 },
      password: { type: 'secret', title: 'SMTP password', required: true, secret: { source: 'vault' } },
      sessionKey: { type: 'secret', title: 'Session key', required: true, secret: { source: 'generate', length: 32 } },
    },
    ...setup,
  },
  ...over,
});
const profiled = (profiles, over = {}) => AppManifestSchema.parse({ id: 'com.example.tools', ...BASE, profiles, ...over });
const simple = () => AppManifestSchema.parse({ id: 'com.example.simple', ...BASE });

/** A maintenance starter fake: records hook calls; `hooks` answers them. */
function fakeStarter(hooks = {}) {
  const calls = [];
  const starter = {
    calls,
    async startMaintenance(appId, opts) {
      calls.push(['start', appId, opts.reason]);
      return {
        ok: true,
        session: {
          instanceId: `${appId}-m`, appId, reason: opts.reason, startedAt: 0,
          async callHook(hook, body) { calls.push([hook, body]); return hooks[hook] ? hooks[hook](body) : null; },
          async finish(o) { calls.push(['finish', o]); },
        },
      };
    },
  };
  return starter;
}

/** One app's world: the engine with fakes around the real records. */
async function world(manifest, o = {}) {
  const appId = manifest.id;
  const inst = await registry.createInstallation({ appId, originId: randomUUID(), scope: o.scope ?? 'user', source: SRC });
  const held = new Set(o.grants ?? []);
  const features = { ...ALL, ...(o.features ?? {}) };
  const policy = { 'app-private-home': 'grant', ...(o.policy ?? {}) };
  const kv = memoryKv();
  const vault = new CredentialVault({ kv: kv.kv, key: randomBytes(32) });
  const w = {
    appId, installationId: inst.installationId, held, features, policy, vault, kv, manifest,
    events: [], audits: [], stopped: [], granted: [], starter: o.starter ?? null, home: o.home ?? null,
  };
  w.deps = {
    ownerId: 'default',
    manifest: (id) => (id === appId ? w.manifest : null),
    installation: async (id) => (id === appId ? { installationId: inst.installationId } : null),
    store, states: machine,
    resolverPorts: async (q) => ({
      runtimeFeatures: (id) => (id === 'container' ? w.features : null),
      defaultRuntime: () => 'container',
      isAuthorized: (r) => (r.kind === 'permission' && q.approved.permissions.includes(r.permission))
        || (r.kind === 'tool' && q.approved.tools.includes(r.tool)) || w.held.has(authKey(r)),
      capability: () => ({ installed: true, granted: false }),
      policy: (id) => (id in w.policy ? w.policy[id] : null),
    }),
    approvals: {
      create: (r) => approvals.create(r), get: (id) => approvals.get(id), consume: (id, c) => approvals.consume(id, c),
      cancel: (id, by) => approvals.cancel(id, by), hash: payloadHash,
    },
    requester: (a) => (a.kind === 'terminal' ? { kind: 'instance', appId: 'com.aura.terminal', instanceId: a.instanceId, userId: a.userId } : { kind: 'user', userId: a.userId ?? 'default' }),
    appName: () => 'Mailer',
    vault,
    grants: {
      grantPermission: async ({ permission, by }) => { w.granted.push(['permission', permission, by.kind]); w.held.add(`permission:${permission}`); w.held.add(permission); },
      grantContext: async ({ key }) => { w.granted.push(['context', key]); w.held.add(`context:${key}`); },
      grantable: (p) => p.startsWith('priv.'),
    },
    readGranted: async () => false,
    home: w.home,
    maintenance: () => w.starter,
    stopWorkloads: async (id) => { w.stopped.push(id); },
    audit: async (e) => { w.audits.push(e); },
    emit: (e) => { w.events.push(e); },
    appIds: () => [appId],
  };
  w.svc = new SetupService(w.deps);
  w.restart = () => { w.svc.stop(); w.svc = new SetupService(w.deps); return w.svc; };
  w.summary = async () => (await registry.getInstallation(inst.installationId)).setup ?? null;
  w.record = async () => (await store.read({ installationId: inst.installationId })).value;
  w.gate = () => w.svc.check(appId, w.manifest, { installationId: inst.installationId });
  w.handle = async (name, value = 'pw-from-the-owner') => (await vault.store('default', name, value, { consumer: appId })).handle;
  return w;
}

before(async () => {
  const uri = await server.start({ dataDir: join(ROOT, 'kv') });
  redis = createRedis(uri);
});
after(async () => {
  redis.disconnect();
  await server.stop();
  rmSync(ROOT, { recursive: true, force: true });
});
beforeEach(async () => {
  await redis.flushall();
  registry = createAppHostRegistry(() => redis);
  store = new SetupConfigStore({ identityKeyFile: KEY_FILE, redis: () => redis });
  machine = new SetupStateMachine({ registry, store });
  approvals = new ValkeyApprovalStore({ redis: () => redis });
});

// ── simple apps: unchanged ──────────────────────────────────────────────────

test('binding: an app without setup/profiles reads nothing, writes nothing, passes the gate', async () => {
  const w = await world(simple());
  let reads = 0;
  w.deps.installation = async () => { reads++; return { installationId: w.installationId }; };
  const gate = await w.svc.check(w.appId, w.manifest, { installationId: w.installationId });
  assert.deepEqual(gate, { ok: true, effective: null });
  assert.equal(reads, 0, 'the gate reads nothing for a simple app');
  assert.equal((await w.svc.apply(w.appId, {}, OWNER)).status, 'unchanged');
  const st = await w.svc.state(w.appId);
  assert.deepEqual([st.declares, st.state], [false, 'ready']);
  assert.equal(await w.summary(), null, 'no summary');
  assert.equal(await w.record(), null, 'no record');
  assert.deepEqual((await w.svc.plan(w.appId)).steps.filter((s) => s.status !== 'skipped').map((s) => s.step), ['done']);
});

// ── setup-only flow ─────────────────────────────────────────────────────────

test('setup-only: refused proposals write nothing; a valid one generates its secret and reaches ready (no approval, no hooks)', async () => {
  const w = await world(mailer());
  const before = await w.gate();
  assert.equal(before.ok, false);
  assert.deepEqual([before.block.error, before.block.category, before.block.details.state, before.block.state], ['setup-required', 'needs-setup', 'setup-required', 'setup-required']);

  const plan = await w.svc.plan(w.appId);
  assert.deepEqual(plan.fields.map((f) => f.name).sort(), ['password', 'sessionKey', 'smtpHost', 'smtpPort']);
  assert.equal(plan.approval, null, 'a setup-only app adds no privilege');
  assert.equal(plan.steps.find((s) => s.step === 'profile').status, 'skipped');
  assert.equal(plan.steps.find((s) => s.step === 'init').status, 'skipped');

  const bad = await w.svc.apply(w.appId, { values: { smtpPort: 99999 } }, OWNER);
  assert.equal(bad.status, 'refused');
  assert.equal(bad.error.error, 'config-invalid');
  assert.ok(bad.error.fieldErrors.smtpPort && bad.error.fieldErrors.smtpHost && bad.error.fieldErrors.password);
  assert.equal(await w.summary(), null, 'a refused proposal writes no summary');
  assert.equal(await w.record(), null, 'and no record');

  const handle = await w.handle('SMTP_PASSWORD');
  const ok = await w.svc.apply(w.appId, { values: { smtpHost: 'mail.example' }, secrets: { password: handle } }, OWNER);
  assert.equal(ok.status, 'ready', JSON.stringify(ok.error));
  const rec = await w.record();
  assert.match(rec.secrets.sessionKey, /^cred_/, 'the generated secret is a handle');
  assert.equal(rec.secrets.password, handle);
  assert.equal(rec.updatedBy, 'kernel', 'generated secrets are stored by the kernel');
  const s = await w.summary();
  assert.equal(s.state, 'ready');
  const gate = await w.gate();
  assert.equal(gate.ok, true);
  assert.equal(gate.effective.configDigest, s.configDigest);
  assert.deepEqual(gate.effective.values, { smtpHost: 'mail.example', smtpPort: 587 });
  // The app's own view: handles only.
  const self = await w.svc.selfConfig({ appId: w.appId, instanceId: `${w.appId}-1` });
  assert.deepEqual(Object.keys(self.secrets).sort(), ['password', 'sessionKey']);
  // The second open: nothing to do.
  assert.equal((await w.svc.apply(w.appId, {}, OWNER)).status, 'unchanged');
  assert.deepEqual(w.events.map((e) => e.state), ['configuring', 'initializing', 'ready']);
});

test('secrets appear nowhere: not in records, summaries, digests, outcomes, events or audit', async () => {
  const w = await world(mailer());
  const typed = `typed-${randomUUID()}`;
  const handle = await w.handle('SMTP_PASSWORD', typed);
  const out = await w.svc.apply(w.appId, { values: { smtpHost: 'h' }, secrets: { password: handle } }, OWNER);
  const rec = await w.record();
  const generated = await w.vault.reveal('default', (await w.vault.resolve('default', rec.secrets.sessionKey)).name, w.appId);
  assert.ok(generated && generated.length === 32);
  const dump = [];
  for (const k of await redis.keys('*')) {
    const t = await redis.type(k);
    if (t === 'string') dump.push(await redis.get(k));
    else if (t === 'hash') dump.push(JSON.stringify(await redis.hgetall(k)));
  }
  const all = JSON.stringify([dump, out, w.events, w.audits, await w.svc.values(w.appId), await w.svc.plan(w.appId), await w.svc.state(w.appId)]);
  for (const secret of [typed, generated]) assert.equal(all.includes(secret), false, 'a secret value leaked');
});

test('setValues: plain values need no approval; a change of the privilege-bearing part is refused there', async () => {
  const w = await world(profiled([
    { id: 'plain', title: 'Plain', overlay: {} },
    { id: 'more', title: 'More', overlay: { permissions: ['priv.extra'] } },
  ], { setup: { version: 1, fields: { greeting: { type: 'string', title: 'Greeting', default: 'hi' } } } }));
  assert.equal((await w.svc.apply(w.appId, { profile: 'plain' }, OWNER)).status, 'ready');
  const digest = (await w.summary()).configDigest;
  const v = await w.svc.setValues(w.appId, { values: { greeting: 'hello' } }, OWNER);
  assert.equal(v.status, 'ready');
  assert.notEqual((await w.summary()).configDigest, digest);
  const p = await w.svc.setValues(w.appId, { profile: 'more' }, OWNER);
  assert.deepEqual([p.status, p.error.error], ['refused', 'setup-blocked']);
  assert.equal((await w.summary()).state, 'ready', 'nothing changed');
});

// ── decision 3 / D16: profile selection ─────────────────────────────────────
// D16 (owner, 2026-12-06): no automatic profile selection for a change, whoever calls; the plan (a read)
// names decision 3's default for an interactive client, which sends it explicitly.

const oneInputFree = (over = {}) => profiled([
  { id: 'isolated', title: 'Isolated', overlay: { services: {} }, setup: { requirements: [{ feature: 'network.isolation', level: 'required' }] } },
  { id: 'plain', title: 'Plain', overlay: {} },
  { id: 'power', title: 'Power', overlay: { permissions: ['priv.mount', 'plain.read'], tools: ['git'] } },
], over);

/** Everything a refused change must leave as it was: record, state, approvals, grants, audit, events. */
async function untouched(w, label) {
  assert.equal(await w.record(), null, `${label}: no desired record`);
  assert.equal((await w.summary())?.state ?? null, null, `${label}: no state change`);
  assert.deepEqual(await approvals.listPending(), [], `${label}: no approval created`);
  assert.deepEqual(w.granted, [], `${label}: no grant`);
  assert.deepEqual([...w.held].filter((k) => /priv\.mount|plain\.read|tool:git/.test(k)), [], `${label}: nothing held`);
  assert.deepEqual(w.events, [], `${label}: no state event`);
}

test('D16: a change without a profile is refused profile-required (missing-input) even when exactly one profile is input-free; nothing written', async () => {
  for (const actor of [TERMINAL, OWNER, OPERATOR]) {
    await redis.flushall();
    const w = await world(oneInputFree({ id: `com.example.dsixteen${actor.kind}` }), { features: { 'network.isolation': 'unsupported' } });
    for (const call of [
      () => w.svc.apply(w.appId, {}, actor), () => w.svc.apply(w.appId, { profile: null }, actor), () => w.svc.apply(w.appId, { values: {} }, actor),
      () => w.svc.setValues(w.appId, {}, actor), () => w.svc.reconfigure(w.appId, {}, actor), () => w.svc.repair(w.appId, {}, actor), () => w.svc.resume(w.appId, actor),
    ]) {
      const r = await call();
      assert.equal(r.status, 'refused', `${actor.kind}: ${JSON.stringify(r)}`);
      assert.deepEqual([r.error.error, r.error.category, r.error.missing, r.error.manifestField], ['profile-required', 'missing-input', ['profile'], 'profiles']);
      assert.deepEqual(r.error.suggest, ['plain', 'power'], 'the available profiles, named, never picked (isolated is unavailable)');
      assert.match(r.error.message, /--profile <id>/);
      assert.match(r.error.message, /"profile"/);
      assert.match(r.error.message, /available: plain, power/);
      assert.equal(r.error.hint, `aura app setup ${w.appId} --profile <id>`);
      assert.equal(r.state.profile, null);
    }
    await untouched(w, actor.kind);
  }
});

test('D16 negative: a profile that adds privileges is never reached by omission: no app.setup.apply, no grant on refusal', async () => {
  // Only `power` is available (and it needs an approval): before D16 nothing was picked either; still nothing asked.
  const w = await world(profiled([{ id: 'power', title: 'Power', overlay: { permissions: ['priv.mount'], tools: ['git'] } }]));
  const r = await w.svc.apply(w.appId, {}, TERMINAL);
  assert.deepEqual([r.status, r.error.error, r.error.category, r.error.suggest], ['refused', 'profile-required', 'missing-input', ['power']]);
  assert.equal(r.approvalId, undefined);
  await untouched(w, 'power by omission');
  const plan = await w.svc.plan(w.appId);
  assert.equal(plan.defaultProfile, null, 'a profile that asks for an approval is never a default');
});

test('D16: the plan names decision 3\'s default (a read, nothing written); sent explicitly it applies; never with two input-free profiles', async () => {
  const one = await world(oneInputFree(), { features: { 'network.isolation': 'unsupported' } });
  const plan = await one.svc.plan(one.appId);
  assert.equal(plan.defaultProfile, 'plain');
  assert.equal(plan.state.profile, null, 'the state shows what is recorded, not the default');
  assert.equal(plan.steps.find((s) => s.step === 'profile').status, 'done', 'the wizard\'s profile step reads as pre-selected (UX unchanged)');
  assert.equal((await one.svc.changePlan(one.appId, {})).to.profile, null, 'the change preview does not pick either');
  await untouched(one, 'plan');
  // The interactive client sends the default it showed: an explicit profile, unchanged behaviour.
  const a = await one.svc.apply(one.appId, { profile: plan.defaultProfile }, OWNER);
  assert.equal(a.status, 'ready', JSON.stringify(a.error));
  assert.equal((await one.record()).profile, 'plain');
  assert.equal((await one.svc.plan(one.appId)).defaultProfile, null, 'recorded: no default over it');
  // Recorded: a later change without a profile keeps it (no new choice needed).
  assert.equal((await one.svc.apply(one.appId, {}, TERMINAL)).status, 'unchanged');

  const two = await world(profiled([
    { id: 'a', title: 'A', overlay: {}, recommended: true },
    { id: 'b', title: 'B', overlay: {} },
  ], { id: 'com.example.two' }));
  assert.equal((await two.svc.plan(two.appId)).defaultProfile, null, 'two input-free profiles: the owner chooses (not even the recommended one)');
  const r = await two.svc.apply(two.appId, {}, TERMINAL);
  assert.deepEqual([r.status, r.error.error, r.error.suggest], ['refused', 'profile-required', ['a', 'b']]);
  assert.equal(await two.record(), null);
});

test('D16: an explicit profile is unchanged (input-free → ready; privilege-adding → on hold, nothing granted before the approval)', async () => {
  const w = await world(oneInputFree(), { features: { 'network.isolation': 'unsupported' } });
  const r = await w.svc.apply(w.appId, { profile: 'power' }, TERMINAL);
  assert.equal(r.status, 'on-hold', JSON.stringify(r.error));
  assert.deepEqual(w.granted, []);
  assert.equal((await w.record()).profile, 'power');
});

test('plan.blocking is what apply refuses: an approvable grant is the approval, a hard blocker stays (the wizard\'s APPLY)', async () => {
  const w = await world(oneInputFree(), { features: { 'network.isolation': 'unsupported' } });
  const power = await w.svc.plan(w.appId, { profile: 'power' });
  assert.deepEqual(power.blocking, [], 'priv.mount/plain.read/git: the owner approves them at apply');
  assert.ok(power.approval, 'the approval the owner is shown');
  assert.notEqual(power.steps.find((s) => s.step === 'approval')?.status, 'skipped');
  const isolated = await w.svc.plan(w.appId, { profile: 'isolated' });
  assert.ok(isolated.blocking.some((b) => b.error === 'requirement-unsupported'), JSON.stringify(isolated.blocking));
  const refused = await w.svc.apply(w.appId, { profile: 'isolated' }, OWNER);
  assert.equal(refused.status, 'refused', 'a hard blocker in the plan is one apply refuses');
  assert.deepEqual(w.granted, [], 'plans and the refusal granted nothing');
});

test('D16: an app without profiles is unchanged (no profile asked, no refusal)', async () => {
  const s = await world(simple());
  assert.equal((await s.svc.apply(s.appId, {}, TERMINAL)).status, 'unchanged');
  assert.equal((await s.svc.plan(s.appId)).defaultProfile, null);
  // A setup without profiles: values only, as before.
  const m = await world(mailer());
  const h = await m.handle('SMTP_PASSWORD');
  const o = await m.svc.apply(m.appId, { values: { smtpHost: 'mail.example' }, secrets: { password: h } }, TERMINAL);
  assert.equal(o.status, 'ready', JSON.stringify(o.error));
  assert.equal((await m.svc.plan(m.appId)).defaultProfile, null);
});

// ── approvals ───────────────────────────────────────────────────────────────

const toolsProfiles = () => profiled([
  { id: 'power', title: 'Power', overlay: { permissions: ['priv.mount', 'plain.read'], tools: ['git'], context: ['API_KEY'] } },
]);

test('app.setup.apply: requested by the Terminal, on hold, never duplicated, grants only after approval, then ready', async () => {
  const w = await world(toolsProfiles());
  const r = await w.svc.apply(w.appId, { profile: 'power' }, TERMINAL);
  assert.equal(r.status, 'on-hold', JSON.stringify(r.error));
  const rec = await approvals.get(r.approvalId);
  assert.deepEqual(rec.requester, { kind: 'instance', appId: 'com.aura.terminal', instanceId: TERMINAL.instanceId, userId: 'default' });
  assert.equal(rec.action, 'app.setup.apply');
  // D139 (G-A): the profile adds a Context key, which an install asks the password for: forced + fresh.
  assert.deepEqual([rec.class, rec.level], ['forced', 'fresh']);
  assert.deepEqual(rec.payload.adds, { permissions: ['plain.read', 'priv.mount'], tools: ['git'], context: ['API_KEY'], homePrivate: false, homePrivateSidecars: [] });
  assert.equal(rec.payloadHash, payloadHash(rec.payload));
  assert.equal(rec.payload.configDigest, (await w.svc.plan(w.appId)).configDigest, 'bound to the digests');
  assert.ok(rec.display.title.includes('Mailer'));
  assert.deepEqual(w.granted, [], 'requests never grant before the approval');
  assert.equal((await w.summary()).state, 'awaiting-approval');
  assert.equal((await w.gate()).block.error, 'setup-required');

  // Resume while pending (and after a restart): the same request, no duplicate.
  assert.equal((await w.svc.resume(w.appId, TERMINAL)).approvalId, r.approvalId);
  assert.equal((await w.restart().resume(w.appId, TERMINAL)).approvalId, r.approvalId);
  assert.equal((await approvals.listPending()).length, 1);

  assert.equal((await approvals.approve(r.approvalId, OPERATOR)).ok, true);
  const done = await w.svc.resume(w.appId, TERMINAL);
  assert.equal(done.status, 'ready', JSON.stringify(done.error));
  assert.deepEqual(w.granted.map((g) => g.slice(0, 2)), [['permission', 'priv.mount'], ['context', 'API_KEY']], 'grantable parts become ordinary grants');
  assert.equal((await approvals.get(r.approvalId)).state, 'consumed');
  assert.equal((await w.gate()).ok, true);
  // After a restart the approved digest still authorizes the non-grantable requests (plain permission, tool).
  assert.equal((await w.restart().check(w.appId, w.manifest, { installationId: w.installationId })).ok, true);
});

// ── D17 (owner, 2026-12-06): profile permissions asked at setup, shown with their origin ───────────────

const d17Profiles = (over = {}) => profiled([
  { id: 'power', title: 'Power', overlay: { permissions: ['priv.mount', 'plain.read'] } },
  { id: 'plain', title: 'Plain', overlay: {} },
], { permissions: ['base.read'], ...over });
const effectivePerms = (w) => core.permissionOrigins(w.manifest, w.svc.manifestView(w.appId, w.manifest), null).map((p) => p.permission);

test('D17 (a): the approval lists only what is NEW; an already held grant is respected, not asked again (positive + negative)', async () => {
  const held = await world(d17Profiles(), { grants: ['permission:priv.mount'] });
  const r = await held.svc.apply(held.appId, { profile: 'power' }, OWNER);
  assert.equal(r.status, 'on-hold', JSON.stringify(r.error));
  assert.deepEqual((await approvals.get(r.approvalId)).payload.adds.permissions, ['plain.read'], 'priv.mount is held: not re-asked');
  await redis.flushall();
  const fresh = await world(d17Profiles({ id: 'com.example.d17b' }));
  const f = await fresh.svc.apply(fresh.appId, { profile: 'power' }, OWNER);
  assert.deepEqual((await approvals.get(f.approvalId)).payload.adds.permissions, ['plain.read', 'priv.mount'], 'nothing held: every addition asked');
  // A profile that adds nothing needs no approval (and is not a widening).
  await redis.flushall();
  const none = await world(d17Profiles({ id: 'com.example.d17c' }));
  assert.equal((await none.svc.apply(none.appId, { profile: 'plain' }, OWNER)).status, 'ready');
  assert.deepEqual(await approvals.listPending(), []);
});

test('D17 (b)+(d)+view: choosing a profile grants nothing; non-interactive waits on hold; the view shows the additions with origin only after the approval', async () => {
  const w = await world(d17Profiles());
  const r = await w.svc.apply(w.appId, { profile: 'power' }, TERMINAL);
  assert.equal(r.status, 'on-hold', 'a non-interactive caller gets the pending approval, never an implicit grant');
  assert.deepEqual(w.granted, [], '(b) no grant before the approval is consumed');
  assert.deepEqual(effectivePerms(w), ['base.read'], 'the view: nothing of the profile counts yet');
  assert.equal((await w.gate()).ok, false, 'and the app does not start with it');
  // (b) negative: a denial leaves nothing behind.
  assert.equal((await approvals.deny(r.approvalId, OPERATOR)).ok, true);
  const denied = await w.svc.resume(w.appId, TERMINAL);
  assert.notEqual(denied.status, 'ready');
  assert.deepEqual(w.granted, []);
  assert.deepEqual(effectivePerms(w), ['base.read']);
  // Asked again and approved: granted through the existing grant path, and now in the view with its origin.
  const again = await w.svc.apply(w.appId, { profile: 'power' }, TERMINAL);
  assert.equal(again.status, 'on-hold');
  assert.equal((await approvals.approve(again.approvalId, OPERATOR)).ok, true);
  assert.equal((await w.svc.resume(w.appId, TERMINAL)).status, 'ready');
  assert.deepEqual(w.granted.map((g) => g.slice(0, 2)), [['permission', 'priv.mount']]);
  const view = core.permissionOrigins(w.manifest, w.svc.manifestView(w.appId, w.manifest), (await w.svc.state(w.appId)).profile);
  assert.deepEqual(view, [
    { permission: 'base.read', origin: 'manifest' },
    { permission: 'plain.read', origin: 'profile:power' },
    { permission: 'priv.mount', origin: 'profile:power' },
  ]);
});

// ── D18 (owner, 2026-12-06): a direct manifest edit never widens what a ready app may do ──────────────

test('D18 invariant: a direct manifest edit (base or profile request added) changes no grant, no approval, no state; the authorization reads the validated configuration; the gate refuses', async () => {
  const w = await world(d17Profiles({ id: 'com.example.d18' }));
  assert.equal((await w.svc.apply(w.appId, { profile: 'plain' }, OWNER)).status, 'ready');
  const before = { perms: effectivePerms(w), summary: await w.summary(), record: await w.record() };
  assert.deepEqual(before.perms, ['base.read']);
  // The edit: no regular update (no onManifestChanged), just the file the registry reloads.
  w.manifest = profiled([
    { id: 'power', title: 'Power', overlay: { permissions: ['priv.mount', 'plain.read'] } },
    { id: 'plain', title: 'Plain', overlay: { permissions: ['apps.mount'], tools: ['docker'] } },
  ], { id: 'com.example.d18', permissions: ['base.read', 'apps.port'] });
  assert.deepEqual(effectivePerms(w), ['base.read'], 'neither the base nor the profile addition counts');
  assert.deepEqual(w.svc.manifestView(w.appId, w.manifest).tools, [], 'nor the added tool');
  assert.deepEqual(w.granted, [], 'no grant');
  assert.deepEqual(await approvals.listPending(), [], 'no approval created by the edit');
  assert.deepEqual([(await w.summary()).state, (await w.summary()).grantDigest], [before.summary.state, before.summary.grantDigest], 'no state change');
  const gate = await w.gate();
  assert.equal(gate.ok, false, 'the next start is refused until the setup re-resolves it');
  assert.ok(['repair-required', 'setup-blocked'].includes(gate.block.error), JSON.stringify(gate.block));
  // The gate's re-check may block it (the profile now asks for an unapproved apps.mount): a blocked app does not run and
  // falls back to its base declarations (pre-existing rule); the profile's addition never counts without app.setup.apply.
  assert.equal(effectivePerms(w).includes('apps.mount'), false, 'the profile addition never counts without the approval');
  assert.equal(effectivePerms(w).includes('apps.port'), false, 'nor the base addition: a refused setup app fails closed, never its live base');
  assert.equal((await w.gate()).ok, false, 'and it still does not start');
  assert.deepEqual(w.granted, []);
  assert.deepEqual(await approvals.listPending(), []);
});

test('D18: after a direct manifest edit, --resume on a ready app reports the gate\'s state (repair-required or blocked), never "unchanged"; it widens nothing', async () => {
  // A held grant: the added base permission stays authorized, so the edit is a configuration change (repair-required).
  const w = await world(d17Profiles({ id: 'com.example.d18r' }), { grants: ['permission:base.extra'] });
  assert.equal((await w.svc.apply(w.appId, { profile: 'plain' }, OWNER)).status, 'ready');
  assert.equal((await w.svc.resume(w.appId, OWNER)).status, 'unchanged', 'control: nothing changed, unchanged');
  const before = await w.summary();
  const original = w.manifest;
  w.manifest = d17Profiles({ id: 'com.example.d18r', permissions: ['base.read', 'base.extra'] });
  // --resume first (before any gate call): the report itself widens nothing.
  const answers = [];
  for (const actor of [OWNER, TERMINAL]) answers.push(await w.svc.resume(w.appId, actor));
  assert.deepEqual([w.granted, await approvals.listPending(), effectivePerms(w)], [[], [], ['base.read']], 'no grant, no approval, nothing widened by the report');
  const after = await w.summary();
  assert.deepEqual([after.state, after.configDigest, after.grantDigest], [before.state, before.configDigest, before.grantDigest], 'no state change by the report');
  const gate = await w.gate();
  assert.equal(gate.ok, false);
  assert.equal(gate.block.error, 'repair-required', JSON.stringify(gate.block));
  for (const res of answers) {
    assert.equal(res.status, 'refused', JSON.stringify(res));
    assert.deepEqual([res.error.error, res.error.state], [gate.block.error, 'repair-required'], 'the gate\'s answer');
    assert.equal(res.error.hint, gate.block.hint, 'the same way forward');
    assert.ok(!/--resume/.test(res.error.hint) && /--profile plain/.test(res.error.hint), `a hint that leads out of this state: ${res.error.hint}`);
  }
  assert.deepEqual([w.granted, await approvals.listPending()], [[], []]);
  assert.deepEqual(effectivePerms(w), ['base.read'], 'nor by the gate\'s refusal (D18: fail closed)');
  w.manifest = original;
  assert.equal((await w.svc.resume(w.appId, OWNER)).status, 'unchanged', 'edit undone: unchanged again');
  assert.equal((await w.gate()).ok, true);

  // Without the grant the edit asks for an unauthorized permission: the gate blocks it, and so does --resume (same code).
  const b = await world(d17Profiles({ id: 'com.example.d18b' }));
  assert.equal((await b.svc.apply(b.appId, { profile: 'plain' }, OWNER)).status, 'ready');
  b.manifest = d17Profiles({ id: 'com.example.d18b', permissions: ['base.read', 'priv.port'] });
  const bg = await b.gate();
  assert.equal(bg.ok, false);
  const br = await b.svc.resume(b.appId, OWNER);
  assert.deepEqual([br.status, br.error.error], ['refused', bg.block.error], JSON.stringify(br));
  if (bg.block.error === 'setup-blocked') assert.equal((await b.summary()).state, 'blocked', 'as the gate: the state follows');
  assert.deepEqual([b.granted, await approvals.listPending()], [[], []], 'nothing granted or asked by the report');
});

test('D18 fail closed: a direct base-permission edit → refused start → the permission is effective neither in the view nor on the authorization path (also blocked, and after a kernel restart)', async () => {
  const id = 'com.example.d18fc';
  const w = await world(d17Profiles({ id }), { grants: ['permission:base.extra'] });
  assert.equal((await w.svc.apply(w.appId, { profile: 'plain' }, OWNER)).status, 'ready');
  const edited = d17Profiles({ id, permissions: ['base.read', 'base.extra', 'priv.port'] });
  w.manifest = edited;
  // The two paths: the permission views (D17 rows) and what the authorization reads (AppCatalog.effectiveManifest,
  // the kernel's `declared` port, the instance's view in LifecycleEngine).
  const paths = () => ({
    view: effectivePerms(w),
    catalog: w.svc.manifestView(w.appId, w.manifest).permissions,
    instance: w.svc.manifestView(w.appId, w.manifest, null, `${id}-1`).permissions,
  });
  const notEffective = (label) => {
    for (const [path, perms] of Object.entries(paths())) {
      assert.ok(!perms.includes('base.extra') && !perms.includes('priv.port'), `${label}: ${path} = ${JSON.stringify(perms)}`);
    }
  };
  notEffective('before the start (the validated configuration)');
  const gate = await w.gate();
  assert.equal(gate.ok, false, 'the start is refused');
  notEffective('after the refused start');
  await w.svc.settled();
  await w.svc.recheck(w.appId);
  notEffective(`after the re-check (state ${(await w.summary()).state})`);
  assert.deepEqual([w.granted, await approvals.listPending()], [[], []], 'nothing granted or asked');
  // Kernel restart with the edit in place: the recovery finds no validated configuration → fail closed, not the base.
  w.restart();
  await w.svc.recover();
  notEffective(`after a kernel restart (state ${(await w.summary()).state})`);
  assert.equal((await w.gate()).ok, false);
  notEffective('after the restart\'s refused start');
  // Control: undo the edit → validated again → its configuration counts (not denied forever).
  w.manifest = d17Profiles({ id });
  await w.svc.recheck(w.appId);
  assert.equal((await w.gate()).ok, true, 'undone: starts again');
  assert.deepEqual(paths(), { view: ['base.read'], catalog: ['base.read'], instance: ['base.read'] });
});

test('denial → setup-failed (approval-denied), never ready', async () => {
  const w = await world(toolsProfiles());
  const r = await w.svc.apply(w.appId, { profile: 'power' }, OWNER);
  await approvals.deny(r.approvalId, OPERATOR, 'not now');
  const out = await w.svc.resume(w.appId, OWNER);
  assert.deepEqual([out.status, out.error.error, out.error.category], ['refused', 'approval-denied', 'needs-approval']);
  assert.match(out.error.message, /The owner says: "not now"/);
  assert.equal((await w.summary()).state, 'setup-failed');
  assert.equal((await w.gate()).ok, false);
  assert.deepEqual(w.granted, []);
});

test('revalidation: an approval for another configuration is not used; a new one is asked', async () => {
  const w = await world(profiled([
    { id: 'p1', title: 'One', overlay: { permissions: ['priv.mount'] } },
    { id: 'p2', title: 'Two', overlay: { permissions: ['priv.port'] } },
  ]));
  const r1 = await w.svc.apply(w.appId, { profile: 'p1' }, OWNER);
  await approvals.approve(r1.approvalId, OPERATOR);
  // The desired record changes behind the run (another client): the approved payload no longer matches.
  await store.update({ installationId: w.installationId }, (c) => ({ ...c, profile: 'p2', updatedAt: new Date().toISOString() }));
  const r2 = await w.svc.resume(w.appId, OWNER);
  assert.equal(r2.status, 'on-hold');
  assert.notEqual(r2.approvalId, r1.approvalId);
  assert.equal((await approvals.get(r1.approvalId)).state, 'cancelled');
  assert.deepEqual(w.granted, [], 'the stale approval granted nothing');
});

test('a Private Home: forced, password; granted through the home port; without the port it fails closed', async () => {
  const home = {
    granted: [],
    async homePrivateAuthorized(q) { return this.granted.some((g) => g.sidecar === (q.sidecar ?? '')); },
    async grantHomePrivate(g) { this.granted.push({ sidecar: '' }); for (const s of g.sidecars) this.granted.push({ sidecar: s }); },
    async privateHomeTeardown(t) { this.teardown = t; },
  };
  const m = profiled([{ id: 'private', title: 'Private', overlay: { homeEnvironment: 'private' } }], { homeEnvironments: { supported: ['app', 'private'] } });
  const w = await world(m, { home });
  // isAuthorized for home-private goes through the fake's grants via `held`
  w.deps.resolverPorts = ((orig) => async (q) => { const p = await orig(q); return { ...p, isAuthorized: (r) => (r.kind === 'home-private' ? home.granted.length > 0 : p.isAuthorized(r)) }; })(w.deps.resolverPorts);
  // The plan (what the wizard reads): the missing Private Home is the approval apply raises, not a blocker, so the
  // wizard's APPLY is offered (R4 RC10 vm5 20261208-020537: APPLY disabled on requirement-unauthorized home.private).
  // A read grants nothing.
  const plan = await w.svc.plan(w.appId, { profile: 'private' });
  assert.deepEqual(plan.blocking, [], JSON.stringify(plan.blocking));
  assert.equal(plan.approval?.adds.homePrivate, true, 'the Private Home is in the approval the owner is shown');
  assert.deepEqual(home.granted, [], 'the plan granted nothing');
  const r = await w.svc.apply(w.appId, { profile: 'private' }, OWNER);
  assert.equal(r.status, 'on-hold', JSON.stringify(r.error));
  const rec = await approvals.get(r.approvalId);
  assert.deepEqual([rec.class, rec.level, rec.payload.adds.homePrivate], ['forced', 'fresh', true]);
  assert.equal(rec.display.highRisk[0].item, 'Private Home');
  await approvals.approve(r.approvalId, OPERATOR);
  assert.equal((await w.svc.resume(w.appId, OWNER)).status, 'ready');
  assert.equal(home.granted.length, 1);
  w.stopped.length = 0;

  // Revocation: blocked, stopped, the desired home stays private; re-authorization: ready, no values asked.
  const digest = (await w.summary()).configDigest;
  home.granted = [];
  await w.svc.recheck(w.appId);
  assert.equal((await w.summary()).state, 'blocked');
  assert.deepEqual(w.stopped, [w.appId]);
  assert.equal(home.teardown?.appId, w.appId, 'the private sessions are torn down (P9)');
  assert.equal((await w.record()).profile, 'private', 'desired unchanged: never the App Home');
  const g = await w.gate();
  assert.deepEqual([g.ok, g.block.error, g.block.category], [false, 'setup-blocked', 'needs-setup']);
  home.granted = [{ sidecar: '' }];
  await w.svc.recheck(w.appId);
  const s = await w.summary();
  assert.deepEqual([s.state, s.configDigest], ['ready', digest]);

  const noPort = await world(AppManifestSchema.parse({ ...m, id: 'com.example.noport' }));
  const n = await noPort.svc.apply(noPort.appId, { profile: 'private' }, OWNER);
  assert.equal(n.status, 'on-hold');
  await approvals.approve(n.approvalId, OPERATOR);
  const nr = await noPort.svc.resume(noPort.appId, OWNER);
  assert.equal(nr.status, 'refused');
  assert.notEqual((await noPort.summary()).state, 'ready');
});

// ── blocked by a revoked grant, a policy, a lost feature ────────────────────

test('blocked: a revoked grant, a D64 policy off, a lost feature; re-authorized → ready without new values', async () => {
  const m = profiled([{ id: 'p', title: 'P', overlay: { permissions: ['priv.mount'] }, setup: { requirements: [{ feature: 'resources.limits', level: 'required' }] } }]);
  const w = await world(m, { grants: ['permission:priv.mount'] });
  assert.equal((await w.svc.apply(w.appId, { profile: 'p' }, OWNER)).status, 'ready');
  const digest = (await w.summary()).configDigest;
  for (const [lose, restore] of [
    [() => w.held.delete('permission:priv.mount'), () => w.held.add('permission:priv.mount')],
    [() => { w.features['resources.limits'] = 'unsupported'; }, () => { w.features['resources.limits'] = 'supported'; }],
  ]) {
    w.stopped.length = 0;
    lose();
    await w.svc.recheck(w.appId);
    assert.equal((await w.summary()).state, 'blocked');
    assert.deepEqual(w.stopped, [w.appId], 'workloads stopped');
    assert.equal((await w.gate()).ok, false);
    restore();
    await w.svc.recheck(w.appId);
    const s = await w.summary();
    assert.deepEqual([s.state, s.configDigest], ['ready', digest]);
  }
  assert.ok(w.audits.some((a) => a.action === 'app.setup.blocked'));
});

test('blockingDecision: only lost authorizations, policies or features block; a plain config error is a repair', () => {
  const summary = { state: 'ready', configDigest: 'd', grantDigest: 'g' };
  const r = (blocking, effective = null) => ({ blocking, effective, requested: { homeEnvironment: 'app' }, configDigest: 'd', grantDigest: 'g' });
  assert.equal(blockingDecision(summary, r([{ error: 'config-invalid', message: 'x' }])).kind, 'none');
  const b = blockingDecision(summary, r([{ error: 'policy-refused', message: 'off', policy: 'app-private-home' }]));
  assert.deepEqual([b.kind, b.error.error, b.error.policy], ['block', 'setup-blocked', 'app-private-home']);
  assert.equal(blockingDecision({ ...summary, state: 'blocked' }, r([], { configDigest: 'd' })).kind, 'unblock');
  assert.equal(blockingDecision({ ...summary, state: 'blocked', configDigest: 'other' }, r([], {})).kind, 'none');
});

// ── hooks and init ──────────────────────────────────────────────────────────

const hooked = (over = {}) => mailer({ init: { hook: true, idempotent: true, timeoutSec: 5 }, readiness: { hook: true }, ...over });

test('a hook-bearing app without the maintenance start fails closed (setup-failed, never ready)', async () => {
  const w = await world(hooked());
  const h = await w.handle('SMTP_PASSWORD');
  const r = await w.svc.apply(w.appId, { values: { smtpHost: 'h' }, secrets: { password: h } }, OWNER);
  assert.equal(r.status, 'initializing');
  await w.svc.settled();
  const s = await w.summary();
  assert.deepEqual([s.state, s.error.error, s.error.hint], ['setup-failed', 'setup-failed', NO_MAINTENANCE_HINT]);
  assert.equal((await w.gate()).ok, false);
});

test('onSetup + onValidate in a setup maintenance start → ready; the gate lets only that start through while initializing', async () => {
  let seen = null;
  let release;
  const held = new Promise((r) => { release = r; });
  const starter = fakeStarter({ onSetup: async (b) => { seen = b; await held; return { ok: true }; }, onValidate: () => ({ ok: true }) });
  const w = await world(hooked(), { starter });
  const h = await w.handle('SMTP_PASSWORD');
  const r = await w.svc.apply(w.appId, { values: { smtpHost: 'h' }, secrets: { password: h } }, OWNER);
  assert.equal(r.status, 'initializing');
  // While initializing: a normal start is refused, the engine's own maintenance start passes.
  const normal = await w.gate();
  const maint = await w.svc.check(w.appId, w.manifest, { installationId: w.installationId, maintenance: 'setup' });
  release();
  await w.svc.settled();
  assert.equal(normal.ok, false);
  assert.equal(maint.ok, true);
  assert.deepEqual(starter.calls.map((c) => c[0]), ['start', 'onSetup', 'onValidate', 'finish']);
  assert.deepEqual([seen.reason, seen.attempt, seen.previousDigest], ['setup', 1, null]);
  assert.equal(seen.configDigest, (await w.summary()).configDigest);
  assert.equal((await w.summary()).state, 'ready');
});

test('a failing hook or validation: setup-failed with the app\'s words; a failed reconfiguration keeps the old ready digest', async () => {
  let fail = false;
  const starter = fakeStarter({
    onSetup: () => (fail ? { ok: false, message: 'cannot reach\nthe SMTP server' } : { ok: true }),
    onValidate: () => ({ ok: true }),
  });
  const w = await world(hooked(), { starter });
  const h = await w.handle('SMTP_PASSWORD');
  await w.svc.apply(w.appId, { values: { smtpHost: 'h' }, secrets: { password: h } }, OWNER);
  await w.svc.settled();
  const old = await w.summary();
  assert.equal(old.state, 'ready');
  fail = true;
  await w.svc.reconfigure(w.appId, { values: { smtpHost: 'other' } }, OWNER);
  await w.svc.settled();
  const s = await w.summary();
  assert.deepEqual([s.state, s.error.error], ['setup-failed', 'hook-failed']);
  assert.match(s.error.message, /The app says: "cannot reach the SMTP server"/);
  assert.equal(s.configDigest, old.configDigest, 'the summary keeps the last ready digest, never the new one');
  assert.equal((await w.gate()).ok, false);

  const v = await world(hooked({}), { starter: fakeStarter({ onSetup: () => ({ ok: true }), onValidate: () => ({ ok: false, fieldErrors: { smtpHost: 'unknown host' } }) }) });
  v.manifest = AppManifestSchema.parse({ ...v.manifest });
  const vh = await v.handle('SMTP_PASSWORD');
  await v.svc.apply(v.appId, { values: { smtpHost: 'h' }, secrets: { password: vh } }, OWNER);
  await v.svc.settled();
  const vs = await v.summary();
  assert.deepEqual([vs.state, vs.error.fieldErrors], ['setup-failed', { smtpHost: 'unknown host' }]);
});

test('kernel restart during initializing: retried idempotently with the next attempt, then setup-failed after the limit', async () => {
  const seen = [];
  const starter = fakeStarter({ onSetup: (b) => { seen.push(b); return { ok: true }; }, onValidate: () => ({ ok: true }) });
  const w = await world(hooked(), { starter: null });
  const h = await w.handle('SMTP_PASSWORD');
  // The run reaches initializing, then the kernel dies (no maintenance start yet in this world).
  await w.svc.apply(w.appId, { values: { smtpHost: 'h' }, secrets: { password: h } }, OWNER);
  await w.svc.settled();
  // Put it back to initializing as a killed kernel leaves it.
  let s = await w.summary();
  s = await machine.transition(w.installationId, s, 'configuring');
  s = await machine.transition(w.installationId, s, 'initializing', { attempt: 1, step: 'init' });
  w.starter = starter;
  const svc = w.restart();
  await svc.recover();
  await svc.settled();
  assert.equal((await w.summary()).state, 'ready');
  assert.deepEqual(seen.map((b) => b.attempt), [2], 'one retry, the next attempt, same digest');

  s = await w.summary();
  s = await machine.transition(w.installationId, s, 'configuring');
  s = await machine.transition(w.installationId, s, 'initializing', { attempt: MAX_INIT_ATTEMPTS, step: 'init' });
  const again = w.restart();
  await again.recover();
  await again.settled();
  assert.equal((await w.summary()).state, 'setup-failed');
});

test('resume at configuring continues the recorded run', async () => {
  const w = await world(mailer());
  const h = await w.handle('SMTP_PASSWORD');
  let s = await machine.begin(w.installationId, w.manifest);
  s = await machine.transition(w.installationId, s, 'configuring', { step: 'values' });
  await store.update({ installationId: w.installationId }, () => ({
    v: 1, setupVersion: 1, profile: null, values: { smtpHost: 'h' }, secrets: { password: h }, overrides: {}, updatedAt: new Date().toISOString(), updatedBy: 'user:default',
  }));
  const r = await w.restart().resume(w.appId, OWNER);
  assert.equal(r.status, 'ready', JSON.stringify(r.error));
});

test('the gate refuses a ready app whose resolved digest changed (repair-required), and every non-ready state', async () => {
  const w = await world(mailer());
  const h = await w.handle('SMTP_PASSWORD');
  await w.svc.apply(w.appId, { values: { smtpHost: 'h' }, secrets: { password: h } }, OWNER);
  assert.equal((await w.gate()).ok, true);
  w.manifest = mailer({ fields: { ...w.manifest.setup.fields, extra: { type: 'string', title: 'Extra', default: 'x' } } });
  const g = await w.gate();
  assert.deepEqual([g.ok, g.block.error, g.block.category], [false, 'repair-required', 'needs-setup']);
  assert.equal(w.svc.knownBlock(w.appId).error, 'repair-required', 'the supervisor skip knows it');
});

// ── secrets (D56) ───────────────────────────────────────────────────────────

test('askSecret: a credential.store request for the app, never a value; only a secret field', async () => {
  const w = await world(mailer());
  const { approvalId } = await w.svc.askSecret(w.appId, 'password', TERMINAL);
  const rec = await approvals.get(approvalId);
  assert.equal(rec.action, 'credential.store');
  assert.deepEqual(rec.payload, { name: askSecretName(w.appId, 'password'), for: w.appId });
  await assert.rejects(w.svc.askSecret(w.appId, 'smtpHost', TERMINAL), (e) => e.code === 'config-invalid');
  // The owner stored it under that name (the shell's dialog): the engine binds the handle.
  await w.vault.store('default', askSecretName(w.appId, 'password'), 'typed', { consumer: w.appId });
  const m = mailer({ fields: { ...mailer().setup.fields, password: { type: 'secret', title: 'SMTP password', required: true, secret: { source: 'ask' } } } });
  w.manifest = m;
  const r = await w.svc.apply(w.appId, { values: { smtpHost: 'h' } }, OWNER);
  assert.equal(r.status, 'ready', JSON.stringify(r.error));
  assert.match((await w.record()).secrets.password, /^cred_/);
  const handles = await w.svc.secretHandles(w.appId, OWNER);
  assert.ok(handles.every((x) => /^cred_/.test(x.handle)) && handles.length === 1, 'generated secrets are not offered');
});

const asking = (id = 'com.example.mailer') => mailer({ fields: {
  password: { type: 'secret', title: 'SMTP password', required: true, secret: { source: 'ask' } },
} }, { id });
/** The name before it carried a digest: the last part of the app id and the field. */
const OLD_NAME = 'SETUP_MAILER_PASSWORD';

test('askSecret: apps with the same last id part, and fields that read the same, never share a vault name', async () => {
  const pairs = [
    ['com.good.mailer', 'password'], ['org.evil.mailer', 'password'], ['mailer', 'password'],
    ['com.x.a', 'b_c'], ['com.x.a_b', 'c'], ['com.x.a-b', 'c'], ['com.x.a', 'bC'], ['com.x.a', 'BC'], ['com.x.a', 'bc'],
    ['com.x.a', `p${'x'.repeat(62)}1`], ['com.x.a', `p${'x'.repeat(62)}2`],
  ];
  const names = pairs.map(([a, f]) => askSecretName(a, f));
  assert.equal(new Set(names).size, pairs.length);
  for (const n of names) assert.ok(core.isCredentialName(n) && !n.startsWith(core.SETUP_SECRET_PREFIX), n);
  assert.match(askSecretName('com.good.mailer', 'password'), /^SETUP_MAILER_PASSWORD_[0-9A-F]{24}$/, 'still readable');

  // One vault: what the owner types for one app is never bound to, or stored over the entry of, the other.
  const evil = await world(asking('org.evil.mailer'));
  const good = await world(asking('com.good.mailer'));
  const evilAsk = (await approvals.get((await evil.svc.askSecret(evil.appId, 'password', TERMINAL)).approvalId)).payload;
  const goodAsk = (await approvals.get((await good.svc.askSecret(good.appId, 'password', OWNER)).approvalId)).payload;
  await evil.vault.store('default', evilAsk.name, 'one', { consumer: evilAsk.for });
  await evil.vault.store('default', goodAsk.name, 'two', { consumer: goodAsk.for });
  assert.equal(await evil.vault.reveal('default', evilAsk.name, evil.appId), 'one');
  assert.equal(await evil.vault.reveal('default', goodAsk.name, good.appId), 'two');
  assert.equal(await evil.vault.handleOf('default', goodAsk.name, evil.appId), null);
});

test('askSecret: the approval names the app by its full id, the secret and the field', async () => {
  const titles = new Set();
  // Two requesters: one may have only one request waiting.
  for (const [id, actor] of [['com.good.mailer', OWNER], ['org.evil.mailer', TERMINAL]]) {
    const w = await world(asking(id));
    const { display, payload } = await approvals.get((await w.svc.askSecret(id, 'password', actor)).approvalId);
    titles.add(display.title);
    assert.deepEqual(payload, { name: askSecretName(id, 'password'), for: id });
    assert.equal(display.title, `Enter the secret ${askSecretName(id, 'password')}`);
    assert.ok(display.details[0].startsWith('Used by: ') && display.details[0].includes(id), display.details[0]);
    assert.ok(display.details[1].includes(askSecretName(id, 'password')));
    assert.equal(display.reason, 'Setup field: SMTP password');
  }
  assert.equal(titles.size, 2, 'two apps, two names');
});

test('a value under the old shared name: an existing setup keeps its handle; a new one is asked, never bound to it', async () => {
  // Set up before the change: the record holds the handle.
  const w = await world(asking());
  const { handle: old } = await w.vault.store('default', OLD_NAME, 'before', { consumer: w.appId });
  assert.equal((await w.svc.apply(w.appId, { secrets: { password: old } }, OWNER)).status, 'ready');
  assert.equal((await w.gate()).ok, true);
  assert.equal((await w.svc.apply(w.appId, {}, OWNER)).status, 'unchanged');
  assert.equal((await w.record()).secrets.password, old);

  // Typed but not applied before the change: asked again, and the old entry stays on offer as a stored secret.
  const fresh = await world(asking('com.good.mailer'));
  const { handle } = await fresh.vault.store('default', OLD_NAME, 'before', { consumer: fresh.appId });
  assert.notEqual((await fresh.svc.apply(fresh.appId, {}, OWNER)).status, 'ready');
  assert.equal((await fresh.record())?.secrets.password, undefined);
  assert.deepEqual(await fresh.svc.secretHandles(fresh.appId, OWNER), [{ handle, label: OLD_NAME }]);
});

test('a secret entered again replaces a handle to the old shared name, and no other handle', async () => {
  const w = await world(asking());
  const { handle: old } = await w.vault.store('default', OLD_NAME, 'before', { consumer: w.appId });
  assert.equal((await w.svc.apply(w.appId, { secrets: { password: old } }, OWNER)).status, 'ready');
  const { handle: again } = await w.vault.store('default', askSecretName(w.appId, 'password'), 'after', { consumer: w.appId });
  // Named in the change itself: the owner's pick counts.
  assert.equal((await w.svc.apply(w.appId, { secrets: { password: old } }, OWNER)).status, 'unchanged');
  assert.equal((await w.svc.changePlan(w.appId, {})).unchanged, false, 'the preview says so');
  assert.equal((await w.svc.apply(w.appId, {}, OWNER)).status, 'ready');
  assert.equal((await w.gate()).effective.secrets.password, again);
  assert.equal((await w.record()).secrets.password, again);
  assert.equal(await w.vault.reveal('default', OLD_NAME, w.appId), 'before', 'the old entry is left alone');
  // A stored secret the owner picked is not replaced.
  const { handle: picked } = await w.vault.store('default', 'SMTP_PASSWORD', 'picked', { consumer: w.appId });
  assert.equal((await w.svc.apply(w.appId, { secrets: { password: picked } }, OWNER)).status, 'ready');
  assert.equal((await w.svc.apply(w.appId, {}, OWNER)).status, 'unchanged');
  assert.equal((await w.record()).secrets.password, picked);
});

test('approval wording: one item per added privilege, high-risk first', () => {
  const items = setupApprovalItems({ adds: { permissions: ['apps.mount', 'plain'], tools: ['docker'], context: ['K'], homePrivate: true, homePrivateSidecars: ['terminal'] } });
  assert.deepEqual(items.filter((i) => i.highRisk).map((i) => i.key), ['home:private', 'home-sidecar:terminal', 'tool:docker', 'permission:apps.mount', 'context:K']);
  assert.deepEqual(items.filter((i) => !i.highRisk).map((i) => i.key), ['permission:plain']);
});

// ── one app id, two installations ───────────────────────────────────────────

const REUSED = 'com.example.reused';
/** Two profiles: `power` adds enforced permissions (needs the approval), `plain` adds nothing (none asked); `over`: e.g. init hooks. */
const reused = (over = {}, scopeId = 'user') => ({ ...profiled([
  { id: 'power', title: 'Power', overlay: { permissions: ['apps.port'], tools: ['docker'] } },
  { id: 'plain', title: 'Plain', overlay: {} },
], { id: REUSED, ...over }), scopeId });

/** The app hosts lifecycle as compose.ts wires it, over this world's engine. */
const lifecycleOf = (w) => new AppHostLifecycle(registry, null, {
  forgetSetup: (id, userId) => store.forgetInstallation(id, userId),
  forgetSetupState: (appId, scope) => w.svc.forgetApp(appId, scope),
});
/** The authorization path: PermissionManager over the effective manifest (LifecycleEngine `getById`). */
const authz = (w) => new PermissionManager({ getById: (id) => (id === w.appId ? w.svc.manifestView(id, w.manifest) : null) });
const facts = (originId, scope = 'user') => ({ appId: REUSED, originId, scope, source: SRC });
const holds = (w, permission = 'apps.port') => authz(w).hasPermission(REUSED, permission);

/** `power` approved and ready, seen by the gate: apps.port really held. */
async function approvedPower(o = {}) {
  const w = await world(reused({}, o.scope), o);
  // The copy the registry serves (its manifest's scope), as ExecutionContexts `installationRunAs`.
  w.deps.installation = async () => { const i = await registry.findInstallation(REUSED, w.manifest.scopeId); return i?.state === 'active' ? { installationId: i.installationId } : null; };
  const r = await w.svc.apply(w.appId, { profile: 'power' }, OWNER);
  assert.equal(r.status, 'on-hold', JSON.stringify(r.error));
  assert.equal(authz(w).hasPermission(REUSED, 'apps.port'), false, 'control: a request is not a permission');
  assert.equal((await approvals.approve(r.approvalId, OPERATOR)).ok, true);
  const done = await w.svc.resume(w.appId, OWNER);
  assert.equal(done.status, 'ready', JSON.stringify(done.error));
  const gate = await w.gate();
  assert.equal(gate.ok, true, JSON.stringify(gate.block));
  assert.equal(authz(w).hasPermission(REUSED, 'apps.port'), true, 'control: held after the approval');
  w.held.clear(); // GrantStore and overlay grants end with the removal on their own (tested elsewhere)
  return w;
}

test('a removed app\'s approved setup never reaches the next app under its id: no permission, tool, home, sidecar value or refusal', async () => {
  const w = await approvedPower();
  const life = lifecycleOf(w);
  const old = w.installationId;
  assert.deepEqual(await life.retireApp(REUSED, 'user'), [old]);
  const { installation } = await life.sync(facts(randomUUID()));
  assert.notEqual(installation.installationId, old, 'a new installation');

  const nothing = async (when) => {
    assert.equal(authz(w).hasPermission(REUSED, 'apps.port'), false, `${when}: apps.port was approved for the removed app only`);
    assert.deepEqual(w.svc.manifestView(REUSED, w.manifest).tools, [], when);
    assert.equal(w.svc.effectiveHome(REUSED), null, when);
    assert.equal(await w.svc.sidecarValues(REUSED), null, when);
    assert.equal(w.svc.knownBlock(REUSED), null, when);
  };
  await nothing('before any setup');
  const r = await w.svc.apply(REUSED, { profile: 'power' }, OWNER);
  assert.equal(r.status, 'on-hold', 'the new app asks again');
  await nothing('while its approval waits');
});

test('the next app\'s own setup hooks run without the removed app\'s permissions', async () => {
  const seen = [];
  const starter = fakeStarter({ onSetup: () => { seen.push(authz(w).hasPermission(REUSED, 'apps.port')); return { ok: true }; } });
  const w = await approvedPower({ starter });
  const life = lifecycleOf(w);
  await life.retireApp(REUSED, 'user');
  w.manifest = reused({ setup: { version: 1, fields: {}, init: { hook: true, idempotent: true, timeoutSec: 5 } } });
  await life.sync(facts(randomUUID()));
  const r = await w.svc.apply(REUSED, { profile: 'plain' }, OWNER);
  assert.equal(r.status, 'initializing', `no approval asked: ${JSON.stringify(r.error)}`);
  await w.svc.settled();
  assert.deepEqual(seen, [false], 'its code ran once, without apps.port');
});

test('the removed app\'s validated configuration does not cap the next app\'s own declarations', async () => {
  const w = await approvedPower();
  const life = lifecycleOf(w);
  await life.retireApp(REUSED, 'user');
  w.manifest = reused({ permissions: ['base.read'] });
  await life.sync(facts(randomUUID()));
  assert.equal((await w.gate()).ok, false, 'not set up yet');
  assert.deepEqual(w.svc.manifestView(REUSED, w.manifest).permissions, ['base.read']);
});

test('keep data: another app under the id starts with nothing; the same app restored has its approved setup after the gate validated it', async () => {
  const origin = randomUUID();
  const other = await approvedPower();
  await lifecycleOf(other).reserveApp(REUSED, 'user');
  assert.equal(authz(other).hasPermission(REUSED, 'apps.port'), false, 'uninstalled');
  await lifecycleOf(other).sync(facts(origin));
  assert.equal(authz(other).hasPermission(REUSED, 'apps.port'), false, 'another origin');

  await redis.flushall();
  const same = await approvedPower();
  const life = lifecycleOf(same);
  const before = await registry.getInstallation(same.installationId);
  await life.reserveApp(REUSED, 'user');
  const { installation } = await life.sync(facts(before.originId));
  assert.equal(installation.installationId, same.installationId, 'D20: the same installation');
  assert.equal(authz(same).hasPermission(REUSED, 'apps.port'), false, 'not before the gate');
  const gate = await same.gate();
  assert.equal(gate.ok, true, JSON.stringify(gate.block));
  assert.equal(authz(same).hasPermission(REUSED, 'apps.port'), true, 'its own approval, validated anew');
});

test('the running AuraOS wires it: ending an installation reaches the engine of the live manager', async () => {
  const key = '__aura_app_manager__';
  const had = globalThis[key];
  const forgotten = [];
  const ports = [];
  try {
    globalThis[key] = {
      setup: { forgetApp: (id, scope) => forgotten.push([id, scope]) },
      registry: { getScopeId: () => 'user' }, portExpose: { forgetApp: (id) => { ports.push(id); return 0; } },
    };
    const { lifecycle } = createAppHostServices();
    lifecycle.registry = registry;
    await lifecycle.reserveApp(REUSED, 'user');
    assert.deepEqual(forgotten, [[REUSED, 'user']]);
    assert.deepEqual(ports, [REUSED], 'and its saved port exposures');
    globalThis[key] = undefined;
    await lifecycle.reserveApp(REUSED, 'user'); // before boot: nothing to forget, no throw
  } finally { globalThis[key] = had; }
});

/** The next resolution waits until `release()`; `reached` settles when it is there. */
function holdResolution(w) {
  const real = w.deps.resolverPorts;
  let release; let arrived;
  const gate = new Promise((ok) => { release = ok; });
  const reached = new Promise((ok) => { arrived = ok; });
  w.deps.resolverPorts = async (q) => { w.deps.resolverPorts = real; const ports = await real(q); arrived(); await gate; return ports; };
  return { release, reached };
}

for (const [name, begin] of [
  ['start check', (w) => w.gate()],
  ['re-check', (w) => w.svc.recheck(REUSED)],
]) {
  test(`a ${name} still under way when the app is removed writes nothing for the next app under the id`, async () => {
    const w = await approvedPower();
    const life = lifecycleOf(w);
    const held = holdResolution(w);
    const late = begin(w);
    await held.reached;
    await life.retireApp(REUSED, 'user');
    await life.sync(facts(randomUUID()));
    w.stopped.length = 0;
    held.release();
    const d = await late;
    if (d) assert.equal(d.ok, false, 'the removed app does not start any more');
    assert.equal(holds(w), false, 'apps.port was approved for the removed app only');
    assert.equal(w.svc.knownBlock(REUSED), null, 'nor its refusal');
    assert.deepEqual(w.stopped, [], 'and it stops nothing of the new app');
  });
}

test('a copy landing in a higher scope inherits nothing from the approved app it shadows, which keeps its own', async () => {
  const w = await approvedPower({ scope: 'global' });
  const life = lifecycleOf(w);
  const shadowed = w.manifest;
  w.manifest = reused();
  assert.equal(holds(w), false, 'as soon as the registry serves the copy');
  const { installation } = await life.sync(facts(randomUUID(), 'user'));
  await w.svc.recheck(REUSED);
  assert.equal(holds(w), false, 'after its installation and a re-check');
  assert.equal((await w.svc.check(REUSED, w.manifest, { installationId: installation.installationId })).ok, false, 'not set up');
  assert.equal(w.svc.effectiveHome(REUSED), null);
  await life.retireApp(REUSED, 'user');
  w.manifest = shadowed;
  assert.equal(holds(w), true, 'the copy is gone: the global app has what was approved for it');
  assert.equal(w.svc.knownBlock(REUSED), null, 'and not the refusal of the copy');
});

test('removing a hidden copy in a lower scope takes nothing from the running app, nor its D18 cap', async () => {
  const w = await approvedPower();
  const life = lifecycleOf(w);
  await life.sync(facts(randomUUID(), 'global'));
  assert.equal(holds(w), true, 'a hidden copy landing changes nothing');
  await life.retireApp(REUSED, 'global');
  assert.equal(holds(w), true, 'nor its removal');
  // A direct manifest edit, refused at the next start: the last validated configuration stays the cap.
  await life.sync(facts(randomUUID(), 'global'));
  w.manifest = reused({ permissions: ['apps.mount'] });
  assert.equal((await w.gate()).ok, false);
  await life.reserveApp(REUSED, 'global');
  assert.deepEqual(w.svc.manifestView(REUSED, w.manifest).permissions, []);
});

test('a check whose own read records the installation (an app discovered moments ago) still counts', async () => {
  const w = await world(reused());
  const life = lifecycleOf(w);
  await life.retireApp(REUSED, 'user');
  // As ExecutionContexts `installationRecord` (`ensureInstallation`): a missing record is created on the read.
  const origin = randomUUID();
  w.deps.installation = async () => ({ installationId: (await life.sync(facts(origin))).installation.installationId });
  assert.equal((await w.svc.check(REUSED, w.manifest, { installationId: 'none-yet' })).ok, false);
  assert.equal(w.svc.knownBlock(REUSED)?.error, 'setup-required', 'its refusal is kept: the supervisor skips the app');
  assert.equal((await w.svc.apply(REUSED, { profile: 'plain' }, OWNER)).status, 'ready');
  const { installationId } = await registry.findInstallation(REUSED, 'user');
  assert.equal((await w.svc.check(REUSED, w.manifest, { installationId })).ok, true);
});
