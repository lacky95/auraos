// D64: the security options registry (src/security/options.ts) and its
// sealed store (SecurityPolicyStore): declared once, env wins, a tampered
// record means the defaults (D63's switch then reads off, as decided).
// D117: the Central Security Registry contract (classes, baselines, stable ids).
// @security-test access-enforce
// @security-test lifecycle-strict
// @security-test fresh-auth-require-https
// @security-test deploy.port-binding
// @security-test deploy.shell-hardening
// @security-test deploy.compose-files
// @security-test deploy.context-key-origin
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FRESH_AUTH_REQUIRE_HTTPS, SECURITY_OPTIONS, SECURITY_POLICY_KEY, SecurityPolicyStore, parseOptionValue,
  parseSecurityPolicy, resolveSecurityOptions, securityOption, securityPolicyValue, SECURITY_CONTROL_ID,
  securityEntryClass, securityOrder, failClosedValue, knownSecurityControlId, isWeakened,
  parseEnvFile, bindClass, deploymentProbeValues,
} from '../dist/index.js';
import { lifecycleStrictMode, resetLifecycleStrictModeForTests } from '../dist/app-manager/lifecycleGate.js';
import { failClosedPolicy } from '../dist/security/SecurityPolicyStore.js';
import { armedFaults } from '../dist/release/faults.js';

function memoryRedis() {
  const data = new Map();
  return {
    data,
    redis: {
      get: async (k) => data.get(k) ?? null,
      set: async (k, v, nx) => { if (nx === 'NX' && data.has(k)) return null; data.set(k, v); return 'OK'; },
      eval: async (_s, _n, k, expected, next) => { if (data.get(k) !== expected) return 0; data.set(k, next); return 1; },
    },
  };
}

test('every option is declared with its default, source and the fresh change level', () => {
  for (const o of SECURITY_OPTIONS) {
    assert.ok(o.id && o.title && o.description && o.source && o.since && o.phase, o.id);
    // The shell mode's switch is one approval click (D57); every other option needs the password.
    assert.equal(o.change, o.id === 'shell-mode' ? 'session' : 'fresh', o.id);
    assert.ok(Object.isFrozen(o));
  }
  assert.ok(Object.isFrozen(SECURITY_OPTIONS));
  const fresh = securityOption(FRESH_AUTH_REQUIRE_HTTPS);
  assert.deepEqual([fresh.source, fresh.default, fresh.type], ['policy', false, 'boolean']);
});

test('values: parsed strictly; a record with an unknown or env id is refused whole', () => {
  // access-enforce is a policy option since the 2026-11-30 hotfix, lifecycle-strict since R4 (D117.11); relay-strict stays an env option.
  const fresh = securityOption(FRESH_AUTH_REQUIRE_HTTPS);
  assert.equal(parseOptionValue(fresh, 'on'), true);
  assert.equal(parseOptionValue(fresh, 'OFF'), false);
  assert.equal(parseOptionValue(fresh, 'maybe'), undefined);
  assert.equal(parseOptionValue(fresh, 1), undefined);
  assert.deepEqual(parseSecurityPolicy({ [FRESH_AUTH_REQUIRE_HTTPS]: true }), { [FRESH_AUTH_REQUIRE_HTTPS]: true });
  assert.equal(parseSecurityPolicy({ 'relay-strict': 'warn' }), null);
  assert.deepEqual(parseSecurityPolicy({ 'lifecycle-strict': 'warn' }), { 'lifecycle-strict': 'warn' });
  assert.deepEqual(parseSecurityPolicy({ 'access-enforce': 'report' }), { 'access-enforce': 'report' });
  assert.equal(parseSecurityPolicy({ 'access-enforce': 'nope' }), null);
  const ae = securityOption('access-enforce');
  assert.equal(parseOptionValue(ae, false), 'off', '`aura admin security set access-enforce off` sends false');
  assert.equal(parseOptionValue(ae, true), undefined);
  assert.equal(parseSecurityPolicy({ nope: true }), null);
  assert.equal(parseSecurityPolicy([]), null);
});

test('effective values: env, then policy, then default', () => {
  assert.equal(securityPolicyValue({}, FRESH_AUTH_REQUIRE_HTTPS, {}), false);
  assert.equal(securityPolicyValue({ [FRESH_AUTH_REQUIRE_HTTPS]: true }, FRESH_AUTH_REQUIRE_HTTPS, {}), true);
  const list = resolveSecurityOptions({ 'lifecycle-strict': 'warn' }, { AURA_LIFECYCLE_STRICT: 'strict', AURA_TRUSTED_PROXIES: '10.0.0.1, 10.0.0.2' });
  const by = Object.fromEntries(list.map((o) => [o.id, o]));
  assert.equal(by['lifecycle-strict'].value, 'strict', 'D117.11: the host value tightens a recorded warn');
  assert.equal(by['lifecycle-strict'].effectiveSource, 'env AURA_LIFECYCLE_STRICT');
  assert.deepEqual(by['trusted-proxies'].value, ['10.0.0.1', '10.0.0.2']);
  assert.deepEqual([by['access-enforce'].value, by['access-enforce'].effectiveSource], ['enforce', 'default'], 'fail-closed default');
});

test('lifecycle strict mode is read through the registry (D117.11: a policy option, strict by default, the host only tightens)', () => {
  const saved = process.env.AURA_LIFECYCLE_STRICT;
  for (const [policy, raw, want] of [[{}, '', 'strict'], [{}, 'warn', 'strict'], [{ 'lifecycle-strict': 'warn' }, '', 'warn'],
    [{ 'lifecycle-strict': 'warn' }, ' Strict ', 'strict'], [{ 'lifecycle-strict': 'warn' }, 'bogus', 'warn'], [{ 'lifecycle-strict': 'strict' }, 'warn', 'strict']]) {
    assert.equal(securityPolicyValue(policy, 'lifecycle-strict', { AURA_LIFECYCLE_STRICT: raw }), want, `${JSON.stringify(policy)} ${raw}`);
  }
  try {
    for (const [raw, want] of [['strict', 'strict'], [' Strict ', 'strict'], ['warn', 'strict'], ['bogus', 'strict'], ['', 'strict']]) {
      process.env.AURA_LIFECYCLE_STRICT = raw;
      resetLifecycleStrictModeForTests();
      assert.equal(lifecycleStrictMode(), want, raw);
    }
  } finally {
    if (saved === undefined) delete process.env.AURA_LIFECYCLE_STRICT; else process.env.AURA_LIFECYCLE_STRICT = saved;
    resetLifecycleStrictModeForTests();
  }
});

test('store: sealed; tampering or a swapped key means the fail-closed values (D117.5), reported once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'secpol-'));
  const kv = memoryRedis();
  let tampered = 0;
  const store = new SecurityPolicyStore({ identityKeyFile: join(dir, 'identity.key'), redis: () => kv.redis, onTampered: () => { tampered += 1; } });
  await store.set(FRESH_AUTH_REQUIRE_HTTPS, true);
  assert.deepEqual(await store.get(), { [FRESH_AUTH_REQUIRE_HTTPS]: true });
  const other = new SecurityPolicyStore({ identityKeyFile: join(mkdtempSync(join(tmpdir(), 'secpol-')), 'identity.key'), redis: () => kv.redis });
  assert.deepEqual(await other.get(), failClosedPolicy(), 'another identity key cannot read it as valid: fail closed, never the defaults');
  kv.data.set(SECURITY_POLICY_KEY, 'not json');
  assert.deepEqual(await store.get(), failClosedPolicy());
  assert.deepEqual(await store.get(), failClosedPolicy());
  assert.equal(tampered, 1);
});

test('Phase 5 entries (D64): the runtimes record and the aura-root switch (J.6: a policy option)', () => {
  const runtimes = securityOption('runtimes');
  assert.deepEqual([runtimes.source, runtimes.record, runtimes.type, runtimes.change], ['record', 'user:policy:runtimes', 'record', 'fresh']);
  const root = securityOption('aura-root');
  assert.deepEqual([root.source, root.type, root.default, [...root.values]], ['policy', 'enum', 'enabled', ['enabled', 'disabled']]);
  assert.equal(securityOption('session-file-caps'), undefined, 'P5-2: no session capabilities, so no switch');
});

// ── D117: the Central Security Registry contract ────────────────────────────

/**
 * The golden id list: ids are stable control ids, keys in the sealed record
 * and the audit. Removing or renaming one fails here; a rename keeps the old
 * id in the new entry's `aliases`. Adding an id adds it here.
 */
const GOLDEN_IDS = [
  'interface-grants', // D112 (R1.1 merged into R3)
  'fresh-auth-require-https', 'password-policy', 'access-enforce', 'lifecycle-strict', 'relay-strict',
  'terminal-root-transition', 'host-policy', 'desktop-hosts', 'trusted-proxies', 'system-mode', 'shell-mode',
  'composition', 'runtimes', 'app-run-as', 'app-root-execution', 'app-private-home', 'proot-host', 'runtime-install', 'aura-root',
  'update-channel', 'security-update-policy', 'release-auto-update', 'release-trusted-keys', 'infra-public-fallback',
  'infra-proxy', 'infra-inherit', 'infra-public-roots', 'infra-credential-grants', 'inv.context-protected-keys',
  'deploy.port-binding', 'deploy.shell-hardening', 'deploy.compose-files', 'deploy.context-key-origin', 'system-connections-require-https',
  'inv.context-key-never-regenerated', 'inv.tool-grants-enforced', 'inv.security-state-not-app-readable', 'inv.runas-sealed', 'inv.ordinary-session-no-app-credential', 'inv.private-home-no-root-writes', 'test-fault-points', 'access-profile', 'nexus.sources', 'grants.app', 'grants.tools', 'mounts', 'terminal.type-review', 'grants.context', 'grants.home-private',
  'runtimes.overrides', 'apphost.manifest-hosts', 'apps.enabled',
  'app-private-home', 'test-fault-points', // phase8 line (R3 -> phase8 merge)
  'session-detach-ttl', 'session-detach-max', 'session-detach-ring', // D116 WP-S (R4 merge)
  'inv.delegation.owner-ui', 'inv.delegation.owner-agent', 'inv.delegation.owner-api-key', // D131 (R4)
  'inv.approval-integrity', 'inv.privileged-change-approved', 'inv.identity-by-token', 'inv.credentials-stay-in-shell', // D117.9 controls coverage (R4)
  'inv.proxy-path-plain', 'inv.refusal-no-leak', 'inv.payload-code-isolated', 'inv.secrets-not-exported',
  'inv.shell-private-state', 'inv.setup-fail-closed', 'inv.setup-requests-never-grant', 'inv.terminal-network-private',
  'inv.console-logs-owner-only', 'inv.terminal-per-identity', 'inv.terminal-session-hooks',
  'inv.interface-access-grant', 'inv.interface-relay-mandatory', 'inv.interface-delegation-chain', // D113 interface access grant (RC3 candidate)
  'inv.interface-grant-release', // owner 2026-12-02 SMG track 2 decision 2
  'inv.consumes-declaration-only', // owner 2026-12-02 consumes semantics
  'inv.native-interfaces-fail-closed', 'asi-provider', 'andi-bridge', 'native-host-bridge', 'remote-provider-enrollment', // D141
  'native-surface-relay', // K-4 (D141/D150): the Shell's AuraBrowser surface relay under a native host
  'host-account-identity', 'native-app-launch', 'decision-tickets', // D141 (reserved doors of the native prototype)
];

test('D117 golden ids: no id is removed or renamed without an alias', () => {
  for (const id of GOLDEN_IDS) assert.ok(knownSecurityControlId(id), `${id} is gone: keep it, or name it in the new entry's aliases`);
  const all = SECURITY_OPTIONS.flatMap((o) => [o.id, ...(o.aliases ?? [])]);
  assert.equal(new Set(all).size, all.length, 'an id or alias is used once');
  for (const o of SECURITY_OPTIONS) assert.ok(GOLDEN_IDS.includes(o.id) || (o.aliases ?? []).some((a) => GOLDEN_IDS.includes(a)), `new id ${o.id}: add it to GOLDEN_IDS`);
});

test('D117 contract: every entry is classified, ids follow the grammar, baselines are valid values', () => {
  const CLASSES = ['control', 'deployment', 'invariant', 'domain-policy', 'operational'];
  for (const o of SECURITY_OPTIONS) {
    assert.ok(o.class, `${o.id}: an explicit class`);
    assert.ok(CLASSES.includes(securityEntryClass(o)), o.id);
    assert.match(o.id, SECURITY_CONTROL_ID, `${o.id}: the id grammar`);
    for (const a of o.aliases ?? []) assert.match(a, SECURITY_CONTROL_ID, `${o.id}: alias ${a}`);
    // The scopes and the lock are reserved: the alpha accepts only the system scope and no lock.
    if (o.scopes) assert.deepEqual([...o.scopes], ['system'], `${o.id}: scopes are reserved`);
    assert.equal(o.lockedBy, undefined, `${o.id}: lockedBy is reserved`);
    if (o.type === 'enum') {
      const order = securityOrder(o);
      assert.deepEqual([...order].sort(), [...o.values].sort(), `${o.id}: order is a permutation of values`);
      if (o.secure !== undefined) assert.ok(o.values.includes(o.secure), `${o.id}: secure is a value`);
      if (o.failClosed !== undefined) assert.ok(o.values.includes(o.failClosed), `${o.id}: failClosed is a value`);
    }
    if (o.type === 'boolean') for (const k of ['secure', 'failClosed']) if (o[k] !== undefined) assert.equal(typeof o[k], 'boolean', `${o.id}.${k}`);
    if (o.openByDecision) {
      assert.match(o.openByDecision.decision, /^D\d+$/, `${o.id}: open by an owner decision`);
      assert.ok(o.openByDecision.reason.length > 20, `${o.id}: the reason`);
      assert.notDeepEqual(o.default, o.secure, `${o.id}: an open-by-decision default differs from secure`);
    }
    // Invariants are fixed (never writable); deployment entries are never written by AuraOS.
    assert.equal(o.class === 'invariant', o.source === 'fixed', `${o.id}: invariant <=> fixed`);
    if (o.class === 'deployment') assert.ok(['env', 'file', 'deployment'].includes(o.source), `${o.id}: deployment entries are read-only here`);
    if (o.class === 'domain-policy' && o.index) assert.equal(o.source, 'record', `${o.id}: indexed, never copied`);
    for (const d of o.dependsOn ?? []) assert.ok(knownSecurityControlId(d.id), `${o.id} depends on ${d.id}`);
  }
});

test('D117.9: failClosed is defined for every control and deployment entry that runs (Q3), explicitly', () => {
  for (const o of SECURITY_OPTIONS) {
    const cls = securityEntryClass(o);
    if ((cls !== 'control' && cls !== 'deployment') || o.source === 'reserved') continue;
    assert.ok(o.failClosed !== undefined || o.failClosedFrom !== undefined, `${o.id}: declare failClosed (or failClosedFrom)`);
    // OD3: infra-proxy has no secure value in the alpha; its fail-closed value is derived (failClosedFrom).
    if (!o.failClosedFrom) assert.ok(o.secure !== undefined, `${o.id}: declare secure (the baseline the weakened view compares with)`);
  }
});

// @security-test lifecycle-strict
test('D117.9 weakened view (RQ11): weaker than secure, except open-by-decision defaults and approval-gated values', () => {
  const by = (id) => securityOption(id);
  const defaults = resolveSecurityOptions({}, {}, () => null);
  const weak = defaults.filter((o) => o.weakened).map((o) => o.id);
  for (const o of defaults) {
    if (o.openByDecision) assert.equal(o.weakened, undefined, `${o.id}: open by decision ${o.openByDecision.decision}, listed, not weakened`);
    if (['invariant', 'domain-policy'].includes(securityEntryClass(o)) || o.source === 'reserved') assert.equal(o.weakened, undefined, o.id);
  }
  assert.ok(!weak.includes('lifecycle-strict'), 'D117.11: strict by default');
  assert.equal(isWeakened(by('lifecycle-strict'), 'warn'), true, 'a recorded warn (RQ8) is shown as weakened');
  assert.equal(isWeakened(by('lifecycle-strict'), 'strict'), false);
  assert.equal(isWeakened(by('app-root-execution'), 'approve'), false, 'approval-gated = secure (RQ11)');
  assert.equal(isWeakened(by('app-root-execution'), 'refuse'), false, 'stricter than secure');
  assert.equal(isWeakened(by('access-enforce'), 'report'), true);
  assert.equal(isWeakened(by('aura-root'), 'enabled'), false, 'the D55 open default');
  assert.equal(isWeakened(by('fresh-auth-require-https'), false), false, 'the D63 open default');
  const env = resolveSecurityOptions({ 'lifecycle-strict': 'warn' }, { AURA_LIFECYCLE_STRICT: 'bogus' }, () => null).find((o) => o.id === 'lifecycle-strict');
  assert.deepEqual([env.invalidEnv, env.configured, env.value, env.weakened], [true, 'bogus', 'warn', true], 'what the host holds but does not run');
  const tight = resolveSecurityOptions({ 'access-enforce': 'enforce' }, { AURA_ACCESS_ENFORCE: 'off' }, () => null).find((o) => o.id === 'access-enforce');
  assert.deepEqual([tight.value, tight.envIgnored, tight.configured, tight.weakened], ['enforce', true, 'off', undefined]);
});

test('D117 baselines: the secure value, the fail-closed value and the open defaults (classification §3, §5)', () => {
  const by = (id) => securityOption(id);
  // Q3/RQ2: fail closed is the strictest value, also for the recovery-relevant controls.
  for (const [id, want] of [['access-enforce', 'enforce'], ['lifecycle-strict', 'strict'], ['relay-strict', 'strict'],
    ['host-policy', 'enforce'], ['system-mode', 'normal'], ['aura-root', 'disabled'], ['fresh-auth-require-https', true],
    ['update-channel', 'signed'], ['infra-public-fallback', 'deny'], ['app-root-execution', 'refuse'], ['proot-host', false],
    ['interface-grants', false]]) {
    assert.deepEqual(failClosedValue(by(id)), want, `${id}: failClosed`);
  }
  // OD3: infra-proxy has no registry fail-closed value; D94 derives it (infra/validated.ts).
  assert.equal(failClosedValue(by('infra-proxy')), null);
  assert.match(by('infra-proxy').failClosedFrom.rule, /last known valid/);
  assert.equal(failClosedPolicy()['infra-proxy'], undefined, 'left to the domain');
  // RQ11: an approval-gated value is the secure one.
  assert.equal(by('app-root-execution').secure, 'approve');
  // Q1: the intentionally open defaults, each with its decision.
  const open = SECURITY_OPTIONS.filter((o) => o.openByDecision).map((o) => [o.id, o.openByDecision.decision]);
  assert.deepEqual(open, [['interface-grants', 'D112'], ['fresh-auth-require-https', 'D63'], ['aura-root', 'D55'], ['infra-public-fallback', 'D94'], ['terminal.type-review', 'D29']]);
  // access-enforce: the order drives "env only tightens" (Q4).
  assert.deepEqual([...securityOrder(by('access-enforce'))], ['off', 'report', 'enforce']);
  // D26 is superseded: the access profile says so.
  assert.match(by('access-profile').description, /D117 supersedes D26/);
  assert.equal(by('access-profile').secure, 'zero-trust');
});

// @security-test test-fault-points
test('test-fault-points: armed only under NODE_ENV=test or by a root-owned file nobody else may write; never by default', async () => {
  const { writeFileSync, chmodSync, mkdirSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'faults-'));
  assert.deepEqual([...armedFaults(dir, {})], [], 'nothing armed by default');
  assert.deepEqual([...armedFaults(dir, { AURA_TEST_FAULT: 'installer:after-stage' })], [], 'the env needs NODE_ENV=test');
  assert.deepEqual([...armedFaults(dir, { NODE_ENV: 'test', AURA_TEST_FAULT: 'installer:after-stage' })], ['installer:after-stage']);
  mkdirSync(join(dir, 'aura'), { recursive: true });
  writeFileSync(join(dir, 'aura', 'test-faults'), 'installer:after-carry\n');
  chmodSync(join(dir, 'aura', 'test-faults'), 0o666);
  // On a test installation (AURA_TEST_FAULTS=1) the file's owner and mode still decide.
  const testInstall = { AURA_TEST_FAULTS: '1' };
  assert.deepEqual([...armedFaults(dir, testInstall)], [], 'a group- or world-writable file never arms');
  if (process.getuid?.() !== 0) {
    chmodSync(join(dir, 'aura', 'test-faults'), 0o644);
    assert.deepEqual([...armedFaults(dir, testInstall)], [], 'a file not owned by root never arms');
  }
});

test('D117.9 deployment entries: probed from what the install recorded, shown (never set), weakened when open', () => {
  assert.deepEqual(parseEnvFile('# c\nAURA_BIND=0.0.0.0\nexport AURA_PROOT_HOST="false"\n\nCOMPOSE_FILE=docker-compose.yml:docker-compose.override.yml\n'),
    { AURA_BIND: '0.0.0.0', AURA_PROOT_HOST: 'false', COMPOSE_FILE: 'docker-compose.yml:docker-compose.override.yml' });
  assert.deepEqual(['127.0.0.1', '::1', '0.0.0.0', '::', '192.168.1.5', '', undefined].map(bindClass),
    ['loopback', 'loopback', 'all-interfaces', 'all-interfaces', 'address', 'unknown', 'unknown']);
  const live = deploymentProbeValues({ layout: 'developer', recorded: parseEnvFile('AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=true\nCOMPOSE_FILE=docker-compose.yml:docker-compose.no-proot.yml:docker-compose.override.yml'), contextKeyOrigin: 'file' });
  assert.deepEqual(live, { 'deploy.port-binding': 'all-interfaces', 'deploy.shell-hardening': 'proot-relaxed', 'deploy.compose-files': ['docker-compose.override.yml'], 'deploy.context-key-origin': 'file' });
  const fresh = deploymentProbeValues({ layout: 'normal', recorded: { AURA_BIND: '127.0.0.1', AURA_PROOT_HOST: 'false' }, contextKeyOrigin: 'none' });
  assert.deepEqual(fresh, { 'deploy.port-binding': 'loopback', 'deploy.shell-hardening': 'hardened', 'deploy.compose-files': [], 'deploy.context-key-origin': 'none' });
  assert.equal(deploymentProbeValues({ layout: 'developer', recorded: {}, overrideFilePresent: true, contextKeyOrigin: null })['deploy.compose-files'][0], 'docker-compose.override.yml', 'compose loads the override by itself');
  assert.equal(deploymentProbeValues({ layout: 'unknown', recorded: null, contextKeyOrigin: null })['deploy.shell-hardening'], 'proot-relaxed', 'unknown is never shown as hardened');
  // B4 (owner option a): the empty legacy bind (both families) is all interfaces; an empty AURA_BIND without the marker stays unknown.
  assert.equal(deploymentProbeValues({ layout: 'developer', recorded: parseEnvFile('AURA_BIND=\nAURA_BIND_LEGACY=all-families\nAURA_PROOT_HOST=true'), contextKeyOrigin: null })['deploy.port-binding'], 'all-interfaces');
  assert.equal(deploymentProbeValues({ layout: 'developer', recorded: parseEnvFile('AURA_BIND=\nAURA_PROOT_HOST=true'), contextKeyOrigin: null })['deploy.port-binding'], 'unknown');
  const shown = resolveSecurityOptions({}, {}, () => null, { probes: live });
  const by = (id) => shown.find((o) => o.id === id);
  assert.deepEqual(['deploy.port-binding', 'deploy.shell-hardening', 'deploy.compose-files', 'deploy.context-key-origin'].map((id) => [by(id).weakened ?? false, by(id).writable]),
    [[true, false], [true, false], [true, false], [false, false]]);
  const none = resolveSecurityOptions({}, {}, () => null).find((o) => o.id === 'deploy.port-binding');
  assert.deepEqual([none.value, none.effectiveSource, none.weakened], [null, 'probe unavailable', undefined]);
  assert.equal(securityOption('system-connections-require-https').source, 'reserved');
});
