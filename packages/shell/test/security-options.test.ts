// D64: the security options registry (core security/options.ts) and its
// route `/api/admin/security-options` (lib/securityOptions.ts), with the
// real `ownerAction`: Settings and the CLI need the owner's `fresh` approval
// (the password), the host operator acts directly, `env` options are set on
// the host. And the sealed store: a tampered record means the fail-closed values (D117.5).
//
//   node tools/run-tests.mjs --only=shell
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as core from '@aura/core';
import type { ApprovalClaim, ApprovalDecider, ApprovalRecord, ApprovalRequest, ApprovalResult, AuditInput } from '@aura/core';
import { ownerAction, type OwnerActionDeps } from '../src/lib/approvals/admin.ts';
import type { CallerPrincipal } from '../src/lib/access/identify.ts';
import { getSecurityOptions, putSecurityOption, reconfirmSecurityPolicy, resetSecurityOptions, type SecurityOptionsDeps } from '../src/lib/securityOptions.ts';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';
import { deploymentProbes } from '../src/lib/deploymentProbes.ts';
import { resolveAccessMode } from '../server/access-mode.mjs';
import { hostPolicy, desktopHosts } from '../server/host-policy.mjs';

class MemoryApprovals {
  records = new Map<string, ApprovalRecord>();
  now = 1_800_000_000_000;
  async create(request: ApprovalRequest): Promise<ApprovalResult> {
    const record = core.newApprovalRecord(request, core.newApprovalId(), this.now);
    this.records.set(record.id, record);
    return { ok: true, record };
  }
  async get(id: string) { return this.records.get(id) ?? null; }
  async listPending() { return [...this.records.values()].filter((r) => r.state === 'pending'); }
  private apply(id: string, event: core.ApprovalEvent): ApprovalResult {
    const r = this.records.get(id);
    if (!r) return { ok: false, reason: 'not-found' };
    const t = core.transitionApproval(r, event, this.now);
    if (t.ok) this.records.set(id, t.record);
    return t;
  }
  async approve(id: string, by: ApprovalDecider) { return this.apply(id, { type: 'approve', by }); }
  async deny(id: string, by: ApprovalDecider) { return this.apply(id, { type: 'deny', by }); }
  async consume(id: string, claim: ApprovalClaim) { return this.apply(id, { type: 'consume', claim }); }
  async isBlocked() { return false; }
  async block() { /* not used */ }
  async unblock() { return false; }
  async listBlocked() { return []; }
}

/** A Valkey with just what the store uses: get, set NX, compare-and-set. */
function memoryRedis() {
  const data = new Map<string, string>();
  return {
    data,
    redis: {
      get: async (k: string) => data.get(k) ?? null,
      set: async (k: string, v: string, nx?: string) => {
        if (nx === 'NX' && data.has(k)) return null;
        data.set(k, v);
        return 'OK';
      },
      eval: async (_script: string, _n: number, k: string, expected: string, next: string) => {
        if (data.get(k) !== expected) return 0;
        data.set(k, next);
        return 1;
      },
    },
  };
}

const SETTINGS: CallerPrincipal = {
  kind: 'user', userId: 'default', role: 'owner', sessionId: 'sess-desk-0001', verification: 'verified',
  through: { appId: 'com.aura.settings', instanceId: 'com.aura.settings-1' },
} as CallerPrincipal;
const TERMINAL: CallerPrincipal = { kind: 'instance', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-1', userId: 'default', verification: 'verified' };
const OPERATOR: CallerPrincipal = { kind: 'operator', verification: 'verified' };
const FRESH_OWNER: ApprovalDecider = { kind: 'user', userId: 'default', sessionId: 'sess-desk-0001', fresh: true };
const CLICK_OWNER: ApprovalDecider = { kind: 'user', userId: 'default', sessionId: 'sess-desk-0001', fresh: false };

let approvals: MemoryApprovals;
let kv: ReturnType<typeof memoryRedis>;
let store: core.SecurityPolicyStore;
let tampered: number;
let caller: CallerPrincipal;
let audits: Array<{ action: string; opts: unknown }>;
let env: Record<string, string | undefined>;
const keyFile = join(mkdtempSync(join(tmpdir(), 'sec-opt-')), 'identity.key');

function ownerDeps(): OwnerActionDeps {
  return {
    approvals: {
      store: approvals as never,
      appName: (id) => (id === 'com.aura.terminal' ? 'Terminal' : id === 'com.aura.settings' ? 'Settings' : null),
      audit: async (_e: AuditInput) => { /* approvals' own audit */ },
      tickets: { peek: async () => null, claim: async () => null },
    },
    authenticate: async () => caller,
    shellOwner: async () => ({ identity: {} }),
  };
}

function deps(): SecurityOptionsDeps {
  return {
    ownerAction: (ctx, req) => ownerAction(ctx, req, ownerDeps()),
    store,
    audit: async (_actor, action, opts) => { audits.push({ action, opts }); },
    env,
  };
}

beforeEach(() => {
  approvals = new MemoryApprovals();
  kv = memoryRedis();
  tampered = 0;
  // Its own marker and quarantine per test: a reconfirm completes initialization (D117.5), which must not leak.
  const own = mkdtempSync(join(tmpdir(), 'sec-opt-init-'));
  store = new core.SecurityPolicyStore({ identityKeyFile: keyFile, redis: () => kv.redis as never, onTampered: () => { tampered += 1; },
    initializedFile: join(own, 'security-policy.initialized'), extInitializedFile: join(own, 'security-policy-ext.initialized'), quarantineDir: join(own, 'quarantine') });
  caller = SETTINGS;
  audits = [];
  env = {};
});

const req = (method: string, body?: unknown, headers: Record<string, string> = {}) => ({
  request: new Request('http://shell.test/api/admin/security-options', {
    method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }),
  cookies: {} as never,
});
const read = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, any> });
const option = (list: any[], id: string) => list.find((o) => o.id === id);

// ── the registry ────────────────────────────────────────────────────────────

test('registry: every option has a title, a description, a source and the fresh change level', () => {
  const ids = new Set<string>();
  for (const o of core.SECURITY_OPTIONS) {
    assert.ok(!ids.has(o.id), `unique id ${o.id}`);
    ids.add(o.id);
    assert.ok(o.title.length > 3 && o.description.length > 20, `${o.id} explains itself`);
    assert.ok(['policy', 'env', 'record', 'file', 'reserved', 'fixed', 'deployment'].includes(o.source), o.id);
    // D117/D120: an invariant is `fixed` (never writable), and only an invariant is.
    assert.equal(o.source === 'fixed', o.class === 'invariant', `${o.id}: fixed <=> invariant`);
    // Every security option needs the password; the shell mode's switch is one click (D57).
    assert.equal(o.change, o.id === 'shell-mode' ? 'session' : 'fresh', `${o.id}: the change level`);
    // The one file option without a host variable: the 5-main deploy window, which an env value would
    // keep open past its 6 hours (stream T); it is read from its root-owned switch file only.
    if (o.source === 'env' || (o.source === 'file' && o.id !== 'terminal-root-transition')) assert.match(o.env ?? '', /^AURA_[A-Z_]+$/);
    if (o.id === 'terminal-root-transition') assert.equal(o.env, undefined, 'no host variable opens the deploy window');
    if (o.source === 'file') assert.match(o.file ?? '', /^aura\/[a-z-]+$/);
    if (o.type === 'enum') assert.ok(o.values?.includes(o.default as string), `${o.id}: default is a value`);
  }
  assert.equal(core.securityOption(core.FRESH_AUTH_REQUIRE_HTTPS)?.default, false, 'D63: off by default');
  assert.deepEqual([...core.POLICY_OPTION_IDS],
    [core.INTERFACE_GRANTS_OPTION, core.FRESH_AUTH_REQUIRE_HTTPS, core.ACCESS_ENFORCE_OPTION, core.LIFECYCLE_STRICT_OPTION, core.APP_ROOT_EXECUTION_OPTION, core.APP_PRIVATE_HOME_OPTION, core.AURA_ROOT_OPTION, core.SESSION_DETACH_TTL, core.SESSION_DETACH_MAX, core.SESSION_DETACH_RING, core.UPDATE_CHANNEL, core.SECURITY_UPDATE_POLICY,
      core.INFRA_PUBLIC_FALLBACK, core.INFRA_PROXY, core.INFRA_INHERIT, core.INFRA_PUBLIC_ROOTS],
    'J.6: aura-root became a policy option; 5-main item 3: app-root-execution; D108 P9: app-private-home; Phase 6 Stage 1b: the release update options; D94 IC-6: the infra-* switches; 2026-11-30: access-enforce; D112: interface-grants; D117.11: lifecycle-strict; D116 WP-S: the session-detach-* options');
  // Stage 1b (D71, owner answer c): signed by default; main only by the owner's own fresh decision.
  assert.equal(core.securityOption(core.UPDATE_CHANNEL)?.default, 'signed');
  assert.deepEqual(core.securityOption(core.UPDATE_CHANNEL)?.values, ['signed', 'main']);
  assert.equal(core.securityOption(core.RELEASE_AUTO_UPDATE)?.source, 'reserved');
  assert.equal(core.securityOption(core.RELEASE_TRUSTED_KEYS)?.source, 'record');
  assert.equal(core.securityOption(core.INTERFACE_GRANTS_OPTION)?.default, true, 'D112 P5: on by default (the mechanism, not a permission)');
  assert.equal(core.securityOption(core.INTERFACE_GRANTS_OPTION)?.change, 'fresh');
  const ae = core.securityOption(core.ACCESS_ENFORCE_OPTION)!;
  assert.deepEqual([ae.source, ae.default, ae.change, ae.envStricterOnly, [...ae.values!]], ['policy', 'enforce', 'fresh', true, ['off', 'report', 'enforce']],
    'access-enforce: the owner\'s sealed policy, enforce by default, the password to change, the host only tightens');
  // Docs audit (R4): the text says what the code does (access-mode.mjs `resolveAccessMode`, the sealed record):
  // the owner's report/off choice persists across restarts and updates; everything else runs enforce.
  const aeText = ae.description.replace(/\s+/g, ' ');
  assert.match(aeText, /sealed report or off choice weakens it, and that choice persists across restarts and updates/);
  assert.doesNotMatch(aeText, /an update, a restart or a recreated container is enforce/, 'a restart or an update keeps the owner\'s choice');
  assert.equal(core.securityOption('access-profile')?.source, 'reserved');
  assert.equal(core.securityOption('password-policy')?.record, core.PASSWORD_POLICY_KEY);
});

test('registry: access-enforce resolves exactly as its read point (access-mode.mjs): record, env only stricter, fail-closed', () => {
  for (const stored of [undefined, 'off', 'report', 'enforce']) {
    for (const raw of [undefined, '', 'off', 'report', 'enforce', ' ENFORCE ', 'bogus']) {
      const policy = stored === undefined ? {} : { 'access-enforce': stored };
      const got = option(core.resolveSecurityOptions(policy, { AURA_ACCESS_ENFORCE: raw }), 'access-enforce').value;
      assert.equal(got, resolveAccessMode(stored, raw).mode, `record ${stored}, env ${raw}`);
    }
  }
  for (const raw of [undefined, '', 'off', 'report', 'bogus']) {
    assert.equal(option(core.resolveSecurityOptions({}, { AURA_ACCESS_ENFORCE: raw }), 'access-enforce').value, 'enforce', `no record, env ${raw}: enforce`);
  }
  const weaker = option(core.resolveSecurityOptions({ 'access-enforce': 'report' }, { AURA_ACCESS_ENFORCE: 'off' }), 'access-enforce');
  assert.deepEqual([weaker.value, weaker.effectiveSource, weaker.envIgnored], ['report', 'policy', true], 'a weaker host value is ignored');
  const tighter = option(core.resolveSecurityOptions({ 'access-enforce': 'off' }, { AURA_ACCESS_ENFORCE: 'enforce' }), 'access-enforce');
  assert.deepEqual([tighter.value, tighter.effectiveSource], ['enforce', 'env AURA_ACCESS_ENFORCE'], 'a stricter host value wins');
  for (const raw of [undefined, 'enforce', 'report', 'bogus']) {
    assert.equal(core.securityEnvValue('host-policy', { AURA_HOST_POLICY: raw }), hostPolicy({ AURA_HOST_POLICY: raw }), `host-policy ${raw}`);
  }
  const hosts = 'Box.Example.com, other.example.org';
  assert.deepEqual(core.securityEnvValue('desktop-hosts', { AURA_DESKTOP_HOSTS: hosts }), [...desktopHosts({ AURA_DESKTOP_HOSTS: hosts })]);
  // D117.11: lifecycle-strict is a policy option; the host value only tightens a recorded warn.
  for (const raw of [undefined, 'warn', 'strict', 'STRICT', 'bogus']) {
    assert.equal(core.securityPolicyValue({ 'lifecycle-strict': 'warn' }, 'lifecycle-strict', { AURA_LIFECYCLE_STRICT: raw }), raw?.toLowerCase() === 'strict' ? 'strict' : 'warn');
    assert.equal(core.securityPolicyValue({}, 'lifecycle-strict', { AURA_LIFECYCLE_STRICT: raw }), 'strict');
  }
});

test('registry: env wins, then the policy record, then the default; sources say which', () => {
  const list = core.resolveSecurityOptions({ [core.FRESH_AUTH_REQUIRE_HTTPS]: true }, { AURA_ACCESS_ENFORCE: 'enforce', AURA_HOST_POLICY: 'bogus' });
  assert.deepEqual([option(list, 'fresh-auth-require-https').value, option(list, 'fresh-auth-require-https').effectiveSource], [true, 'policy']);
  assert.deepEqual([option(list, 'access-enforce').value, option(list, 'access-enforce').effectiveSource], ['enforce', 'default'], 'a host enforce adds nothing to the default (it only tightens)');
  assert.deepEqual([option(list, 'host-policy').value, option(list, 'host-policy').invalidEnv], ['enforce', true]);
  assert.equal(option(list, 'lifecycle-strict').effectiveSource, 'default');
  assert.equal(option(list, 'password-policy').effectiveSource, 'record user:policy:password');
  assert.equal(option(list, 'access-profile').effectiveSource, 'reserved');
  assert.deepEqual(list.filter((o) => o.writable).map((o) => o.id), ['interface-grants', 'fresh-auth-require-https', 'access-enforce', 'lifecycle-strict', 'app-root-execution', 'app-private-home', 'aura-root', 'session-detach-ttl', 'session-detach-max', 'session-detach-ring', 'update-channel',
    'security-update-policy', 'infra-public-fallback', 'infra-proxy', 'infra-inherit', 'infra-public-roots']);
  assert.deepEqual([option(list, 'aura-root').value, option(list, 'aura-root').effectiveSource], ['enabled', 'default']);
  assert.equal(option(core.resolveSecurityOptions({}, {}), 'fresh-auth-require-https').value, false);
});

test('registry: a file option reads its switch file; the host variable wins (system-mode: only stricter, D117.10); garbage is the default', () => {
  const files: Record<string, string> = { 'aura/system-mode': 'normal\n', 'aura/shell-mode': 'bogus' };
  const read = (f: string) => files[f] ?? null;
  const list = core.resolveSecurityOptions({}, {}, read);
  assert.deepEqual([option(list, 'system-mode').value, option(list, 'system-mode').effectiveSource], ['normal', 'file /data/aura/system-mode']);
  assert.deepEqual([option(list, 'shell-mode').value, option(list, 'shell-mode').effectiveSource], ['dev', 'default']);
  const env = core.resolveSecurityOptions({}, { AURA_SYSTEM_MODE: 'developer', AURA_SHELL_MODE: 'prod' }, read);
  // D117.10: AURA_SYSTEM_MODE may only tighten: developer over a normal file is ignored (shown as configured), normal over developer applies.
  assert.deepEqual([option(env, 'system-mode').value, option(env, 'system-mode').effectiveSource, option(env, 'system-mode').envIgnored, option(env, 'system-mode').configured],
    ['normal', 'file /data/aura/system-mode', true, 'developer']);
  const dev = (f: string) => (f === 'aura/system-mode' ? 'developer\n' : null);
  assert.deepEqual([option(core.resolveSecurityOptions({}, { AURA_SYSTEM_MODE: 'normal' }, dev), 'system-mode').value,
    option(core.resolveSecurityOptions({}, { AURA_SYSTEM_MODE: 'normal' }, dev), 'system-mode').effectiveSource], ['normal', 'env AURA_SYSTEM_MODE']);
  assert.equal(option(core.resolveSecurityOptions({}, { AURA_SYSTEM_MODE: 'developer' }, () => null), 'system-mode').value, 'normal', 'no file: the default, never the host');
  assert.deepEqual([option(env, 'shell-mode').value, option(env, 'shell-mode').effectiveSource], ['prod', 'env AURA_SHELL_MODE']);
  assert.deepEqual([option(core.resolveSecurityOptions({}, {}, () => null), 'system-mode').value], ['normal']);
  assert.equal(option(list, 'system-mode').writable, false);
});

// ── the sealed store ────────────────────────────────────────────────────────

test('store: sealed in the private user: namespace; a tampered record means the fail-closed values (D117.5), reported once', async () => {
  assert.deepEqual(await store.get(), {});
  assert.deepEqual(await store.set(core.FRESH_AUTH_REQUIRE_HTTPS, true), { ok: true, changed: true, previous: false, value: true });
  assert.match(core.SECURITY_POLICY_KEY, /^user:/);
  assert.deepEqual(await store.get(), { [core.FRESH_AUTH_REQUIRE_HTTPS]: true });
  assert.deepEqual(await store.set(core.FRESH_AUTH_REQUIRE_HTTPS, 'on'), { ok: true, changed: false, previous: true, value: true });

  // A Valkey writer flips the value but cannot re-seal it.
  const raw = JSON.parse(kv.data.get(core.SECURITY_POLICY_KEY)!);
  raw.values[core.FRESH_AUTH_REQUIRE_HTTPS] = false;
  kv.data.set(core.SECURITY_POLICY_KEY, JSON.stringify(raw));
  assert.deepEqual(await store.get(), core.failClosedPolicy(), 'the fail-closed values, never the defaults');
  assert.equal((await store.get())[core.FRESH_AUTH_REQUIRE_HTTPS], true, 'RQ2: the recovery switch stays strict');
  assert.equal(tampered, 1, 'reported once');
  kv.data.set(core.SECURITY_POLICY_KEY, JSON.stringify({ v: 1, values: { 'access-enforce': 'off' }, mac: raw.mac }));
  assert.equal((await store.get())['access-enforce'], 'enforce', 'a forged access-enforce off is enforce');
  assert.equal(tampered, 2);

  await assert.rejects(store.set('relay-strict', 'warn'), /not stored by AuraOS/);
  await assert.rejects(store.set('nope', true), /unknown security option/);
  await assert.rejects(store.set(core.FRESH_AUTH_REQUIRE_HTTPS, 'maybe'), /invalid value/);
  // D117.5: a write never silently replaces the tampered record; the recovery is reconfirm.
  await assert.rejects(store.set(core.FRESH_AUTH_REQUIRE_HTTPS, true), (e: { code?: string }) => e.code === 'policy-failed-closed');
  assert.equal((await store.reconfirm()).previous, 'tampered');
  assert.equal((await store.set(core.FRESH_AUTH_REQUIRE_HTTPS, false)).ok, true, 'then the owner sets a permissive value on purpose');
  assert.equal((await store.get())[core.FRESH_AUTH_REQUIRE_HTTPS], false);
});

test('store: a concurrent change is never overwritten', async () => {
  await store.set(core.FRESH_AUTH_REQUIRE_HTTPS, true);
  const get = kv.redis.get;
  kv.redis.get = async (k: string) => { const v = await get(k); kv.data.set(k, `${v} `); return v; };
  assert.deepEqual(await store.set(core.FRESH_AUTH_REQUIRE_HTTPS, false), { ok: false, reason: 'conflict' });
});

// ── the route ───────────────────────────────────────────────────────────────

test('route: GET lists every option with its effective value, for Settings directly', async () => {
  env = { AURA_ACCESS_ENFORCE: 'enforce', AURA_LIFECYCLE_STRICT: 'strict' };
  const r = await read(await getSecurityOptions(req('GET'), deps()));
  assert.equal(r.status, 200);
  assert.equal(r.body.options.length, core.SECURITY_OPTIONS.length);
  assert.equal(option(r.body.options, 'access-enforce').value, 'enforce');
  assert.equal(option(r.body.options, 'lifecycle-strict').value, 'strict');
  assert.equal(option(r.body.options, 'fresh-auth-require-https').value, false);
  assert.equal(approvals.records.size, 0, 'a read asks nobody');
  // D117.9: the weakened view and the open-by-decision defaults, by id.
  assert.ok(!r.body.weakened.includes('lifecycle-strict'), 'strict from the host is not weakened');
  assert.ok(!r.body.weakened.includes('fresh-auth-require-https') && r.body.openByDecision.includes('fresh-auth-require-https'));
  env = { AURA_LIFECYCLE_STRICT: 'warn' };
  assert.ok(!(await read(await getSecurityOptions(req('GET'), deps()))).body.weakened.includes('lifecycle-strict'), 'D117.11: a host warn never weakens it');
  await store.set('lifecycle-strict', 'warn');
  const w = await read(await getSecurityOptions(req('GET'), deps()));
  assert.ok(w.body.weakened.includes('lifecycle-strict'));
  assert.equal(option(w.body.options, 'lifecycle-strict').weakened, true);
});

test('route: a change from Settings needs the owner\'s fresh approval (the password), in either direction', async () => {
  for (const value of [true, false]) {
    const first = await read(await putSecurityOption(req('PUT', { id: core.FRESH_AUTH_REQUIRE_HTTPS, value }), deps()));
    assert.equal(first.status, 202);
    assert.equal(first.body.level, 'fresh');
    assert.match(first.body.display.title, /Require HTTPS for password confirmations: (off → on|on → off)/);
    const id = first.body.approvalId as string;
    // A one-click approval does not satisfy a fresh request.
    assert.equal((await approvals.approve(id, CLICK_OWNER)).ok, false);
    assert.equal((await approvals.approve(id, FRESH_OWNER)).ok, true);
    const done = await read(await putSecurityOption(req('PUT', { id: core.FRESH_AUTH_REQUIRE_HTTPS, value }, { 'x-aura-approval': id }), deps()));
    assert.equal(done.status, 200);
    assert.equal(done.body.option.value, value);
    assert.equal(done.body.option.effectiveSource, 'policy');
    assert.deepEqual(audits.at(-1), { action: 'security.option-changed', opts: { target: 'security:fresh-auth-require-https', detail: { from: !value, to: value } } });
  }
  // The approval binds the value: approving "on" never sets "off".
  const ask = await read(await putSecurityOption(req('PUT', { id: core.FRESH_AUTH_REQUIRE_HTTPS, value: true }), deps()));
  await approvals.approve(ask.body.approvalId, FRESH_OWNER);
  const other = await read(await putSecurityOption(req('PUT', { id: core.FRESH_AUTH_REQUIRE_HTTPS, value: 'off' }, { 'x-aura-approval': ask.body.approvalId }), deps()));
  assert.notEqual(other.status, 200);
});

test('route: the System Terminal asks too; the host operator acts directly', async () => {
  caller = TERMINAL;
  assert.equal((await putSecurityOption(req('PUT', { id: core.FRESH_AUTH_REQUIRE_HTTPS, value: true }), deps())).status, 202);
  caller = OPERATOR;
  const op = await read(await putSecurityOption(req('PUT', { id: core.FRESH_AUTH_REQUIRE_HTTPS, value: true }), deps()));
  assert.deepEqual([op.status, op.body.option.value], [200, true]);
});

test('route: env, record and reserved options are not written here; bad input is refused before asking', async () => {
  caller = OPERATOR;
  const env409 = await read(await putSecurityOption(req('PUT', { id: 'relay-strict', value: 'strict' }), deps()));
  assert.deepEqual([env409.status, env409.body.error], [409, 'set-on-host']);
  assert.match(env409.body.message, /AURA_RELAY_STRICT in compose\/\.env, then restart/);
  assert.equal((await putSecurityOption(req('PUT', { id: 'password-policy', value: true }), deps())).status, 409);
  assert.equal((await putSecurityOption(req('PUT', { id: 'access-profile', value: 'zero-trust' }), deps())).status, 409);
  assert.equal((await putSecurityOption(req('PUT', { id: 'nope', value: true }), deps())).status, 404);
  assert.equal((await putSecurityOption(req('PUT', { id: core.FRESH_AUTH_REQUIRE_HTTPS, value: 'maybe' }), deps())).status, 400);
  caller = SETTINGS;
  await putSecurityOption(req('PUT', { id: core.FRESH_AUTH_REQUIRE_HTTPS, value: 'maybe' }), deps());
  assert.equal(approvals.records.size, 0, 'no approval for an invalid change');
});

test('route: an owner route in the access manifest, the System Terminal its only app', () => {
  const methods = ROUTE_ACCESS_MANIFEST.routes['/api/admin/security-options']?.methods;
  for (const m of ['GET', 'PUT'] as const) {
    assert.deepEqual(methods?.[m]?.allow, ['own-instance', 'owner']);
    assert.equal(methods?.[m]?.systemApp, 'com.aura.terminal');
  }
});

test('docs: the Security options page lists every option with its default and source', async () => {
  const { readFileSync } = await import('node:fs');
  const page = readFileSync(new URL('../../../apps/com.aura.docs/fumadocs-site/content/docs/security-options.mdx', import.meta.url), 'utf8');
  const rows = new Map(page.split('\n').filter((l) => l.startsWith('| `')).map((l) => {
    const cells = l.split('|').map((c) => c.trim());
    return [cells[1]!.replace(/`/g, ''), { def: cells[2]!, source: cells[3]! }];
  }));
  assert.deepEqual([...rows.keys()], core.SECURITY_OPTIONS.map((o) => o.id), 'the same options, in the same order');
  const shown = (v: unknown) => (v === false ? 'off' : v === true ? 'on' : Array.isArray(v) ? (v.length ? v.join(', ') : '(none)') : String(v));
  for (const o of core.SECURITY_OPTIONS) {
    const row = rows.get(o.id)!;
    assert.ok(row.source.startsWith(o.source), `${o.id}: source ${o.source}`);
    if (o.env) assert.ok(row.source.includes(o.env), `${o.id}: names ${o.env}`);
    if (o.source !== 'record') assert.equal(row.def, shown(o.default), `${o.id}: default`);
  }
  // Docs audit (R4): the page states access-enforce persistence as the registry does.
  const aeRow = page.split('\n').find((l) => l.startsWith('| `access-enforce`'))!;
  assert.match(aeRow, /sealed `report` or `off` choice weakens it, and that choice persists across restarts and updates/);
  assert.doesNotMatch(aeRow, /an update, a restart, a recreated container or Developer Mode is `enforce`/);
});

// ── access-enforce (access-enforcement incident, owner 2026-11-30) ──────────

test('route: access-enforce off/report is the owner\'s deliberate choice: the password, a plain warning, an audit row, applied at once', async () => {
  let applied = 0;
  const d = { ...deps(), applied: async () => { applied += 1; } };
  for (const value of ['report', 'off']) {
    const ask = await read(await putSecurityOption(req('PUT', { id: 'access-enforce', value }), d));
    assert.equal(ask.status, 202);
    assert.equal(ask.body.level, 'fresh', 'the password');
    assert.match(ask.body.display.details[0], /AUTHORIZATION is off[\s\S]*anonymous callers are still refused/);
    assert.equal((await approvals.approve(ask.body.approvalId, CLICK_OWNER)).ok, false, 'one click is not enough');
    assert.equal((await approvals.approve(ask.body.approvalId, FRESH_OWNER)).ok, true);
    const done = await read(await putSecurityOption(req('PUT', { id: 'access-enforce', value }, { 'x-aura-approval': ask.body.approvalId }), d));
    assert.deepEqual([done.status, done.body.option.value, done.body.option.effectiveSource], [200, value, 'policy']);
    assert.equal(audits.at(-1)?.action, 'security.option-changed');
    assert.equal(audits.at(-1)?.opts.target, 'security:access-enforce');
  }
  assert.equal(applied, 2, 'each change reaches the next request (policyMode refresh)');
  // `aura admin security set access-enforce off` sends a boolean false.
  caller = OPERATOR;
  const off = await read(await putSecurityOption(req('PUT', { id: 'access-enforce', value: false }), d));
  assert.equal(off.status, 200);
  assert.equal(off.body.option.value, 'off');
});

test('route: a host AURA_ACCESS_ENFORCE does not block the owner\'s record, and only ever tightens it', async () => {
  caller = OPERATOR;
  env = { AURA_ACCESS_ENFORCE: 'enforce' };
  const r = await read(await putSecurityOption(req('PUT', { id: 'access-enforce', value: 'report' }), deps()));
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.option.value, r.body.option.effectiveSource], ['enforce', 'env AURA_ACCESS_ENFORCE']);
  env = { AURA_ACCESS_ENFORCE: 'off' };
  const g = await read(await getSecurityOptions(req('GET'), deps()));
  assert.deepEqual([option(g.body.options, 'access-enforce').value, option(g.body.options, 'access-enforce').envIgnored], ['report', true]);
});

test('policyMode: the record\'s value reaches the read point; no store, a throwing store or no record is enforce', async () => {
  const { readAccessPolicy } = await import('../src/lib/access/policyMode.ts');
  assert.equal(await readAccessPolicy(() => null), 'enforce');
  assert.equal(await readAccessPolicy(() => ({ get: async () => { throw new Error('kv down'); } })), 'enforce');
  assert.equal(await readAccessPolicy(() => ({ get: async () => ({}) })), 'enforce');
  assert.equal(await readAccessPolicy(() => ({ get: async () => ({ 'access-enforce': 'off' }) })), 'off');
  const prev = process.env['AURA_ACCESS_ENFORCE'];
  process.env['AURA_ACCESS_ENFORCE'] = 'report';
  try {
    assert.equal(await readAccessPolicy(() => ({ get: async () => ({ 'access-enforce': 'off' }) })), 'off', 'the record alone: the read point applies the host value');
  } finally { if (prev === undefined) delete process.env['AURA_ACCESS_ENFORCE']; else process.env['AURA_ACCESS_ENFORCE'] = prev; }
});

test('the switch management routes keep their rule in every access mode (guard)', () => {
  const routes = ROUTE_ACCESS_MANIFEST.routes;
  const guarded = (route: string, method: string) => (routes[route]?.methods as Record<string, { guard?: string }> | undefined)?.[method]?.guard;
  for (const [route, method] of [
    ['/api/admin/security-options', 'GET'], ['/api/admin/security-options', 'PUT'], ['/api/admin/security-options', 'DELETE'],
    ['/api/admin/security-options/[id]', 'DELETE'],
    ['/api/approvals', 'GET'], ['/api/approvals', 'POST'], ['/api/approvals/[id]', 'GET'], ['/api/approvals/[id]/[decision]', 'POST'],
    ['/api/approvals/blocked/[appId]', 'DELETE'], ['/api/auth/password', 'POST'], ['/api/auth/password-policy', 'PUT'],
    ['/api/auth/account', 'GET'], ['/api/auth/sessions/revoke-others', 'POST'],
  ] as const) assert.equal(guarded(route, method), 'rule', `${method} ${route}`);
});

// ── D117.5: a failed-closed security configuration (owner Q3, RQ1, RQ2) ─────

/** A store of its own (its own initialization marker), initialized like after owner setup. */
async function initializedStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sec-opt-fc-'));
  const s = new core.SecurityPolicyStore({ identityKeyFile: join(dir, 'secrets', 'identity.key'), redis: () => kv.redis as never });
  await s.initialize('setup');
  return s;
}

test('D117.5 route: a deleted record after setup is failed closed: GET says so with the recovery, PUT is refused', async () => {
  caller = OPERATOR;
  const s = await initializedStore();
  kv.data.delete(core.SECURITY_POLICY_KEY);
  const d = { ...deps(), store: s };
  const r = await read(await getSecurityOptions(req('GET'), d));
  assert.equal(r.body.policy.state, 'missing');
  assert.match(r.body.policy.recovery, /fail-closed value[\s\S]*aura admin security reconfirm/);
  const root = option(r.body.options, 'aura-root');
  assert.deepEqual([root.value, root.failedClosed], ['disabled', 'missing'], 'RQ2: the recovery switch is not permissive');
  assert.equal(option(r.body.options, 'fresh-auth-require-https').value, true);
  const put = await read(await putSecurityOption(req('PUT', { id: 'aura-root', value: 'enabled' }), d));
  assert.deepEqual([put.status, put.body.error], [409, 'policy-failed-closed']);
  assert.equal(kv.data.has(core.SECURITY_POLICY_KEY), false, 'never silently rewritten');
});

test('D117.5 route: reconfirm needs a reason and the owner\'s password (fresh); the host operator acts directly; audited; refused when valid', async () => {
  const s = await initializedStore();
  kv.data.set(core.SECURITY_POLICY_KEY, 'tampered');
  const d = { ...deps(), store: s };
  caller = OPERATOR;
  const noReason = await read(await reconfirmSecurityPolicy(req('POST', {}), d));
  assert.deepEqual([noReason.status, noReason.body.error], [400, 'invalid-request'], 'the reason is audited, so it is required');
  assert.equal(kv.data.get(core.SECURITY_POLICY_KEY), 'tampered');
  caller = SETTINGS;
  const ask = await read(await reconfirmSecurityPolicy(req('POST', { reason: 'valkey restored' }), d));
  assert.deepEqual([ask.status, ask.body.level], [202, 'fresh']);
  caller = OPERATOR;
  const done = await read(await reconfirmSecurityPolicy(req('POST', { reason: 'valkey restored' }), d));
  assert.deepEqual([done.status, done.body.previous], [200, 'tampered']);
  assert.equal(option(done.body.options, 'aura-root').value, 'disabled');
  assert.equal(option(done.body.options, 'aura-root').failedClosed, undefined, 'a valid record again');
  assert.deepEqual(audits.at(-1), { action: 'security.policy-reconfirmed', opts: { target: 'security:policy', outcome: 'ok', detail: {
    context: 'host-operator', reason: 'valkey restored', previous: 'tampered', quarantined: true, result: 'fail-closed-values-written' } } });
  const valid = kv.data.get(core.SECURITY_POLICY_KEY);
  const again = await read(await reconfirmSecurityPolicy(req('POST', { reason: 'again' }), d));
  assert.deepEqual([again.status, again.body.error], [409, 'policy-usable']);
  assert.equal(kv.data.get(core.SECURITY_POLICY_KEY), valid, 'a valid policy is never touched');
});

test('reconfirm-quarantine-hint route: the damaged record\'s values come back labelled untrusted; nothing of them is applied', async () => {
  const s = await initializedStore();
  await s.set('update-channel', 'main');
  const sealed = JSON.parse(kv.data.get(core.SECURITY_POLICY_KEY)!);
  kv.data.set(core.SECURITY_POLICY_KEY, JSON.stringify({ ...sealed, mac: 'forged' }));
  caller = OPERATOR;
  const done = await read(await reconfirmSecurityPolicy(req('POST', { reason: 'mac broke' }), { ...deps(), store: s }));
  assert.equal(done.status, 200);
  assert.deepEqual(done.body.untrustedHints.values, [{ id: 'update-channel', value: 'main' }]);
  assert.match(done.body.untrustedHints.note, /NOT verified and NOT applied/);
  assert.equal(option(done.body.options, 'update-channel').value, 'signed', 'the hint is never restored');
  kv.data.set(core.SECURITY_POLICY_KEY, 'tampered');
  const plain = await read(await reconfirmSecurityPolicy(req('POST', { reason: 'garbage' }), { ...deps(), store: s }));
  assert.equal(plain.body.untrustedHints, undefined, 'unparsable bytes give no hint');
});

test('D117.5 route: a concurrent recovery that lost the race is audited as failed and changes nothing', async () => {
  const s = await initializedStore();
  kv.data.set(core.SECURITY_POLICY_KEY, 'tampered');
  const raced = { ...s, state: () => s.state(), get: () => s.get(), set: (i: string, v: unknown) => s.set(i, v),
    reconfirm: async () => { throw new core.SecurityOptionError('policy-failed-closed', 'changed meanwhile'); } };
  caller = OPERATOR;
  const r = await read(await reconfirmSecurityPolicy(req('POST', { reason: 'race' }), { ...deps(), store: raced as never }));
  assert.deepEqual([r.status, r.body.error], [409, 'conflict']);
  assert.deepEqual(audits.at(-1), { action: 'security.policy-reconfirmed', opts: { target: 'security:policy', outcome: 'failed', detail: {
    context: 'host-operator', reason: 'race', previous: 'tampered', result: 'changed-meanwhile' } } });
  assert.equal(kv.data.get(core.SECURITY_POLICY_KEY), 'tampered');
});

test('D117.5: the reconfirm route is an owner route in the access manifest', () => {
  assert.ok(ROUTE_ACCESS_MANIFEST.routes['/api/admin/security-options/reconfirm']?.methods['POST']);
});

test('D117.5 route: tampered Runtime Settings (security policy valid) show with their recovery; reconfirm recovers them, audited', async () => {
  const s = await initializedStore();
  let state: core.RuntimePolicyState = 'tampered';
  const runtimes = {
    read: async () => ({ record: {} as never, stored: 'x', trusted: false, state }),
    reconfirm: async () => { const previous = state; state = 'ok'; return { previous, quarantined: '/q/1.json' }; },
  };
  const d = { ...deps(), store: s, runtimes };
  caller = OPERATOR;
  const r = await read(await getSecurityOptions(req('GET'), d));
  assert.equal(r.body.policy.state, 'ok');
  assert.equal(r.body.runtimes.state, 'tampered');
  assert.match(r.body.runtimes.recovery, /only the container runtime[\s\S]*aura admin security reconfirm/);
  const done = await read(await reconfirmSecurityPolicy(req('POST', { reason: 'runtimes damaged' }), d));
  assert.deepEqual([done.status, done.body.runtimes], [200, { previous: 'tampered' }]);
  assert.deepEqual(audits.at(-1), { action: 'runtime.policy-reconfirmed', opts: { target: 'runtime:policy', outcome: 'ok', detail: {
    context: 'host-operator', reason: 'runtimes damaged', previous: 'tampered', quarantined: true, result: 'container-only-written' } } });
  const again = await read(await reconfirmSecurityPolicy(req('POST', { reason: 'again' }), d));
  assert.deepEqual([again.status, again.body.error], [409, 'policy-usable']);
});

test('D117.9 deployment probes: the Normal layout\'s compose.env first, else the checkout .env; nothing recorded shows unknown', async () => {
  const data = mkdtempSync(join(tmpdir(), 'probe-data-'));
  const ws = mkdtempSync(join(tmpdir(), 'probe-ws-'));
  const none = await deploymentProbes({ dataDir: data, workspace: ws, env: {} });
  assert.deepEqual([none['deploy.port-binding'], none['deploy.shell-hardening'], none['deploy.compose-files']], ['unknown', 'proot-relaxed', undefined]);
  writeFileSync(join(ws, '.env'), 'AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=true\n');
  writeFileSync(join(ws, 'docker-compose.override.yml'), 'services: {}\n');
  const dev = await deploymentProbes({ dataDir: data, workspace: ws, env: {} });
  assert.deepEqual([dev['deploy.port-binding'], dev['deploy.shell-hardening'], dev['deploy.compose-files']], ['all-interfaces', 'proot-relaxed', ['docker-compose.override.yml']]);
  mkdirSync(join(data, 'aura', 'release'), { recursive: true });
  writeFileSync(join(data, 'aura', 'release', 'compose.env'), 'AURA_BIND=127.0.0.1\nAURA_PROOT_HOST=false\n');
  // Left behind by a switch to Normal that was undone (no pointer): the Developer layout still runs, its .env counts.
  assert.deepEqual(await deploymentProbes({ dataDir: data, workspace: ws, env: {} }), dev);
  // The checkout started again after a switch to Normal: the pointer stays too, and the checkout's .env still counts.
  writeFileSync(join(data, 'aura', 'release', 'pointer.json'), '{"v":1,"current":"x"}');
  assert.deepEqual(await deploymentProbes({ dataDir: data, workspace: ws, env: {} }), dev);
  // The Normal layout: the workspace is a link to a complete release (os/release-entry.sh).
  mkdirSync(join(data, 'releases', 'x'), { recursive: true });
  writeFileSync(join(data, 'releases', 'x', '.complete'), 'x\n');
  symlinkSync(join(data, 'releases', 'x'), join(data, 'workspace'));
  const normal = await deploymentProbes({ dataDir: data, workspace: join(data, 'workspace'), env: {} });
  assert.deepEqual([normal['deploy.port-binding'], normal['deploy.shell-hardening'], normal['deploy.compose-files']], ['loopback', 'hardened', []]);
  const shown = core.resolveSecurityOptions({}, {}, () => null, { probes: dev });
  assert.equal(shown.find((o) => o.id === 'deploy.port-binding')!.weakened, true);
  const put = await read(await putSecurityOption(req('PUT', { id: 'deploy.port-binding', value: 'loopback' }), deps()));
  assert.deepEqual([put.status, put.body.error], [409, 'set-on-host'], 'a deployment decision is never set here');
});

// ── D117.9: reset (review F-M6) ─────────────────────────────────────────────

test('D117.9 route: reset <id> needs the owner\'s fresh approval, removes the id from the record (default again), audited', async () => {
  caller = OPERATOR;
  await putSecurityOption(req('PUT', { id: core.FRESH_AUTH_REQUIRE_HTTPS, value: true }), deps());
  await putSecurityOption(req('PUT', { id: 'aura-root', value: 'disabled' }), deps());
  caller = SETTINGS;
  const ask = await read(await resetSecurityOptions(req('DELETE'), { id: core.FRESH_AUTH_REQUIRE_HTTPS }, deps()));
  assert.deepEqual([ask.status, ask.body.level], [202, 'fresh']);
  assert.match(ask.body.display.title, /Reset Require HTTPS for password confirmations to its default \(off\)/);
  assert.equal((await approvals.approve(ask.body.approvalId, CLICK_OWNER)).ok, false, 'one click is not enough');
  await approvals.approve(ask.body.approvalId, FRESH_OWNER);
  const done = await read(await resetSecurityOptions(req('DELETE', undefined, { 'x-aura-approval': ask.body.approvalId }), { id: core.FRESH_AUTH_REQUIRE_HTTPS }, deps()));
  assert.deepEqual([done.status, done.body.changed], [200, true]);
  assert.deepEqual(done.body.changes, [{ id: core.FRESH_AUTH_REQUIRE_HTTPS, previous: true, value: false }]);
  assert.deepEqual([done.body.options[0].value, done.body.options[0].effectiveSource], [false, 'default']);
  assert.deepEqual(audits.at(-1), { action: 'security.option-changed', opts: { target: 'security:fresh-auth-require-https', detail: { from: true, to: false, via: 'reset' } } });
  const policy = await store.get();
  assert.equal(core.FRESH_AUTH_REQUIRE_HTTPS in policy, false, 'removed from the sealed record');
  assert.equal(policy['aura-root'], 'disabled', 'the other options stay');
  // The approval binds the target: approving one id never resets everything.
  const one = await read(await resetSecurityOptions(req('DELETE'), { id: 'aura-root' }, deps()));
  await approvals.approve(one.body.approvalId, FRESH_OWNER);
  const all = await resetSecurityOptions(req('DELETE', undefined, { 'x-aura-approval': one.body.approvalId }), { all: 'default' }, deps());
  assert.notEqual(all.status, 200);
});

test('D117.9 route: reset --all writes the defaults, --secure every Zero Trust baseline (open-by-decision ones too); idempotent', async () => {
  caller = OPERATOR;
  await putSecurityOption(req('PUT', { id: 'access-enforce', value: 'report' }), deps());
  const sec = await read(await resetSecurityOptions(req('DELETE'), { all: 'secure' }, deps()));
  assert.equal(sec.status, 200);
  const v = (id: string) => option(sec.body.options, id).value;
  assert.equal(v('access-enforce'), 'enforce');
  assert.equal(v(core.FRESH_AUTH_REQUIRE_HTTPS), true, 'the secure baseline, not the open-by-decision default');
  assert.equal(v('interface-grants'), false);
  assert.ok(sec.body.options.every((o: any) => o.source !== 'policy' || !o.weakened), 'no policy option weakened after --secure');
  assert.ok(audits.some((a: any) => a.opts.detail?.via === 'reset-secure'));
  const again = await read(await resetSecurityOptions(req('DELETE'), { all: 'secure' }, deps()));
  assert.deepEqual([again.status, again.body.changed], [200, false]);
  const def = await read(await resetSecurityOptions(req('DELETE'), { all: 'default' }, deps()));
  assert.equal(def.status, 200);
  assert.deepEqual(await store.get(), {}, 'every id removed: the defaults run');
  assert.equal(option(def.body.options, 'access-enforce').value, 'enforce');
  assert.equal(option(def.body.options, core.FRESH_AUTH_REQUIRE_HTTPS).value, false);
});

test('D117.9 route: reset refuses non-policy, unknown and bad input before asking, and a failed-closed configuration', async () => {
  caller = SETTINGS;
  assert.equal((await resetSecurityOptions(req('DELETE'), { id: 'nope' }, deps())).status, 404);
  assert.equal((await resetSecurityOptions(req('DELETE'), { id: 'password-policy' }, deps())).status, 409);
  assert.equal((await resetSecurityOptions(req('DELETE'), { id: 'host-policy' }, deps())).status, 409);
  assert.equal((await resetSecurityOptions(req('DELETE'), { all: 'weak' as never }, deps())).status, 400);
  assert.equal(approvals.records.size, 0, 'no approval for an invalid reset');
  caller = OPERATOR;
  const s = await initializedStore();
  kv.data.set(core.SECURITY_POLICY_KEY, 'tampered');
  const r = await read(await resetSecurityOptions(req('DELETE'), { all: 'default' }, { ...deps(), store: s }));
  assert.deepEqual([r.status, r.body.error], [409, 'policy-failed-closed']);
  assert.equal(kv.data.get(core.SECURITY_POLICY_KEY), 'tampered', 'a reset never replaces a damaged record');
});

test('D117.9: the reset routes are owner routes in the access manifest', () => {
  const routes = ROUTE_ACCESS_MANIFEST.routes;
  for (const [route, m] of [['/api/admin/security-options', 'DELETE'], ['/api/admin/security-options/[id]', 'DELETE']] as const) {
    const rule = (routes[route]?.methods as Record<string, any>)?.[m];
    assert.deepEqual(rule?.allow, ['own-instance', 'owner'], `${m} ${route}`);
  }
});

test('D117.10 docs: the Developer Mode page lists exactly the registry\'s relaxations; the system-mode entry may only be tightened by the host', async () => {
  const { readFileSync } = await import('node:fs');
  const page = readFileSync(new URL('../../../apps/com.aura.docs/fumadocs-site/content/docs/developer-mode.mdx', import.meta.url), 'utf8');
  const section = page.split('## What Developer Mode relaxes')[1]!.split('\n## ')[0]!;
  const listed = [...section.matchAll(/^- `([a-z-]+)`:/gm)].map((m) => m[1]);
  assert.deepEqual(listed, core.DEVELOPER_MODE_RELAXATIONS.map((r) => r.id));
  const sm = core.securityOption('system-mode')!;
  assert.deepEqual([sm.envStricterOnly, sm.default, sm.secure, [...sm.order!]], [true, 'normal', 'normal', ['developer', 'normal']]);
});
