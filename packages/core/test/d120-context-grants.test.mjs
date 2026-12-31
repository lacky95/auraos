// D120: per-installation Context key grants (exact and PREFIX_* wildcards):
// the selector grammar, the protected set (security registry invariant
// inv.context-protected-keys), installation x user scope, existing vs future,
// no sidecar / other user / other installation, revocation (next start and
// context.get at once; running instances listed as restart required) and the
// audit (names only). GrantStore runs against a real valkey-server; the System
// Context and the vault are in-memory fakes. No value ever reaches an audit row.
// @security-test inv.context-protected-keys
import { test, after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { kvServer, createRedis } from '@aura/kv-store';
import {
  GrantStore, GrantError, userScope, contextKeyGrantPermission, CONTEXT_KEY_GRANT_PERMISSION_RE, selectorMatches,
  contextKeyGrantCovers, isPrivilegedPermission, isProtectedContextKey, CONTEXT_PROTECTED_KEYS, CONTEXT_PROTECTED_KEYS_INVARIANT,
  securityOption, resolveSecurityOptions, grantedContextEnv, grantedContextValue, liveGrantedContextDeps, ownerUserId,
} from '../dist/index.js';
import { AppCatalogService } from '../dist/catalog/AppCatalog.js';

const DATA_DIR = mkdtempSync(join(tmpdir(), 'aura-d120-'));
let redis;
let grants;
before(async () => {
  const uri = await kvServer.start({ dataDir: join(DATA_DIR, 'kv') });
  redis = createRedis(uri);
});
beforeEach(async () => {
  await redis.flushall();
  grants = new GrantStore(() => redis);
});
after(async () => {
  redis?.disconnect();
  await kvServer.stop();
});

const by = { kind: 'system' };
const APP = 'io.test.agent';
const OTHER = 'io.test.other';
const perm = contextKeyGrantPermission;

function systemStore(entries) {
  return {
    async resolveEnv(keys) {
      const out = {};
      for (const k of keys) if (entries[k]?.inject.includes('env')) out[k] = entries[k].value;
      return out;
    },
    async get(key) { return entries[key]?.value ?? null; },
    async list() { return Object.entries(entries).map(([key, e]) => ({ key, kind: 'secret', inject: [...e.inject], updatedAt: 1, value: null })); },
  };
}
function vaultFake(data = {}) {
  return {
    data,
    async reveal(userId, name) { return data[userId]?.[name] ?? null; },
    async list(userId) { return Object.keys(data[userId] ?? {}).map((name) => ({ name })); },
  };
}
/** Live deps over the real GrantStore; `inst` maps app -> its current installation. */
function deps({ system = {}, vault = {}, inst = { [APP]: 'inst-1', [OTHER]: 'inst-9' } } = {}) {
  const audits = [];
  const d = liveGrantedContextDeps({
    grants, appBinding: async (a) => ({ scope: 'user', installationId: inst[a] ?? null }),
    store: systemStore(system), vault: vaultFake(vault), audit: async (e) => { audits.push(e); },
  });
  return { d, audits, inst };
}
const grantKeys = (selector, opts = {}) => grants.grant({ kind: 'app', id: opts.app ?? APP }, perm(selector), {
  by, appScope: 'user', installationId: opts.installationId ?? 'inst-1', scope: userScope(opts.user ?? 'default'),
  ...(opts.context ? { context: opts.context } : {}),
});

test('selector grammar: an exact key, PREFIX_* or a bare *, privileged', () => {
  for (const ok of ['context.key:TEAM_TOKEN', 'context.key:LAKNERIO_*', 'context.key:PROXMOX_AGENT_POOL_*', 'context.key:_X', 'context.key:*']) {
    assert.ok(CONTEXT_KEY_GRANT_PERMISSION_RE.test(ok), ok);
    assert.ok(isPrivilegedPermission(ok), ok);
  }
  for (const bad of ['context.key:**', 'context.key:A_*', 'context.key:TEAM*', 'context.key:TEAM_**', 'context.key:team_*', 'context.key:TE-AM_*', 'context.key:TEAM_*X', 'context.key:']) {
    assert.ok(!CONTEXT_KEY_GRANT_PERMISSION_RE.test(bad), bad);
  }
  assert.ok(selectorMatches('TEAM_*', 'TEAM_A'));
  assert.ok(!selectorMatches('TEAM_*', 'TEAM_'), 'the prefix alone is not a key of it');
  assert.ok(!selectorMatches('TEAM_*', 'TEAMX_A'));
  assert.ok(!selectorMatches('TEAM_A', 'TEAM_AB'));
});

test('a bare *: vault keys and env-injected system keys, future ones too; never protected, uninjected or file-only keys', async () => {
  const system = {
    ROULAB_PW: { value: 'r', inject: ['env'] }, INFRA_PROXY: { value: 'i', inject: [] }, SHELL_FILE: { value: 'f', inject: ['file'] },
    AURA_ROULAB_PW: { value: 'a', inject: ['env'] }, NODE_OPTIONS: { value: 'n', inject: ['env'] },
  };
  const { d } = deps({ system, vault: { default: { MY_TOKEN: 'v', AURA_SETUP_ABC: 's' }, bob: { BOB_TOKEN: 'b' } } });
  const at = { appId: APP, declared: [], userId: 'default', instanceId: `${APP}-1` };
  await assert.rejects(grantKeys('*'), /explicit mode/);
  await grantKeys('*', { context: { mode: 'future' } });
  assert.deepEqual((await grantedContextEnv(at, d)).env, { MY_TOKEN: 'v', ROULAB_PW: 'r' });
  system.LATER = { value: 'l', inject: ['env'] };
  assert.deepEqual(Object.keys((await grantedContextEnv(at, d)).env).sort(), ['LATER', 'MY_TOKEN', 'ROULAB_PW'], 'a key created later');
  assert.deepEqual((await grantedContextEnv({ ...at, userId: 'bob' }, d)).env, {}, 'another user holds nothing');
  assert.deepEqual((await grantedContextEnv({ ...at, keyGrants: false }, d)).env, {}, 'never a sidecar');
  for (const key of ['INFRA_PROXY', 'SHELL_FILE', 'AURA_ROULAB_PW', 'AURA_SETUP_ABC', 'NODE_OPTIONS']) {
    assert.deepEqual(await grantedContextValue({ ...at, key }, d), { refused: 'undeclared' }, key);
  }
  assert.deepEqual(await grantedContextValue({ ...at, key: 'ROULAB_PW' }, d), { value: 'r', source: 'system' });
  // A grant that names the key keeps its own rule beside the bare *.
  await grantKeys('SHELL_*', { context: { mode: 'future' } });
  assert.deepEqual(await grantedContextValue({ ...at, key: 'SHELL_FILE' }, d), { value: 'f', source: 'system' });
});

test('grantOnce with a user scope and a context mode: once, and the owner\'s revoke stays', async () => {
  const app = { appId: APP, appScope: 'user', installationId: 'inst-1' };
  const opts = { scope: userScope('default'), context: { mode: 'future' } };
  await grants.revoke({ kind: 'app', id: APP }, perm('*'), userScope('default'));
  assert.deepEqual((await grants.grantOnce('test-all-keys', perm('*'), [app], opts)).granted, [app]);
  assert.deepEqual((await grants.get({ kind: 'app', id: APP }, perm('*'), userScope('default'))).context, { mode: 'future' });
  await grants.revoke({ kind: 'app', id: APP }, perm('*'), userScope('default'));
  assert.deepEqual(await grants.grantOnce('test-all-keys', perm('*'), [app], opts), { ran: false, granted: [] });
  assert.equal(await grants.get({ kind: 'app', id: APP }, perm('*'), userScope('default')), null);
});

test('the owner\'s System Terminal gets * once an owner exists: built-in only, audited, never throws', async () => {
  const run = async ({ owner = true, scope = 'system', installationId = 'inst-t', ready = true, fail = false } = {}) => {
    const calls = []; const audit = [];
    await AppCatalogService.prototype.grantTerminalContextOnce.call({
      appHostsReady: ready,
      registry: { getById: () => ({ id: 'com.aura.terminal' }), getScopeId: () => scope },
      installationIdOf: async () => installationId,
      opts: { auth: () => ({
        users: { hasOwner: async () => { if (fail) throw new Error('valkey down'); return owner; } },
        grants: { grantOnce: async (...a) => { calls.push(a); return { ran: true, granted: a[2] }; } },
        audit: { record: async (e) => { audit.push(e); } },
      }) },
    });
    return { calls, audit };
  };
  const { calls, audit } = await run();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(1), [
    'context.key:*', [{ appId: 'com.aura.terminal', appScope: 'system', installationId: 'inst-t' }],
    { scope: userScope(ownerUserId()), context: { mode: 'future' } },
  ]);
  assert.deepEqual(audit.map((e) => [e.action, e.target]), [['grant.default', 'app:com.aura.terminal']]);
  for (const o of [{ owner: false }, { scope: 'user' }, { installationId: null }, { ready: false }, { fail: true }]) {
    assert.equal((await run(o)).calls.length, 0, JSON.stringify(o));
  }
});

test('protected set: a registry invariant, never matched by a wildcard, never named', async () => {
  const opt = securityOption(CONTEXT_PROTECTED_KEYS_INVARIANT);
  assert.equal(opt.class, 'invariant');
  assert.equal(opt.source, 'fixed');
  assert.deepEqual([...opt.default], [...CONTEXT_PROTECTED_KEYS]);
  const eff = resolveSecurityOptions({}, {}).find((o) => o.id === CONTEXT_PROTECTED_KEYS_INVARIANT);
  assert.equal(eff.writable, false);
  assert.equal(eff.effectiveSource, 'fixed');
  for (const k of ['AURA_INSTANCE_TOKEN', 'AURA_X', 'APP_ID', 'LD_PRELOAD', 'OS_API_BASE', 'PATH', 'HOME', 'NODE_OPTIONS', 'DOCKER_HOST']) {
    assert.ok(isProtectedContextKey(k), k);
  }
  assert.ok(!isProtectedContextKey('PATH_EXTRA') && !isProtectedContextKey('LAKNERIO_REGISTRY_USER'));
  // A wildcard whose prefix is protected, or an exact protected key, can't be granted at all.
  for (const sel of ['AURA_*', 'AURA_RELAY_*', 'APP_*', 'LD_*', 'PATH', 'AURA_INSTANCE_TOKEN', 'NODE_OPTIONS']) {
    const context = sel.endsWith('_*') ? { mode: 'future' } : undefined;
    await assert.rejects(grantKeys(sel, { context }), (e) => e instanceof GrantError && e.status === 400 && /protected/.test(e.message), sel);
  }
  // NODE_* is grantable, but never reaches NODE_OPTIONS / NODE_PATH.
  await grantKeys('NODE_*', { context: { mode: 'future' } });
  const { d } = deps({ system: { NODE_OPTIONS: { value: 'x', inject: ['env'] }, NODE_FLAVOR: { value: 'f', inject: ['env'] } } });
  const r = await grantedContextEnv({ appId: APP, declared: [], userId: 'default', instanceId: `${APP}-1` }, d);
  assert.deepEqual(Object.keys(r.env), ['NODE_FLAVOR']);
  // An existing-mode snapshot can't smuggle a protected key in.
  await assert.rejects(grantKeys('NODE_*', { context: { mode: 'existing', keys: ['NODE_OPTIONS'] } }), GrantError);
});

test('grant validation: app installation x one user; wildcard needs an explicit mode', async () => {
  await assert.rejects(grants.grant({ kind: 'apiKey', id: 'k1' }, perm('X_KEY'), { by, scope: userScope('default') }), GrantError);
  await assert.rejects(grants.grant({ kind: 'app', id: APP }, perm('X_KEY'), { by, installationId: 'inst-1' }), /for one user/);
  await assert.rejects(grants.grant({ kind: 'app', id: APP }, perm('X_KEY'), { by, scope: userScope('default') }), /installation/);
  await assert.rejects(grantKeys('TEAM_*'), /explicit mode/);
  await assert.rejects(grantKeys('TEAM_*', { context: { mode: 'existing', keys: [] } }), /no existing key/);
  await assert.rejects(grantKeys('TEAM_*', { context: { mode: 'existing', keys: ['OTHER_A'] } }), /not a grantable key/);
  await assert.rejects(grantKeys('TEAM_A', { context: { mode: 'future' } }), /no wildcard mode/);
  const { record } = await grantKeys('TEAM_*', { context: { mode: 'existing', keys: ['TEAM_B', 'TEAM_A', 'TEAM_A'] } });
  assert.deepEqual(record.context, { mode: 'existing', keys: ['TEAM_A', 'TEAM_B'] });
  assert.equal(record.installationId, 'inst-1');
  assert.deepEqual(record.scope, { kind: 'user', id: 'default' });
  assert.deepEqual((await grantKeys('TEAM_X')).record.context, { mode: 'exact' });
  // Other permissions take no context mode.
  await assert.rejects(grants.grant({ kind: 'app', id: APP }, 'notifications.popup', { by, installationId: 'inst-1', context: { mode: 'future' } }), GrantError);
});

test('injection: undeclared keys from a grant, vault first; existing vs future', async () => {
  const system = { TEAM_A: { value: 'sa', inject: ['env'] }, TEAM_FILE: { value: 'f', inject: ['file'] }, UNRELATED: { value: 'u', inject: ['env'] } };
  const vault = { default: { TEAM_A: 'va', TEAM_B: 'vb' }, bob: { TEAM_A: 'bob' } };
  const { d, audits } = deps({ system, vault });
  const req = { appId: APP, declared: [], userId: 'default', instanceId: `${APP}-1` };
  assert.deepEqual((await grantedContextEnv(req, d)).env, {}, 'a declaration alone or nothing: no key');
  await grantKeys('TEAM_*', { context: { mode: 'existing', keys: ['TEAM_A'] } });
  let r = await grantedContextEnv(req, d);
  assert.deepEqual(r.env, { TEAM_A: 'va' }, 'existing: only the snapshot, from the vault first');
  assert.deepEqual(r.granted, { TEAM_A: 'TEAM_*' });
  await grantKeys('TEAM_*', { context: { mode: 'future' } });
  r = await grantedContextEnv(req, d);
  assert.deepEqual(r.env, { TEAM_A: 'va', TEAM_B: 'vb' }, 'future: every matching key; a file-only system key is not env');
  vault.default.TEAM_NEW = 'later';
  assert.equal((await grantedContextEnv(req, d)).env.TEAM_NEW, 'later', 'future: a key created later');
  // Audit: one context.grant-use row per start, names only.
  const use = audits.filter((a) => a.action === 'context.grant-use');
  assert.ok(use.length >= 3);
  assert.deepEqual(use.at(-1).detail.keys, ['TEAM_A', 'TEAM_B', 'TEAM_NEW']);
  assert.ok(!JSON.stringify(audits).includes('"va"') && !JSON.stringify(audits).includes('later'), 'no value in the audit');
  // context.get follows the same grant.
  assert.deepEqual(await grantedContextValue({ ...req, key: 'TEAM_B' }, d), { value: 'vb', source: 'vault' });
  assert.deepEqual(await grantedContextValue({ ...req, key: 'UNRELATED' }, d), { refused: 'undeclared' });
});

test('isolation: other user, other installation, other app, sidecars, no user', async () => {
  const vault = { default: { TEAM_A: 'mine' }, bob: { TEAM_A: 'bob' } };
  const { d, inst } = deps({ vault });
  await grantKeys('TEAM_*', { context: { mode: 'future' } });
  const env = (o) => grantedContextEnv({ appId: APP, declared: [], instanceId: `${APP}-1`, ...o }, d).then((r) => r.env);
  assert.deepEqual(await env({ userId: 'default' }), { TEAM_A: 'mine' });
  assert.deepEqual(await env({ userId: 'bob' }), {}, 'bob\'s instance of the same installation');
  assert.deepEqual(await env({}), {}, 'an instance acting for no user');
  assert.deepEqual(await env({ userId: 'default', keyGrants: false }), {}, 'a sidecar (envInherit)');
  assert.deepEqual(await grantedContextValue({ appId: APP, declared: [], userId: 'default', key: 'TEAM_A', keyGrants: false }, d), { refused: 'undeclared' }, 'a sidecar token');
  assert.deepEqual((await grantedContextEnv({ appId: OTHER, declared: [], userId: 'default' }, d)).env, {}, 'another app');
  inst[APP] = 'inst-2';
  assert.deepEqual(await env({ userId: 'default' }), {}, 'a new installation under the same id inherits nothing');
});

test('declared path unchanged; a grant does not need a declaration and a declaration grants nothing', async () => {
  const { d } = deps({ system: { DECL: { value: 'd', inject: ['env'] } } });
  assert.deepEqual((await grantedContextEnv({ appId: APP, declared: ['DECL'], userId: 'default' }, d)).env, {});
  assert.deepEqual(await grantedContextValue({ appId: APP, declared: ['DECL'], userId: 'default', key: 'DECL' }, d), { refused: 'not-granted' });
  await grantKeys('DECL');
  assert.deepEqual((await grantedContextEnv({ appId: APP, declared: ['DECL'], userId: 'default' }, d)).env, { DECL: 'd' });
  assert.deepEqual(await grantedContextValue({ appId: APP, declared: ['DECL'], userId: 'default', key: 'DECL' }, d), { value: 'd', source: 'system' });
});

test('revocation: the next start and context.get stop at once; running instances are restart required', async () => {
  const vault = { default: { TEAM_A: 'a', TEAM_B: 'b' } };
  const { d } = deps({ vault });
  await grantKeys('TEAM_*', { context: { mode: 'future' } });
  await grantedContextEnv({ appId: APP, declared: [], userId: 'default', instanceId: `${APP}-1` }, d);
  const binding = { scope: 'user', installationId: 'inst-1' };
  let [use] = await grants.contextKeyUses();
  assert.deepEqual(use.keys, { TEAM_A: 'TEAM_*', TEAM_B: 'TEAM_*' });
  assert.equal(use.installationId, 'inst-1');
  assert.deepEqual(await grants.revokedContextKeys(use, binding), []);
  // Narrowed to one key: the other is revoked for the running instance.
  await grantKeys('TEAM_*', { context: { mode: 'existing', keys: ['TEAM_A'] } });
  assert.deepEqual(await grants.revokedContextKeys(use, binding), ['TEAM_B']);
  const removed = await grants.revoke({ kind: 'app', id: APP }, perm('TEAM_*'), userScope('default'));
  assert.ok(removed);
  assert.deepEqual(await grants.revokedContextKeys(use, binding), ['TEAM_A', 'TEAM_B']);
  assert.deepEqual((await grantedContextEnv({ appId: APP, declared: [], userId: 'default', instanceId: `${APP}-1` }, d)).env, {}, 'the next start');
  assert.deepEqual(await grantedContextValue({ appId: APP, declared: [], userId: 'default', key: 'TEAM_A' }, d), { refused: 'undeclared' }, 'context.get at once');
  // The restart cleared the record; records of instances that no longer run are dropped.
  assert.deepEqual(await grants.contextKeyUses(), []);
  await grantKeys('TEAM_A');
  await grantedContextEnv({ appId: APP, declared: [], userId: 'default', instanceId: `${APP}-2` }, d);
  assert.equal((await grants.contextKeyUses()).length, 1);
  assert.deepEqual(await grants.contextKeyUses(() => false), []);
  assert.deepEqual(await grants.contextKeyUses(), []);
  // A covering record helper.
  assert.ok(contextKeyGrantCovers({ permission: perm('TEAM_A'), context: { mode: 'exact' } }, 'TEAM_A'));
  assert.ok(!contextKeyGrantCovers({ permission: perm('TEAM_*') }, 'TEAM_A'), 'a wildcard record without a mode covers nothing');
});
