// D117 R4, owner decision 2026-12-02 §1 (System App Identity, Option 1): every built-in system app declares its
// execution identity in its trusted shipped manifest (`systemIdentity`). The declaration counts only for a verified
// system installation (scope and source `system`); an ordinary app (user/global/Nexus, a clone, a shadow copy of a
// system app in the user scope) declaring it is refused. The migration seals the declaration once; a later release's
// different declaration never overwrites a seal (identity-transition-required); a missing declaration fails closed.
// @security-test inv.runas-sealed
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  declaredSystemIdentity, isSystemIdentityDeclaration, isVerifiedSystemInstallation, systemIdentityAt, systemIdentityRefusal,
} from '../dist/security/systemIdentity.js';
import { createExecutionSealPort, migrateExecutionSeals, executionSealRefusal } from '../dist/security/installationSeal.js';
import { AppManifestSchema, SystemIdentitySchema } from '../dist/types/manifest.js';
import { newInstallationRunAs } from '../dist/identity/types.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DECL = { runAs: 'root', reason: 'kept for the alpha' };
const SYS = { scope: 'system', source: { kind: 'system', ref: 'com.aura.settings' } };

test('declaration accepted on the system copy only; refused (D105) in every other scope', () => {
  const m = { id: 'com.aura.settings', systemIdentity: DECL };
  assert.equal(systemIdentityRefusal(m, 'system'), null);
  for (const scope of ['user', 'global']) {
    const r = systemIdentityRefusal(m, scope);
    assert.equal(r.error, 'system-identity-not-allowed');
    assert.equal(r.category, 'not-grantable');
    assert.equal(r.manifestField, 'systemIdentity');
    assert.match(r.hint, /execution: \{ runAs: "root"/, 'an ordinary app asks for root through execution, approved by the owner');
  }
  assert.equal(systemIdentityRefusal({ id: 'org.x' }, 'user'), null, 'no declaration: nothing to refuse');
  assert.equal(systemIdentityRefusal({ id: 'org.x', systemIdentity: { runAs: 'nope' } }, 'user').error, 'system-identity-not-allowed', 'a garbled one too');
});

test('a declaration is honoured only for a verified system installation (scope AND source system), never a default', () => {
  const m = { id: 'com.aura.settings', systemIdentity: DECL };
  assert.equal(isVerifiedSystemInstallation(SYS), true);
  assert.equal(declaredSystemIdentity(m, SYS), 'root');
  assert.equal(declaredSystemIdentity(m, { scope: 'user', source: { kind: 'system' } }), null, 'a shadow copy in the user scope');
  assert.equal(declaredSystemIdentity(m, { scope: 'system', source: { kind: 'oci' } }), null, 'a system record from another source');
  assert.equal(declaredSystemIdentity({ id: 'com.aura.settings' }, SYS), null, 'missing: null, not root');
  assert.equal(declaredSystemIdentity({ id: 'com.aura.settings', systemIdentity: { runAs: 'user' } }, SYS), null);
  assert.equal(newInstallationRunAs('system'), undefined, 'no implicit root for a built-in app');
  assert.equal(newInstallationRunAs('system', 'root'), 'root');
  assert.equal(newInstallationRunAs('system', 'app'), 'app');
  assert.equal(newInstallationRunAs('user', 'root'), 'app', 'a declaration never reaches another scope');
});

test('schema: systemIdentity is strict (runAs root|app, a reason, no other key)', () => {
  assert.equal(SystemIdentitySchema.safeParse(DECL).success, true);
  assert.equal(SystemIdentitySchema.safeParse({ runAs: 'app', reason: 'x' }).success, true);
  for (const bad of [{ runAs: 'root' }, { runAs: 'user', reason: 'x' }, { runAs: 'root', reason: ' ' }, { ...DECL, privileged: true }, { runAs: 'root', reason: 'x'.repeat(301) }, null, []]) {
    assert.equal(SystemIdentitySchema.safeParse(bad).success, false, JSON.stringify(bad));
    assert.equal(isSystemIdentityDeclaration(bad), false, `the leaf rule matches the schema: ${JSON.stringify(bad)}`);
  }
  assert.equal(isSystemIdentityDeclaration(DECL), true);
  const parsed = AppManifestSchema.safeParse({ id: 'com.aura.settings', name: 'S', version: '1.0.0', systemIdentity: DECL });
  assert.equal(parsed.success, true);
  assert.deepEqual(parsed.data.systemIdentity, DECL);
});

test('every shipped built-in system app declares its identity explicitly (root today: preserved for the alpha)', () => {
  const apps = readdirSync(join(REPO, 'apps')).filter((d) => d.startsWith('com.aura.'));
  assert.ok(apps.length >= 11);
  for (const id of apps) {
    const file = join(REPO, 'apps', id, 'app.manifest.json');
    const m = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(SystemIdentitySchema.safeParse(m.systemIdentity).success, true, `${id} declares a valid systemIdentity`);
    assert.equal(systemIdentityAt(file), 'root', `${id}: root, as recorded since 5-apps (owner: preserve current identities)`);
  }
  const tmp = mkdtempSync(join(tmpdir(), 'aura-sysid-'));
  writeFileSync(join(tmp, 'm.json'), JSON.stringify({ id: 'x', systemIdentity: { runAs: 'root' } }));
  assert.equal(systemIdentityAt(join(tmp, 'm.json')), null, 'an invalid declaration is none');
  assert.equal(systemIdentityAt(join(tmp, 'absent.json')), null);
});

test('AppRegistry: a user-scope shadow of a system app that declares systemIdentity is refused; the system copy stays', async () => {
  const { AppRegistry } = await import('../dist/catalog/AppRegistry.js');
  const root = mkdtempSync(join(tmpdir(), 'aura-sysid-reg-'));
  const scope = (id, priority) => ({ id, appsDir: join(root, id, 'apps'), dataDir: join(root, id, 'data'), immutable: id === 'system', priority });
  const scopes = [scope('system', 0), scope('global', 1), scope('user', 2)];
  const put = (s, id, m) => { mkdirSync(join(s.appsDir, id), { recursive: true }); writeFileSync(join(s.appsDir, id, 'app.manifest.json'), JSON.stringify({ id, name: id, version: '1.0.0', ...m })); };
  put(scopes[0], 'com.aura.sys', { systemIdentity: DECL });
  put(scopes[2], 'com.aura.sys', { systemIdentity: DECL, description: 'shadow' });
  put(scopes[1], 'org.global.app', { systemIdentity: { runAs: 'app', reason: 'x' } });
  put(scopes[2], 'org.user.app', {});
  const reg = new AppRegistry(scopes, {});
  const errors = [];
  const orig = console.error; console.error = (...a) => errors.push(a.map(String).join(' '));
  try { for (const s of scopes) await reg['scanScope'](s); } finally { console.error = orig; }
  assert.equal(reg.getById('com.aura.sys').scopeId, 'system', 'the shadow is not loaded');
  assert.equal(reg.getById('com.aura.sys').systemIdentity.runAs, 'root');
  assert.equal(reg.has('org.global.app'), false, 'a global install declaring it is refused');
  assert.equal(reg.has('org.user.app'), true);
  assert.ok(errors.some((e) => e.includes('system-identity-not-allowed')));
});

/** A record store like AppHostRegistry's sealExecution (CAS on exactly the decided identity; adopt only for system). */
function fakeRecords(store, port) {
  return {
    list: async () => [...store.values()],
    sealExecution: async (id, expect) => {
      const r = store.get(id);
      const sys = r.scope === 'system' && r.source?.kind === 'system';
      if (r.executionSeal || (expect.adopt ? r.runAs !== undefined || !sys : r.runAs !== expect.runAs)) return { ok: false, installation: r };
      const base = expect.adopt ? { ...r, runAs: expect.runAs } : r;
      const next = { ...base, executionSeal: port.seal(base) };
      store.set(id, next); port.committed(next);
      return { ok: true, installation: next };
    },
  };
}

test('migration: seals each system app\'s declaration once (journal + audit); legacy adopts it; missing/conflicting fail closed', async () => {
  const d = mkdtempSync(join(tmpdir(), 'aura-sysid-mig-'));
  const key = join(d, 'identity.key');
  const gens = join(d, 'installation-seals');
  const port = createExecutionSealPort(key, gens);
  const sys = (installationId, appId, o = {}) => [installationId, { installationId, appId, ...SYS, state: 'active', ...o }];
  const store = new Map([
    sys('s1', 'com.aura.settings', { runAs: 'root' }),
    sys('s2', 'com.aura.legacy'),                       // from before 5-apps: no runAs
    sys('s3', 'com.aura.counter', { runAs: 'app' }),     // the owner flipped it earlier
    sys('s4', 'com.aura.undeclared', { runAs: 'root' }),
    sys('s5', 'com.aura.conflict', { runAs: 'root' }),
    ['u1', { installationId: 'u1', appId: 'com.aura.settings', runAs: 'root', scope: 'user', source: { kind: 'oci' }, state: 'active' }],
  ]);
  const decl = { 'com.aura.settings': 'root', 'com.aura.legacy': 'root', 'com.aura.counter': 'root', 'com.aura.conflict': 'app' };
  const declared = (appId) => decl[appId] ?? null;
  const audited = [];
  const run = (extra = {}) => migrateExecutionSeals({
    identityKeyFile: key, generationsDir: gens, records: fakeRecords(store, port), port, declared,
    audit: async (r) => { audited.push([r.installationId, r.adopt ?? r.runAs]); }, ...extra,
  });
  const dry = await run({ dryRun: true });
  assert.ok(![...store.values()].some((r) => r.executionSeal), 'the report writes nothing');
  const rows = await run({ now: () => 1 });
  const by = Object.fromEntries(rows.map((r) => [r.installationId, r]));
  assert.deepEqual(dry.map((r) => [r.installationId, r.outcome]), rows.map((r) => [r.installationId, r.outcome]));
  assert.equal(by.s1.outcome, 'sealed-now');
  assert.equal(by.s1.declared, 'root');
  assert.equal(by.s2.outcome, 'sealed-now');
  assert.equal(by.s2.adopt, 'root');
  assert.equal(store.get('s2').runAs, 'root', 'the declared identity is written with the seal');
  assert.equal(by.s3.outcome, 'sealed-now', 'the recorded app identity is preserved (never raised to root by a declaration)');
  assert.equal(store.get('s3').runAs, 'app');
  assert.equal(by.s3.transition, 'identity-transition-required');
  assert.deepEqual([by.s4.outcome, by.s4.problem], ['refused', 'undeclared'], 'missing declaration: fail closed');
  assert.deepEqual([by.s5.outcome, by.s5.problem], ['refused', 'conflicting'], 'root -> app is never made silently');
  assert.equal(by.u1.declared, undefined, 'a user-scope copy never gets the declaration');
  assert.deepEqual([by.u1.outcome, by.u1.problem], ['refused', 'missing'], 'its unapproved root stays ambiguous');
  for (const id of ['s1', 's2', 's3']) assert.equal(port.verify(store.get(id)).ok, true, id);
  for (const id of ['s4', 's5', 'u1']) assert.equal(port.verify(store.get(id)).ok, false, id);
  assert.deepEqual(audited, [['s1', 'root'], ['s2', 'root'], ['s3', 'app']]);
  const journal = JSON.parse(readFileSync(join(gens, 'migration-1.json'), 'utf8'));
  assert.deepEqual(journal.map((r) => r.installationId), ['s1', 's2', 's3'], 'the originals, before the write');
  assert.equal(journal.find((r) => r.installationId === 's2').runAs, undefined);

  // Idempotent: the next boot keeps every seal and writes nothing more.
  const seals = Object.fromEntries([...store].map(([id, r]) => [id, JSON.stringify(r.executionSeal ?? null)]));
  audited.length = 0;
  const again = await run({ now: () => 2 });
  assert.deepEqual(again.filter((r) => r.outcome === 'kept').map((r) => r.installationId), ['s1', 's2', 's3']);
  assert.deepEqual(audited, []);

  // A later release declares another identity: the seal is never overwritten; reported identity-transition-required.
  decl['com.aura.settings'] = 'app';
  const later = await run({ now: () => 3 });
  const s1 = later.find((r) => r.installationId === 's1');
  assert.deepEqual([s1.outcome, s1.runAs, s1.declared, s1.transition], ['kept', 'root', 'app', 'identity-transition-required']);
  assert.equal(store.get('s1').runAs, 'root');
  for (const [id, r] of store) assert.equal(JSON.stringify(r.executionSeal ?? null), seals[id], `${id}: seal unchanged`);
  assert.equal(port.verify(store.get('s1')).ok, true, 'it keeps starting with its sealed identity');
  // A release that drops the declaration does not unseal it either.
  delete decl['com.aura.legacy'];
  const dropped = (await run({ now: () => 4 })).find((r) => r.installationId === 's2');
  assert.deepEqual([dropped.outcome, dropped.transition], ['kept', 'identity-transition-required']);
});

test('the refusal of an undeclared or conflicting built-in app names the owner\'s run-as, never a root default', () => {
  for (const p of ['undeclared', 'conflicting']) {
    const r = executionSealRefusal('com.aura.x', p);
    assert.equal(r.error, 'app-identity-unsealed');
    assert.match(r.message, /never runs as root by default/);
    assert.match(r.hint, /aura admin apps run-as com\.aura\.x/);
  }
});
