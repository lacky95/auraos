// D112 per-app interface grants, core side: the `interface.use` permission in
// GrantStore (binding, tools, generic expiry enforced on read and across a
// restart, touch, expireDue, revokeMatching), the shared verdict
// (`interfaceGrantState`), the approval kind and its server-side choice
// checks, the manifest `delegation` opt-in, the `interface-grants` switch and
// the relay note (D89 B4 claim + `g`). Against a REAL valkey-server.
//
//   pnpm --filter @aura/core build && node --test test/interface-grants.test.mjs
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KvServer, createRedis } from '@aura/kv-store';
import {
  GrantStore, GrantError, Authorizer, interfaceUsePermission, parseInterfaceUsePermission, INTERFACE_USE_PERMISSION_RE,
  isPrivilegedPermission, supportsExpiry, isGrantExpired, userScope, userAttribution, TOUCH_INTERVAL_MS,
  interfaceGrantState, consumesInterface, interfaceGrantAsk, askPermission,
} from '../dist/auth/index.js';
import {
  APPROVAL_ACTIONS, APPROVAL_CLASS, approvalClassOf, EXPIRY_OPTIONS, EXPIRY_DURATION_MS, MIN_CUSTOM_EXPIRY_MS,
  resolveExpiry, chosenSubset, validateChoice, ApprovalChoiceError,
} from '../dist/approvals/index.js';
import { AppManifestSchema } from '../dist/types/manifest.js';
import { SECURITY_OPTIONS, INTERFACE_GRANTS_OPTION, securityOption, securityPolicyValue } from '../dist/security/options.js';
import { relayKey, signRelayClaim, verifyRelayClaim, verifyRelayNote, RELAY_GRANT_TTL_S, RELAY_CLAIM_TTL_S } from '../dist/app-hosts/relayClaim.js';
import { OsEventBus } from '../dist/ipc/OsEventBus.js';

const DATA_DIR = mkdtempSync(join(tmpdir(), 'aura-d112-'));
const server = new KvServer();
let redis;
let clock = 1_900_000_000_000;
const now = () => clock;
let grants;

const PERM = 'interface.use:com.aura.aurashelld/shell';
const APP = { kind: 'app', id: 'io.lakner.chatgpt' };
const SCOPE = userScope('default');
const BY = userAttribution({ userId: 'default', sessionId: '0123456789abcdef' });
const BINDING = { provider: 'com.aura.aurashelld', name: 'shell', kind: 'http/mcp', providerInstallationId: 'inst-shelld-1' };
const give = (over = {}) => grants.grant(APP, PERM, {
  by: BY, scope: SCOPE, appScope: 'user', installationId: 'inst-gpt-1', interface: BINDING,
  tools: ['list_windows', 'focus_window'], expiresAt: clock + 3_600_000, approval: 'ap_test1', ...over,
});

const events = [];
const onChange = (e) => events.push(e);

before(async () => {
  const uri = await server.start({ dataDir: join(DATA_DIR, 'kv') });
  redis = createRedis(uri);
  grants = new GrantStore(() => redis, now);
  OsEventBus.on('permissions:changed', onChange);
});

after(async () => {
  OsEventBus.off('permissions:changed', onChange);
  redis?.disconnect();
  await server.stop();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

// ── the permission ───────────────────────────────────────────────────────────

test('interface.use names one provider app and one interface', () => {
  assert.equal(interfaceUsePermission('com.aura.aurashelld', 'shell'), PERM);
  assert.deepEqual(parseInterfaceUsePermission(PERM), { provider: 'com.aura.aurashelld', name: 'shell' });
  for (const bad of ['interface.use:*', 'interface.use:com.aura.aurashelld/*', 'interface.use:com.aura.aurashelld',
    'interface.use:Com.Aura/shell', 'interface.use:aurashelld/shell', 'interface.use:com.aura.aurashelld/Shell', 'interface.use:com.aura.aurashelld/a/b']) {
    assert.equal(INTERFACE_USE_PERMISSION_RE.test(bad), false, bad);
    assert.equal(parseInterfaceUsePermission(bad), null, bad);
  }
  assert.equal(isPrivilegedPermission(PERM), true);
  assert.equal(supportsExpiry(PERM), true);
  for (const p of ['notifications.popup', 'credential.read:GITHUB_TOKEN', 'context.read:X', 'terminal.embed']) assert.equal(supportsExpiry(p), false, p);
});

test('an interface grant is an app\'s, for one user, with its provider binding and an explicit tool list', async () => {
  await assert.rejects(grants.grant(APP, PERM, { by: BY, installationId: 'inst-gpt-1', interface: BINDING, tools: ['a'] }),
    (e) => e instanceof GrantError && e.status === 400, 'OS-wide scope is refused');
  await assert.rejects(grants.grant({ kind: 'apiKey', id: 'k1' }, PERM, { by: BY, scope: SCOPE, interface: BINDING, tools: ['a'] }),
    (e) => e instanceof GrantError && e.status === 400, 'an API key holds none');
  await assert.rejects(give({ installationId: undefined }), (e) => e.status === 409, 'S1: needs the consumer installation');
  await assert.rejects(give({ interface: undefined }), /names its provider/);
  await assert.rejects(give({ interface: { ...BINDING, provider: 'com.aura.terminal' } }), /names its provider/, 'binding must match the permission');
  await assert.rejects(give({ interface: { ...BINDING, kind: 'http/rest' } }), /http\/mcp/);
  await assert.rejects(give({ interface: { ...BINDING, providerInstallationId: '' } }), /provider installation/);
  await assert.rejects(give({ tools: [] }), /at least one tool/);
  await assert.rejects(give({ tools: ['*'] }), /exact name/, 'no wildcard');
  await assert.rejects(give({ tools: ['a', 'a'] }), /once/);
  await assert.rejects(give({ expiresAt: clock - 1 }), /future/);
  await assert.rejects(grants.grant(APP, 'notifications.popup', { by: BY, installationId: 'inst-gpt-1', tools: ['a'] }), /only an interface.use/);
  await assert.rejects(grants.grant(APP, 'notifications.popup', { by: BY, installationId: 'inst-gpt-1', expiresAt: clock + 10 }), /does not expire/,
    'unrelated grants keep "until revoked"');

  const { record, changed } = await give({ tools: ['list_windows', 'focus_window'] });
  assert.equal(changed, true);
  assert.deepEqual(record.tools, ['focus_window', 'list_windows'], 'sorted');
  assert.deepEqual(record.interface, BINDING);
  assert.equal(record.installationId, 'inst-gpt-1');
  assert.equal(record.approval, 'ap_test1');
  assert.equal(record.expiresAt, clock + 3_600_000);
  assert.deepEqual(await grants.get(APP, PERM, SCOPE), record);
  assert.equal(await grants.get(APP, PERM, userScope('member-2')), null, 'another user sees none (D86)');
  await grants.revoke(APP, PERM, SCOPE);
});

// ── expiry ───────────────────────────────────────────────────────────────────

test('expiry is enforced on every read, kept for the owner\'s view, and survives a restart', async () => {
  const start = clock;
  await give({ expiresAt: start + 1000 });
  assert.ok(await grants.get(APP, PERM, SCOPE));
  clock = start + 1000;
  assert.equal(await grants.get(APP, PERM, SCOPE), null, 'at expiresAt it no longer counts');
  assert.equal((await grants.listFor(APP)).length, 0);
  assert.equal((await grants.listAll()).filter((g) => g.permission === PERM).length, 0);
  assert.ok(await grants.get(APP, PERM, SCOPE, { includeExpired: true }));
  assert.equal((await grants.listAll({ includeExpired: true })).filter((g) => g.permission === PERM).length, 1);
  // A "restart": a new store on the same Valkey, no timers anywhere.
  const again = new GrantStore(() => redis, now);
  assert.equal(await again.get(APP, PERM, SCOPE), null, 'still expired after a restart');
  assert.equal(isGrantExpired({ expiresAt: null }, clock), false);
  assert.equal(isGrantExpired({}, clock), false);
  // Never: no automatic expiry, still revocable.
  await give({ expiresAt: null });
  clock = start + 10 * 365 * 86_400_000;
  assert.equal((await again.get(APP, PERM, SCOPE))?.expiresAt, null);
  assert.ok(await again.revoke(APP, PERM, SCOPE));
  assert.equal(await again.get(APP, PERM, SCOPE), null);
  clock = start;
});

test('expireDue announces each expiry once; revocations still see expired records', async () => {
  const start = clock;
  await give({ expiresAt: start + 500 });
  events.length = 0;
  assert.deepEqual(await grants.expireDue(), []);
  clock = start + 500;
  const due = await grants.expireDue();
  assert.equal(due.length, 1);
  assert.equal(due[0].expiredNotified, true);
  assert.deepEqual(events.filter((e) => e.permission === PERM).map((e) => e.change), ['expired']);
  assert.deepEqual(await grants.expireDue(), [], 'once');
  // An uninstall (revokeAppScope) removes the expired record too.
  const dropped = await grants.revokeAppScope(APP.id, 'user');
  assert.ok(dropped.some((g) => g.permission === PERM));
  assert.equal(await grants.get(APP, PERM, SCOPE, { includeExpired: true }), null);
  clock = start;
});

test('a re-grant replaces tools, expiry and approval and always counts as a change (renewal, expansion)', async () => {
  await give();
  events.length = 0;
  const { record, changed } = await give({ tools: ['list_windows', 'focus_window', 'zoom'], expiresAt: clock + 7_200_000, approval: 'ap_test2' });
  assert.equal(changed, true);
  assert.deepEqual(record.tools, ['focus_window', 'list_windows', 'zoom']);
  assert.equal(record.approval, 'ap_test2');
  assert.equal(record.firstUsedAt, undefined, 'a new approval is a new grant (first use again)');
  assert.deepEqual(events.map((e) => e.change), ['granted']);
  await grants.revoke(APP, PERM, SCOPE);
});

test('touch: first use exactly once, last use at most once a minute, never on an expired or missing grant', async () => {
  const start = clock;
  assert.equal(await grants.touch(APP, PERM, SCOPE), null);
  await give({ expiresAt: start + 10 * TOUCH_INTERVAL_MS });
  const a = await grants.touch(APP, PERM, SCOPE);
  assert.equal(a.first, true);
  assert.equal(a.record.firstUsedAt, start);
  clock = start + 1000;
  const b = await grants.touch(APP, PERM, SCOPE);
  assert.equal(b.first, false);
  assert.equal(b.record.lastUsedAt, start, 'throttled');
  clock = start + TOUCH_INTERVAL_MS + 1;
  assert.equal((await grants.touch(APP, PERM, SCOPE)).record.lastUsedAt, clock);
  assert.equal((await grants.get(APP, PERM, SCOPE)).firstUsedAt, start);
  clock = start + 10 * TOUCH_INTERVAL_MS;
  assert.equal(await grants.touch(APP, PERM, SCOPE), null, 'expired');
  await grants.revoke(APP, PERM, SCOPE);
  clock = start;
});

test('touch and expireDue never undo a revoke that lands between their read and their write (atomic CAS)', async () => {
  // A store whose write step first lets the owner revoke: the revoke must win, the key must stay gone.
  let race = null;
  const racing = new Proxy(redis, { get(target, prop) {
    if (prop === 'eval') return async (...a) => { if (race) { const r = race; race = null; await r(); } return target.eval(...a); };
    const v = target[prop];
    return typeof v === 'function' ? v.bind(target) : v;
  } });
  const store = new GrantStore(() => racing, now);
  await give({ expiresAt: clock + 3_600_000 });
  race = () => grants.revoke(APP, PERM, SCOPE);
  assert.equal(await store.touch(APP, PERM, SCOPE), null, 'the revoked record is not touched back');
  assert.equal(await grants.get(APP, PERM, SCOPE, { includeExpired: true }), null, 'still revoked');
  assert.equal(await redis.exists(`grant:app:${APP.id}`), 0, 'the emptied hash is not recreated outside the index');
  // expireDue: a revoke between its scan and its write wins too.
  await give({ expiresAt: clock + 1000 });
  clock += 2000;
  race = () => grants.revoke(APP, PERM, SCOPE);
  assert.deepEqual(await store.expireDue(), [], 'nothing announced for a record revoked meanwhile');
  assert.equal(await grants.get(APP, PERM, SCOPE, { includeExpired: true }), null);
  assert.equal(await redis.exists(`grant:app:${APP.id}`), 0);
});

test('revokeMatching drops every grant of a provider (provider deleted)', async () => {
  await give();
  const other = { kind: 'app', id: 'com.example.other' };
  await grants.grant(other, PERM, { by: BY, scope: SCOPE, installationId: 'inst-o', interface: BINDING, tools: ['zoom'] });
  await grants.grant(APP, 'notifications.popup', { by: BY, installationId: 'inst-gpt-1' });
  const gone = await grants.revokeMatching((g) => parseInterfaceUsePermission(g.permission)?.provider === 'com.aura.aurashelld');
  assert.equal(gone.length, 2);
  assert.equal(await grants.get(APP, PERM, SCOPE), null);
  assert.ok(await grants.get(APP, 'notifications.popup'), 'other permissions untouched');
  await grants.revoke(APP, 'notifications.popup');
});

test('the Authorizer gives an interface.use grant no meaning of its own (no manifest declaration path)', async () => {
  await give();
  const authz = new Authorizer({
    grants, declared: () => ['system.notifications'],
    appBinding: async () => ({ scope: 'user', installationId: 'inst-gpt-1' }),
  });
  const d = await authz.authorize({ kind: 'instance', appId: APP.id, instanceId: `${APP.id}-1`, verification: 'verified', userId: 'default' }, PERM);
  assert.equal(d.allow, false, 'only the D112 resolver (interfaceGrantState) decides it');
  await grants.revoke(APP, PERM, SCOPE);
});

// ── the shared verdict ───────────────────────────────────────────────────────

test('interfaceGrantState: each binding, the switch, the manifest and never-delegable tools', async () => {
  const { record } = await give({ tools: ['focus_window', 'list_windows', 'stop_process'] });
  const facts = (over = {}) => ({
    now: clock, enabled: true, consumer: { scope: 'user', installationId: 'inst-gpt-1' }, declared: true,
    provider: { installationId: 'inst-shelld-1', delegable: true, never: [] }, ...over,
  });
  assert.deepEqual(interfaceGrantState(record, facts()), { state: 'active', tools: ['focus_window', 'list_windows', 'stop_process'] });
  assert.equal(interfaceGrantState(null, facts()).state, 'none');
  assert.equal(interfaceGrantState(record, facts({ enabled: false })).state, 'suspended', 'P5: off suspends, keeps the record');
  assert.equal(interfaceGrantState(record, facts({ now: record.expiresAt })).state, 'expired');
  assert.equal(interfaceGrantState(record, facts({ consumer: { scope: 'user', installationId: 'inst-gpt-2' } })).state, 'consumer-changed');
  assert.equal(interfaceGrantState(record, facts({ consumer: { scope: 'global', installationId: 'inst-gpt-1' } })).state, 'consumer-changed');
  assert.equal(interfaceGrantState(record, facts({ provider: { installationId: 'inst-shelld-2', delegable: true, never: [] } })).state, 'provider-changed');
  assert.equal(interfaceGrantState(record, facts({ provider: { installationId: null, delegable: true, never: [] } })).state, 'provider-changed');
  assert.equal(interfaceGrantState(record, facts({ provider: { installationId: 'inst-shelld-1', delegable: false, never: [] } })).state, 'not-delegable');
  assert.equal(interfaceGrantState(record, facts({ declared: false })).state, 'undeclared');
  assert.deepEqual(interfaceGrantState(record, facts({ provider: { installationId: 'inst-shelld-1', delegable: true, never: ['stop_process'] } })).tools,
    ['focus_window', 'list_windows'], 'a provider update to never applies at once');
  assert.equal(interfaceGrantState(record, facts({ provider: { installationId: 'inst-shelld-1', delegable: true, never: ['focus_window', 'list_windows', 'stop_process'] } })).state, 'no-tools');
  // Re-enabling restores only what is still valid.
  assert.equal(interfaceGrantState(record, facts({ enabled: true, now: record.expiresAt + 1 })).state, 'expired');
  await grants.revoke(APP, PERM, SCOPE);
});

test('consumesInterface needs the exact name, http/mcp and the pinned provider', () => {
  const ok = [{ name: 'shell', kind: 'http/mcp', appId: 'com.aura.aurashelld', required: false }];
  assert.equal(consumesInterface(ok, 'com.aura.aurashelld', 'shell'), true);
  assert.equal(consumesInterface([{ name: 'shell', kind: 'http/mcp' }], 'com.aura.aurashelld', 'shell'), false, 'unpinned is not enough');
  assert.equal(consumesInterface([{ name: 'shell', kind: 'http/rest', appId: 'com.aura.aurashelld' }], 'com.aura.aurashelld', 'shell'), false);
  assert.equal(consumesInterface(undefined, 'com.aura.aurashelld', 'shell'), false);
});

test('interfaceGrantAsk normalizes the approval payload and refuses anything else', () => {
  const base = { consumer: 'io.lakner.chatgpt', consumerInstallationId: 'inst-gpt-1', provider: 'com.aura.aurashelld',
    providerInstallationId: 'inst-shelld-1', interface: 'shell', tools: ['zoom', 'list_windows'], userId: 'default' };
  assert.deepEqual(interfaceGrantAsk(base)?.tools, ['list_windows', 'zoom']);
  assert.equal(askPermission(base), PERM);
  for (const over of [{ tools: [] }, { tools: ['*'] }, { tools: ['a', 'a'] }, { consumer: 'com.aura.aurashelld' }, { interface: 'Shell' },
    { userId: '' }, { providerInstallationId: undefined }]) {
    assert.equal(interfaceGrantAsk({ ...base, ...over }), null, JSON.stringify(over));
  }
  assert.equal(interfaceGrantAsk(null), null);
});

// ── approvals ────────────────────────────────────────────────────────────────

test('interface.grant is an approval action, deferrable (D102)', () => {
  assert.ok(APPROVAL_ACTIONS.includes('interface.grant'));
  assert.equal(APPROVAL_CLASS['interface.grant'], 'deferrable');
  assert.equal(approvalClassOf('interface.grant', {}), 'deferrable');
});

test('every expiry option resolves on the server, Never and Custom included', () => {
  const t = 1_900_000_000_000;
  assert.deepEqual([...EXPIRY_OPTIONS], ['15m', '1h', '24h', '7d', '30d', '90d', 'never', 'custom']);
  const expect = { '15m': 900_000, '1h': 3_600_000, '24h': 86_400_000, '7d': 604_800_000, '30d': 2_592_000_000, '90d': 7_776_000_000 };
  for (const [o, ms] of Object.entries(expect)) {
    assert.equal(EXPIRY_DURATION_MS[o], ms, o);
    assert.equal(resolveExpiry({ option: o }, t), t + ms, o);
  }
  assert.equal(resolveExpiry({ option: 'never' }, t), null);
  assert.equal(resolveExpiry({ option: 'custom', at: t + MIN_CUSTOM_EXPIRY_MS }, t), t + MIN_CUSTOM_EXPIRY_MS);
  assert.equal(resolveExpiry({ option: 'custom', at: t + 86_400_000.7 }, t), t + 86_400_000);
  assert.throws(() => resolveExpiry({ option: 'custom', at: t + 1000 }, t), (e) => e instanceof ApprovalChoiceError && e.code === 'expiry-in-past');
  assert.throws(() => resolveExpiry({ option: 'custom' }, t), (e) => e.code === 'invalid-expiry');
  assert.throws(() => resolveExpiry({ option: '2h' }, t), (e) => e.code === 'invalid-expiry');
  assert.throws(() => resolveExpiry(undefined, t), (e) => e.code === 'invalid-expiry');
});

test('the owner keeps a non-empty subset of what was requested, never more', () => {
  const req = ['focus_window', 'list_windows', 'zoom'];
  assert.deepEqual(chosenSubset(req, ['zoom', 'list_windows', 'zoom']), ['list_windows', 'zoom']);
  assert.throws(() => chosenSubset(req, []), (e) => e.code === 'items-required', 'Approve with nothing ticked');
  assert.throws(() => chosenSubset(req, ['stop_process']), (e) => e.code === 'item-not-requested', 'an unrequested tool');
  assert.throws(() => chosenSubset(req, 'zoom'), (e) => e.code === 'invalid-items');
  const t = 1_900_000_000_000;
  const offered = { items: req.map((id) => ({ id, label: id })), expiry: { options: EXPIRY_OPTIONS, default: '24h' } };
  assert.deepEqual(validateChoice(offered, req, { items: ['zoom'], expiry: { option: '1h' } }, t), { items: ['zoom'], expiresAt: t + 3_600_000 });
  assert.deepEqual(validateChoice({}, [], { items: ['x'] }, t), {}, 'an approval without choices takes none');
  const short = { ...offered, expiry: { options: ['15m', '1h'], default: '15m' } };
  assert.throws(() => validateChoice(short, req, { items: ['zoom'], expiry: { option: 'never' } }, t), (e) => e.code === 'invalid-expiry', 'an expiry the dialog did not offer');
  assert.deepEqual(validateChoice(short, req, { items: ['zoom'], expiry: { option: '1h' } }, t), { items: ['zoom'], expiresAt: t + 3_600_000 });
});

// ── manifest and switch ──────────────────────────────────────────────────────

test('manifest: delegation opts an http/mcp interface in, with never-delegable tools', () => {
  const base = { id: 'com.example.provider', name: 'P', version: '1.0.0' };
  const m = AppManifestSchema.parse({ ...base, provides: [{ name: 'shell', kind: 'http/mcp', address: '/api/mcp/shell', delegation: { never: ['stop_process'] } }] });
  assert.deepEqual(m.provides[0].delegation, { never: ['stop_process'] });
  assert.deepEqual(AppManifestSchema.parse({ ...base, provides: [{ name: 's', kind: 'http/mcp', address: '/m', delegation: {} }] }).provides[0].delegation, { never: [] });
  assert.equal(AppManifestSchema.parse({ ...base, provides: [{ name: 's', kind: 'http/mcp', address: '/m' }] }).provides[0].delegation, undefined,
    'absent: never grantable');
  assert.equal(AppManifestSchema.safeParse({ ...base, provides: [{ name: 's', kind: 'ws/raw', address: '/ws', delegation: {} }] }).success, false);
  assert.equal(AppManifestSchema.safeParse({ ...base, provides: [{ name: 's', kind: 'http/mcp', address: '/m', delegation: { never: ['*x y'] } }] }).success, false);
  assert.equal(AppManifestSchema.safeParse({ ...base, provides: [{ name: 's', kind: 'http/mcp', address: '/m', delegation: { all: true } }] }).success, false,
    'no field can widen it');
});

test('the interface-grants switch: a policy option, default on, changed with the password', () => {
  const o = securityOption(INTERFACE_GRANTS_OPTION);
  assert.equal(INTERFACE_GRANTS_OPTION, 'interface-grants');
  assert.equal(o.type, 'boolean');
  assert.equal(o.default, true);
  assert.equal(o.source, 'policy');
  assert.equal(o.change, 'fresh');
  assert.equal(SECURITY_OPTIONS.filter((x) => x.id === INTERFACE_GRANTS_OPTION).length, 1);
  assert.equal(securityPolicyValue({}, INTERFACE_GRANTS_OPTION, {}), true);
  assert.equal(securityPolicyValue({ [INTERFACE_GRANTS_OPTION]: false }, INTERFACE_GRANTS_OPTION, {}), false);
});

// ── the relay note ───────────────────────────────────────────────────────────

test('relay note: bound to the instance, caller, installations, operation and call id; longer window; verified without m/p', () => {
  const KEY = relayKey('lifecycle-token-of-shelld-start');
  const g = { p: PERM, a: 'io.lakner.chatgpt', ci: 'io.lakner.chatgpt-1', ins: 'inst-gpt-1', pins: 'inst-shelld-1', op: 'tools/call:list_windows', n: 'n0123456789' };
  const t = Date.now();
  const token = signRelayClaim(KEY, { i: 'com.aura.aurashelld-1', m: 'POST', p: '/api/mcp/shell', c: 'instance:io.lakner.chatgpt-1', g }, t);
  const plain = verifyRelayClaim(token, { key: KEY, instanceId: 'com.aura.aurashelld-1', method: 'POST', path: '/api/mcp/shell', now: t });
  assert.deepEqual(plain.g, g, 'the provider sees the note');
  assert.equal(plain.exp - plain.iat, RELAY_GRANT_TTL_S);
  const note = verifyRelayNote(token, { key: KEY, instanceId: 'com.aura.aurashelld-1', now: t + 60_000 });
  assert.deepEqual(note.g, g);
  assert.equal(note.p, '/api/mcp/shell');
  assert.equal(verifyRelayNote(token, { key: KEY, instanceId: 'com.aura.terminal-1', now: t }), null, 'another provider instance');
  assert.equal(verifyRelayNote(token, { key: relayKey('another-start'), instanceId: 'com.aura.aurashelld-1', now: t }), null, 'another start');
  assert.equal(verifyRelayNote(token, { key: KEY, instanceId: 'com.aura.aurashelld-1', now: t + (RELAY_GRANT_TTL_S + 2) * 1000 }), null, 'expired');
  const noG = signRelayClaim(KEY, { i: 'com.aura.aurashelld-1', m: 'POST', p: '/api/mcp/shell', c: 'user' }, t);
  assert.equal(verifyRelayNote(noG, { key: KEY, instanceId: 'com.aura.aurashelld-1', now: t }), null, 'no note without g');
  const ordinary = verifyRelayClaim(noG, { key: KEY, instanceId: 'com.aura.aurashelld-1', method: 'POST', path: '/api/mcp/shell', now: t });
  assert.equal(ordinary.exp - ordinary.iat, RELAY_CLAIM_TTL_S, 'ordinary claims keep their TTL');
  const [h, , mac] = token.split('.');
  const forged = `${h}.${Buffer.from(JSON.stringify({ ...plain, g: { ...g, a: 'com.example.evil' } })).toString('base64url')}.${mac}`;
  assert.equal(verifyRelayNote(forged, { key: KEY, instanceId: 'com.aura.aurashelld-1', now: t }), null, 'a changed note fails its MAC');
  const bad = signRelayClaim(KEY, { i: 'com.aura.aurashelld-1', m: 'POST', p: '/api/mcp/shell', g: { ...g, op: 'tools/call:a b' } }, t);
  assert.equal(verifyRelayNote(bad, { key: KEY, instanceId: 'com.aura.aurashelld-1', now: t }), null, 'malformed note fields');
});
