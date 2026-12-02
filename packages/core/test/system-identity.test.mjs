// D47: the system identity — created once, stable, renewed only on purpose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import {
  ensureSystemIdentity, declaredSystemId, SystemIdentityMismatchError, localSystemId, qualifiedRef, reidentifySystem, resetSystemIdCache, systemIdentityFile, systemKeyFile,
} from '../dist/system/systemIdentity.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fresh = () => mkdtempSync(join(tmpdir(), 'aura-sys-'));

test('first boot creates a random systemId and an Ed25519 key pair; the private key stays in secrets, 0600', () => {
  const dir = fresh();
  const id = ensureSystemIdentity(dir);
  assert.match(id.systemId, UUID);
  const onDisk = JSON.parse(readFileSync(systemIdentityFile(dir), 'utf-8'));
  assert.equal(onDisk.systemId, id.systemId);
  assert.equal(JSON.stringify(onDisk).includes('PRIVATE'), false, 'system.json holds no private key');
  assert.equal(statSync(systemKeyFile(dir)).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, 'aura', 'secrets')).mode & 0o077, 0);
  const priv = createPrivateKey(readFileSync(systemKeyFile(dir), 'utf-8'));
  assert.equal(priv.asymmetricKeyType, 'ed25519');
  assert.equal(createPublicKey(priv).export({ type: 'spki', format: 'pem' }), id.publicKey, 'the pair matches');
});

test('the id never changes on later boots', () => {
  const dir = fresh();
  const a = ensureSystemIdentity(dir);
  const b = ensureSystemIdentity(dir);
  assert.deepEqual(b, a);
});

test('a lost private key gets a new pair under the same id', () => {
  const dir = fresh();
  const a = ensureSystemIdentity(dir);
  rmSync(systemKeyFile(dir));
  const b = ensureSystemIdentity(dir);
  assert.equal(b.systemId, a.systemId);
  assert.notEqual(b.publicKey, a.publicKey);
});

test('an invalid system.json is never replaced silently', () => {
  const dir = fresh();
  ensureSystemIdentity(dir);
  writeFileSync(systemIdentityFile(dir), '{"v":1,"systemId":"not-a-uuid"}');
  assert.throws(() => ensureSystemIdentity(dir), /not a valid system identity/);
});

test('reidentify gives a copy a new id and key, and reports the old id', () => {
  const dir = fresh();
  const a = ensureSystemIdentity(dir);
  const key = readFileSync(systemKeyFile(dir), 'utf-8');
  const { previous, current } = reidentifySystem(dir);
  assert.equal(previous, a.systemId);
  assert.notEqual(current.systemId, a.systemId);
  assert.notEqual(readFileSync(systemKeyFile(dir), 'utf-8'), key);
  assert.equal(ensureSystemIdentity(dir).systemId, current.systemId);
  // Also from an unreadable identity (a copy with a broken file).
  writeFileSync(systemIdentityFile(dir), 'junk');
  assert.equal(reidentifySystem(dir).previous, null);
});

test('localSystemId is cached per data dir; qualifiedRef is userId@systemId', () => {
  const dir = fresh();
  resetSystemIdCache();
  const id = localSystemId(dir);
  assert.equal(localSystemId(dir), id);
  assert.equal(qualifiedRef('default', id), `default@${id}`);
  resetSystemIdCache();
});

// ── Q-P8-5: `aura system reidentify` rotates the inherited keys (real valkey-server per data dir) ──

const core = await import('../dist/index.js');
const { KvServer, createRedis } = await import('@aura/kv-store');
const { signRelayClaim } = await import('../dist/app-hosts/relayClaim.js');
const { instanceTokenKeyFile } = await import('../dist/app-manager/InstanceTokens.js');
const { newLifecycleToken } = await import('../dist/app-manager/lifecycleGate.js');
const { masterKeyFile } = await import('../dist/context/seal.js');
const { nextIdentityKeyFile } = await import('../dist/auth/identityKey.js');
const { infraValidatedRecord } = await import('../dist/infra/validated.js');
const { createExecutionSealPort } = await import('../dist/security/installationSeal.js');
const { createAppHostRegistry } = await import('../dist/app-hosts/AppHostRegistry.js');
const {
  reidentifyData, ValkeyUserStore, LoginSessionStore, ClientSessionStore, ApiKeyStore, ValkeyApprovalStore, SecurityPolicyStore,
  POLICY_OPTION_IDS, securityOption, InstanceTokens, relayKey, verifyRelayClaim, failClosedPolicy,
  seal, open, createSetupTicket, defaultSetupTicketDir, defaultIdentityKeyFile, payloadHash, userRecordKey,
  CapabilityRegistryStore, SetupConfigStore,
} = core;
const { cpSync, existsSync, mkdirSync, readdirSync, renameSync } = await import('node:fs');
const { randomBytes } = await import('node:crypto');

const INST = 'com.aura.terminal-1';
const SETUP_REF = { installationId: 'inst-1' };
const SETUP_USER_REF = { installationId: 'inst-1', userId: 'default' };
const PASSWORD = 'correct horse battery';

/** One data dir with its own Valkey, like one Aura. */
async function kvOn(dir) {
  const server = new KvServer();
  const redis = createRedis(await server.start({ dataDir: join(dir, 'kv') }));
  return {
    redis, r: () => redis,
    async close() { await redis.save().catch(() => undefined); redis.disconnect(); await server.stop(); },
  };
}

/** The stores of one data dir, as its shell builds them. */
function storesOf(dir, kv, identityKeyFile = defaultIdentityKeyFile(dir)) {
  return {
    users: new ValkeyUserStore({ identityKeyFile, redis: kv.r }),
    sessions: new LoginSessionStore({ identityKeyFile, redis: kv.r }),
    clients: new ClientSessionStore({ redis: kv.r }),
    apiKeys: new ApiKeyStore(kv.r),
    approvals: new ValkeyApprovalStore({ redis: kv.r }),
    policy: new SecurityPolicyStore({ identityKeyFile, redis: kv.r }),
    caps: new CapabilityRegistryStore({ identityKeyFile, redis: kv.r }),
    setup: new SetupConfigStore({ identityKeyFile, redis: kv.r }),
    infraValidated: infraValidatedRecord({ identityKeyFile, redis: kv.r }),
  };
}

const boolPolicy = () => POLICY_OPTION_IDS.map(securityOption).find((o) => o.type === 'boolean');
const masterOf = (dir) => Buffer.from(readFileSync(masterKeyFile(dir), 'utf-8').trim(), 'base64');
const opensWith = (sealed, key) => { try { return open(sealed, key); } catch { return null; } };

/** An "original" Aura with one of each credential and record, saved and stopped. */
async function makeOriginal() {
  const dir = fresh();
  ensureSystemIdentity(dir);
  mkdirSync(join(dir, 'context'), { recursive: true });
  writeFileSync(masterKeyFile(dir), randomBytes(32).toString('base64'), { mode: 0o600 });
  const kv = await kvOn(dir);
  const s = storesOf(dir, kv);
  const out = { dir };
  await s.users.createOwner({ username: 'owner', password: PASSWORD });
  const opt = boolPolicy();
  await s.policy.set(opt.id, !opt.default);
  out.policy = { id: opt.id, value: !opt.default };
  assert.equal((await s.caps.put('mynano', { source: 'apt', package: 'nano', binary: 'nano' })).ok, true);
  const desired = { v: 1, setupVersion: 1, profile: null, values: { smtpHost: 'mail.example' }, secrets: {}, overrides: {}, updatedAt: new Date(1000).toISOString(), updatedBy: 'user:default' };
  assert.equal(await s.setup.compareAndSet(SETUP_REF, null, desired), true);
  assert.equal(await s.setup.compareAndSet(SETUP_USER_REF, null, desired), true);
  // D117 (R3): the last validated infrastructure render, MAC'd with identity.key (infra-proxy's fail-closed source).
  out.infra = { digest: `sha256:${'a'.repeat(64)}`, proxy: true };
  assert.equal(await s.infraValidated.compareAndSet(null, out.infra), true);
  // A record that does not verify: reidentify must keep it as it is (never launder it).
  out.tampered = JSON.stringify({ v: 2, id: 'u-bogus', username: 'bogus', passwordHash: null, role: 'member', createdAt: 1, disabled: false, externalIdentities: [], mac: 'AAAA' });
  await kv.redis.set(userRecordKey('u-bogus'), out.tampered);
  out.session = (await s.sessions.issue({ method: 'password', userId: 'default' })).token;
  out.client = (await s.clients.register({ userId: 'default' })).sid;
  out.apiKey = (await s.apiKeys.create({ name: 'ci', scopes: ['system.notifications'], by: { kind: 'system' } })).key;
  const requester = { kind: 'instance', appId: 'com.aura.terminal', instanceId: INST, userId: 'default' };
  const hash = payloadHash({ digest: 'sha256:abc' });
  out.approval = (await s.approvals.create({ requester, action: 'nexus.install', payloadHash: hash, display: { title: 't', details: [], requestedBy: 'Terminal' }, level: 'session' })).record.id;
  const master = masterOf(dir);
  await kv.redis.set('context:system:API_TOKEN', JSON.stringify({ value: { kind: 'secret', sealed: seal('system-secret', master), inject: ['env'] }, updatedAt: 1 }));
  await kv.redis.set('context:user:default:GH_TOKEN', JSON.stringify({ value: { kind: 'secret', sealed: seal('vault-secret', master), inject: [], credential: { createdAt: 1, updatedAt: 1, consumers: {} } }, updatedAt: 1 }));
  // D117.13 (R4): an installation's execution seal is MAC'd with identity.key too.
  const sealPort = createExecutionSealPort(defaultIdentityKeyFile(dir), join(dir, 'aura', 'secrets', 'installation-seals'));
  await createAppHostRegistry(kv.r, { executionSeal: sealPort })
    .createInstallation({ appId: 'org.example.sealed', originId: null, scope: 'user', source: { kind: 'oci', ref: 'x' }, runAs: 'app' });
  await kv.close();
  const tokens = new InstanceTokens(instanceTokenKeyFile(dir));
  out.instance = tokens.mint(INST);
  // A session host's lifecycle token, as ContainerRunner persists it (the relay key derives from it).
  out.lifecycle = newLifecycleToken();
  mkdirSync(join(dir, 'aura', 'runtime', INST, 'secret'), { recursive: true });
  writeFileSync(join(dir, 'aura', 'runtime', INST, 'secret', 'lifecycle-token'), out.lifecycle, { mode: 0o400 });
  writeFileSync(join(dir, 'aura', 'runtime', INST, 'lifecycle-token.kernel'), out.lifecycle, { mode: 0o600 });
  writeFileSync(join(dir, 'aura', 'secrets', 'app-host.key'), randomBytes(32).toString('hex'), { mode: 0o600 });
  createSetupTicket(dir, { purpose: 'setup' });
  return out;
}

const copyOf = (dir) => { const to = fresh(); cpSync(dir, to, { recursive: true }); return to; };
const file = (dir, ...p) => readFileSync(join(dir, ...p));

test('reidentify: the original and the copy cannot authenticate as each other', async () => {
  const orig = await makeOriginal();
  const copy = copyOf(orig.dir);
  const report = await reidentifyData(copy);

  // Report: counts and categories only.
  assert.equal(report.identityKeyBefore, 'ok');
  assert.deepEqual(report.remac['user-records'], { rekeyed: 1, unverified: 1 });
  assert.deepEqual(report.remac['security-policy'], { rekeyed: 1, unverified: 0 });
  assert.deepEqual(report.remac['capability-registry'], { rekeyed: 1, unverified: 0 });
  assert.deepEqual(report.remac['app-config'], { rekeyed: 2, unverified: 0 });
  assert.deepEqual(report.remac['runtime-policy'], { rekeyed: 0, unverified: 0 }, 'none stored');
  assert.deepEqual(report.remac['infra-validated'], { rekeyed: 1, unverified: 0 });
  assert.deepEqual(report.remac['installation-execution'], { rekeyed: 1, unverified: 0 }, 'D117.13: no app start is refused after the rekey');
  assert.deepEqual(report.context, { resealed: 2, unopened: 0 });
  assert.deepEqual(report.invalidated, {
    'login-sessions': 1, 'client-sessions': 1, 'api-keys': 1, 'approvals-in-flight': 1, 'setup-tickets': 1, 'lifecycle-tokens': 1,
  });
  assert.equal(JSON.stringify(report).includes(orig.session), false);
  assert.equal(JSON.stringify(report).includes(orig.apiKey), false);
  // Keys: every one differs from the original's; nothing is left staged.
  assert.notEqual(report.systemId.current, report.systemId.previous);
  for (const p of [['aura', 'secrets', 'identity.key'], ['aura', 'secrets', 'instance-token.key'], ['context', '.masterkey'], ['aura', 'secrets', 'system.key']]) {
    assert.notDeepEqual(file(copy, ...p), file(orig.dir, ...p), p.join('/'));
  }
  assert.equal(existsSync(nextIdentityKeyFile(defaultIdentityKeyFile(copy))), false);
  assert.equal(existsSync(`${masterKeyFile(copy)}.next`), false);
  assert.equal(existsSync(join(copy, 'aura', 'secrets', 'app-host.key')), false, 're-made by the shell at start');
  assert.deepEqual(readdirSync(defaultSetupTicketDir(copy)).filter((n) => n.endsWith('.json')), []);

  const a = await kvOn(orig.dir);
  const b = await kvOn(copy);
  try {
    const A = storesOf(orig.dir, a);
    const B = storesOf(copy, b);

    // Login sessions, both directions.
    assert.ok(await A.sessions.verify(orig.session), 'the original still accepts its own session');
    assert.equal(await B.sessions.verify(orig.session), null, 'the copy refuses the original\'s session');
    const copySession = (await B.sessions.issue({ method: 'password', userId: 'default' })).token;
    assert.equal(await A.sessions.verify(copySession), null, 'the original refuses the copy\'s session');
    // Even with its nonce planted on the other side, the MAC (identity.key) refuses it.
    for (const k of await b.redis.keys('usersess:*')) await a.redis.set(k, await b.redis.get(k));
    assert.equal(await A.sessions.verify(copySession), null, 'the original\'s identity.key refuses the copy\'s session MAC');

    // Client sessions, API keys.
    assert.ok(await A.clients.get(orig.client));
    assert.equal(await B.clients.get(orig.client), null);
    assert.ok(await A.apiKeys.verify(orig.apiKey));
    assert.equal(await B.apiKeys.verify(orig.apiKey), null);
    assert.equal((await B.approvals.get(orig.approval)).state, 'cancelled', 'kept as history, final');

    // Instance tokens, both directions: the same nonce adopted on the other side does not help.
    const tokA = new InstanceTokens(instanceTokenKeyFile(orig.dir));
    tokA.register(INST, orig.instance.nonce);
    const tokB = new InstanceTokens(instanceTokenKeyFile(copy));
    tokB.register(INST, orig.instance.nonce);
    assert.ok(tokA.verify(orig.instance.token));
    assert.equal(tokB.verify(orig.instance.token), null, 'the copy refuses the original\'s instance token');
    const mintedB = tokB.mint(INST);
    tokA.register(INST, mintedB.nonce);
    assert.equal(tokA.verify(mintedB.token), null, 'the original refuses the copy\'s instance token');

    // Relay claims: the copy has no lifecycle token of the original; its next start has its own.
    assert.equal(existsSync(join(copy, 'aura', 'runtime', INST, 'lifecycle-token.kernel')), false);
    assert.equal(existsSync(join(copy, 'aura', 'runtime', INST, 'secret')), false);
    const call = { instanceId: INST, method: 'POST', path: '/mcp/terminal' };
    const keyA = relayKey(orig.lifecycle);
    const keyB = relayKey(newLifecycleToken());
    const claimA = signRelayClaim(keyA, { i: INST, m: 'POST', p: '/mcp/terminal', u: 'default', c: 'user' });
    const claimB = signRelayClaim(keyB, { i: INST, m: 'POST', p: '/mcp/terminal', u: 'default', c: 'user' });
    assert.ok(verifyRelayClaim(claimA, { ...call, key: keyA }));
    assert.equal(verifyRelayClaim(claimA, { ...call, key: keyB }), null, 'the copy refuses the original\'s relay claim');
    assert.equal(verifyRelayClaim(claimB, { ...call, key: keyA }), null, 'the original refuses the copy\'s relay claim');

    // Context: opens with the copy's new key, not the original's.
    const sealedOf = async (k) => JSON.parse(await b.redis.get(k)).value.sealed;
    for (const [k, plain] of [['context:system:API_TOKEN', 'system-secret'], ['context:user:default:GH_TOKEN', 'vault-secret']]) {
      assert.equal(opensWith(await sealedOf(k), masterOf(copy)), plain, k);
      assert.equal(opensWith(await sealedOf(k), masterOf(orig.dir)), null, `${k}: not with the original's key`);
    }
    assert.ok(JSON.parse(await b.redis.get('context:user:default:GH_TOKEN')).value.credential, 'the vault metadata is kept');

    // MAC'd records verify with the copy's key, and not with the original's.
    assert.equal((await B.users.getUser('default'))?.username, 'owner');
    assert.deepEqual(await B.policy.get(), { [orig.policy.id]: orig.policy.value });
    const withOrigKey = storesOf(copy, b, defaultIdentityKeyFile(orig.dir));
    assert.equal(await withOrigKey.users.getUser('default'), null);
    // D117.5 (Q3): a record that fails its MAC under the original's key is tampered: the fail-closed values, never the defaults.
    assert.deepEqual(await withOrigKey.policy.get(), failClosedPolicy());
    assert.equal((await withOrigKey.policy.state()).state, 'tampered');
    assert.equal((await B.policy.state()).state, 'ok', 'D117.13: re-sealed for the copy, no revert to defaults or fail-closed');
    assert.deepEqual(Object.keys(await B.caps.list()), ['mynano']);
    assert.deepEqual(Object.keys(await withOrigKey.caps.list()), []);
    for (const ref of [SETUP_REF, SETUP_USER_REF]) {
      assert.ok((await B.setup.read(ref)).value, `app:config ${ref.userId ?? 'installation'}`);
      assert.equal((await withOrigKey.setup.read(ref)).value, null);
    }
    // The validated infrastructure record: re-sealed for the copy (else its infra-proxy would fail closed to `off`'s fallback).
    assert.deepEqual((await B.infraValidated.read()).value, orig.infra);
    assert.equal((await withOrigKey.infraValidated.read()).value, null);
    assert.deepEqual((await A.infraValidated.read()).value, orig.infra, 'the original keeps its own');
    assert.equal(await b.redis.get(userRecordKey('u-bogus')), orig.tampered, 'an unverified record keeps its stored bytes');
    // The password stays: the copy's owner signs in as before.
    assert.equal((await B.users.verifyPassword('owner', PASSWORD)).ok, true);
  } finally {
    await a.close();
    await b.close();
  }
});

test('reidentify: a run that stopped after the KV work (keys staged, files not replaced) converges when run again', async () => {
  const orig = await makeOriginal();
  const copy = copyOf(orig.dir);
  await reidentifyData(copy);
  // The crash window: the KV is sealed under the staged keys, the old key files are still in place.
  const idFile = defaultIdentityKeyFile(copy);
  renameSync(idFile, nextIdentityKeyFile(idFile));
  cpSync(defaultIdentityKeyFile(orig.dir), idFile);
  renameSync(masterKeyFile(copy), `${masterKeyFile(copy)}.next`);
  cpSync(masterKeyFile(orig.dir), masterKeyFile(copy));
  const again = await reidentifyData(copy);
  assert.deepEqual(again.remac['user-records'], { rekeyed: 1, unverified: 1 });
  assert.deepEqual(again.remac['security-policy'], { rekeyed: 1, unverified: 0 });
  assert.deepEqual(again.context, { resealed: 2, unopened: 0 });
  const b = await kvOn(copy);
  try {
    const B = storesOf(copy, b);
    assert.equal((await B.users.getUser('default'))?.username, 'owner');
    assert.equal(opensWith(JSON.parse(await b.redis.get('context:system:API_TOKEN')).value.sealed, masterOf(copy)), 'system-secret');
  } finally { await b.close(); }
});

test('reidentify refuses, changing nothing, while a Valkey serves the data dir or the master key is AURA_CONTEXT_KEY', async () => {
  const orig = await makeOriginal();
  const before = file(orig.dir, 'aura', 'secrets', 'identity.key');
  process.env['AURA_CONTEXT_KEY'] = randomBytes(32).toString('base64');
  try {
    await assert.rejects(reidentifyData(orig.dir), /AURA_CONTEXT_KEY is set/);
  } finally { delete process.env['AURA_CONTEXT_KEY']; }
  const kv = await kvOn(orig.dir);
  try {
    await assert.rejects(reidentifyData(orig.dir), /stop the shell first/);
  } finally { await kv.close(); }
  assert.deepEqual(file(orig.dir, 'aura', 'secrets', 'identity.key'), before);
  assert.equal(existsSync(nextIdentityKeyFile(defaultIdentityKeyFile(orig.dir))), false);
});

test('D121 D-9: a declared systemId is used at first boot (nothing minted), kept, and a mismatch fails closed', () => {
  const dir = fresh();
  const D = '11111111-2222-4333-8444-555555555555';
  assert.equal(ensureSystemIdentity(dir, Date.now, D).systemId, D, 'created under the declared id');
  assert.equal(ensureSystemIdentity(dir, Date.now, D).systemId, D, 'a retry or restart keeps it');
  assert.equal(ensureSystemIdentity(dir, Date.now, null).systemId, D, 'no declaration: the persisted id');
  assert.throws(() => ensureSystemIdentity(dir, Date.now, '99999999-8888-4777-8666-555555555555'),
    (e) => e instanceof SystemIdentityMismatchError && e.code === 'system-identity-mismatch' && e.persisted === D);
  assert.equal(JSON.parse(readFileSync(systemIdentityFile(dir), 'utf8')).systemId, D, 'nothing was overwritten');
  assert.equal(declaredSystemId({}), null);
  assert.equal(declaredSystemId({ AURA_SYSTEM_ID: '' }), null);
  assert.equal(declaredSystemId({ AURA_SYSTEM_ID: D }), D);
  assert.throws(() => declaredSystemId({ AURA_SYSTEM_ID: 'aura' }), SystemIdentityMismatchError);
  rmSync(dir, { recursive: true, force: true });
});
