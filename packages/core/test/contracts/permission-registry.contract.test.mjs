// D9 batch K (ARCH-REVIEW B5, D129, D117): the canonical permission registry
// (capabilities/permissionDefinitions.ts) and the end of the MVP auto-grant.
//
//   1. Parity: every list and family that existed before (frozen below,
//      verbatim from R4 RC9 1125c48b) derives from the registry unchanged,
//      and every privilege class is the same.
//   2. Decision parity: for every name of a corpus (every built-in, family
//      members, near misses, aliases, retired, reserved and unknown names)
//      and every scenario (declared or not, granted or not), the new gate
//      and Authorizer decide as before EXCEPT the enumerated, intended
//      changes, and every change is allow → deny (never the other way).
//   3. Negative tests on every path: unknown, near-miss family, undeclared,
//      grant-bearing via the gate, a grant of an unknown name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../dist/index.js';
import * as reg from '../../dist/capabilities/permissionDefinitions.js';
import { PermissionManager, ENFORCED_PERMISSIONS } from '../../dist/permissions/index.js';
import { Authorizer } from '../../dist/auth/Authorizer.js';
import { GrantStore, GrantError, GRANTABLE_PERMISSIONS, LEGACY_PERMISSION_ALIASES, RETIRED_PERMISSIONS, canonicalPermission } from '../../dist/auth/GrantStore.js';
import { isHighRiskPermission, isPrivilegedPermission, INSTALL_RISK_PERMISSIONS, PRIVILEGED_PERMISSIONS } from '../../dist/auth/privileged.js';
import { APP_ACCESS_PERMISSIONS, RESERVED_APP_ACCESS_PERMISSIONS } from '../../dist/auth/appAccess.js';
import { memoryKv } from './fakes/memory-kv.mjs';

// ── the lists before (R4 RC9 1125c48b, verbatim) ─────────────────────────────

const OLD = {
  BUILTIN: ['storage.read', 'storage.write', 'network.internet', 'network.local', 'system.notifications', 'notifications.locked',
    'notifications.popup', 'notifications.read', 'notifications.systemModal', 'notifications.desktopModal', 'terminal.embed',
    'terminal.sessions.list', 'terminal.screen.read', 'terminal.sessions.input', 'terminal.fs.read', 'terminal.fs.write',
    'terminal.fs.move', 'terminal.fs.delete', 'user.confirm', 'credentials.request', 'system.clipboard', 'system.overlay',
    'system.theme.broadcast', 'ipc.broadcast', 'apps.mount', 'apps.port', 'apps.view', 'apps.embed', 'sidecars.spawn',
    'sidecars.anyImage', 'sidecars.privileged', 'sidecars.mounts', 'sidecars.tools', 'sidecars.manageAll'],
  MANIFEST_FAMILIES: [
    /^data:[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+:[A-Za-z0-9._-]+$/,
    /^context\.read:[A-Z_][A-Z0-9_]{0,127}$/,
    /^credential\.read:[A-Z_][A-Z0-9_]{0,63}$/,
    /^system\.kv\.os\.[A-Za-z0-9_-]{1,128}\.write$/,
  ],
  ENFORCED: ['apps.mount', 'apps.port', 'sidecars.spawn', 'sidecars.anyImage', 'sidecars.privileged', 'sidecars.mounts', 'sidecars.tools',
    'sidecars.manageAll', 'system.notifications', 'notifications.locked', 'notifications.popup', 'notifications.read',
    'notifications.systemModal', 'notifications.desktopModal', 'terminal.embed', 'terminal.sessions.list', 'terminal.screen.read',
    'terminal.sessions.input', 'terminal.fs.read', 'terminal.fs.write', 'terminal.fs.move', 'terminal.fs.delete', 'user.confirm',
    'credentials.request', 'apps.view', 'apps.embed'],
  PRIVILEGED: ['notifications.locked', 'notifications.popup', 'notifications.read', 'notifications.systemModal', 'terminal.embed',
    'terminal.sessions.list', 'terminal.screen.read', 'terminal.sessions.input', 'terminal.fs.read', 'terminal.fs.write',
    'terminal.fs.move', 'terminal.fs.delete'],
  APP_ACCESS: ['apps.view', 'apps.embed'],
  RESERVED_APP_ACCESS: ['apps.interact'],
  INSTALL_RISK: ['sidecars.privileged', 'sidecars.anyImage', 'apps.mount', 'sidecars.mounts', 'apps.port'],
  RE: {
    KV_OS_WRITE_PERMISSION_RE: '^system\\.kv\\.os\\.[A-Za-z0-9_-]{1,128}\\.write$',
    CREDENTIAL_READ_PERMISSION_RE: '^credential\\.read:[A-Z_][A-Z0-9_]{0,63}$',
    HOME_PRIVATE_PERMISSION_RE: '^home\\.private(\\.sidecar:[a-z][a-z0-9-]{0,47})?$',
    CONTEXT_READ_PERMISSION_RE: '^context\\.read:[A-Z_][A-Z0-9_]{0,127}$',
    HOME_INHERIT_SIDECAR_PERMISSION_RE: '^home\\.inherit\\.sidecar:[a-z][a-z0-9-]{0,47}$',
    CONTEXT_KEY_GRANT_PERMISSION_RE: '^context\\.key:(?:[A-Z_][A-Z0-9_]{0,127}|[A-Z][A-Z0-9_]{1,62}_\\*)$',
    INTERFACE_USE_PERMISSION_RE: '^interface\\.use:([a-z][a-z0-9]*(?:\\.[a-z][a-z0-9]*)+)\\/([a-z][a-z0-9-]{0,127})$',
    USER_APP_PERMISSION_RE: '^app\\.(use|jump):[A-Za-z0-9][A-Za-z0-9._-]{0,127}$',
  },
  ALIASES: { 'notifications.desktopModal': 'notifications.systemModal' },
  RETIRED: ['terminal.agent.transcript.read'],
  RESERVED_NS: ['system.provider.'],
};
const OLD_RE = Object.fromEntries(Object.entries(OLD.RE).map(([k, v]) => [k, new RegExp(v)]));
const oldKnown = (p) => OLD.BUILTIN.includes(p) || OLD.MANIFEST_FAMILIES.some((re) => re.test(p));
const oldPrivileged = (p) => OLD.PRIVILEGED.includes(p) || OLD.APP_ACCESS.includes(p)
  || ['KV_OS_WRITE_PERMISSION_RE', 'CREDENTIAL_READ_PERMISSION_RE', 'CONTEXT_READ_PERMISSION_RE', 'HOME_PRIVATE_PERMISSION_RE',
    'HOME_INHERIT_SIDECAR_PERMISSION_RE', 'CONTEXT_KEY_GRANT_PERMISSION_RE', 'INTERFACE_USE_PERMISSION_RE'].some((k) => OLD_RE[k].test(p));
const oldInstallRisk = (p) => OLD.INSTALL_RISK.includes(p) || ['terminal.', 'notifications.', 'system.kv.os.'].some((x) => p.startsWith(x));
const oldHighRisk = (p) => oldInstallRisk(p) || oldPrivileged(p);
/** The old PermissionManager.hasPermission (non-system). */
const oldGate = (declared, p) => (declared.includes(p) ? true : !OLD.ENFORCED.includes(p));
/** The old Authorizer.authorize for an instance principal of a known app (allow only). */
const oldAuthorize = (declared, p, granted) => {
  if (p.startsWith('admin.')) return false;
  if (OLD_RE.USER_APP_PERMISSION_RE.test(p)) return granted;  // the user's grant (instance acting for that user)
  const legacy = declared.find((x) => x !== p && (OLD.ALIASES[x] ?? x) === p);
  const has = declared.includes(p) || !!legacy;
  if (oldPrivileged(p)) return has && granted;
  if (has) return true;
  return !OLD.ENFORCED.includes(p);
};

// ── the corpus ───────────────────────────────────────────────────────────────

const FAMILY_MEMBERS = ['data:com.example.notes:notes.read', 'context.read:GH_TOKEN', 'credential.read:GITHUB_TOKEN', 'system.kv.os.theme.write',
  'home.private', 'home.private.sidecar:worker', 'home.inherit.sidecar:db', 'context.key:API_KEY', 'context.key:OPENAI_*',
  'interface.use:com.aura.aurashelld/shell', 'app.use:inst-1', 'app.jump:inst-1'];
const NEAR_MISSES = ['apps.mounts', 'storage', 'user.confrim', 'notifications.popups', 'terminal.fs.exec', 'data:bad', 'data:Com.x:y',
  'context.read:lower', 'credential.read:', 'system.kv.os..write', 'system.kv.os.theme.read', 'home.private.sidecar:', 'home.privat',
  'context.key:*', 'context.key:A_*', 'interface.use:Bad/x', 'interface.use:com.x', 'app.use:', 'app.run:inst-1', 'sidecars.*', 'apps.*'];
const UNKNOWN = ['custom.thing', 'some.unenforced', 'anything.at.all', 'com.example.custom', 'system.provider.registry', 'apps.interact',
  'terminal.agent.transcript.read', ''];
const CORPUS = [...OLD.BUILTIN, ...FAMILY_MEMBERS, ...NEAR_MISSES, ...UNKNOWN];

const quiet = async (fn) => {
  const warn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
};

// ── 1. list and class parity ─────────────────────────────────────────────────

test('parity: every list that existed before derives from the registry unchanged (order kept where it was observable)', () => {
  assert.deepEqual([...reg.BUILTIN_PERMISSIONS], OLD.BUILTIN, 'BUILTIN_PERMISSIONS (manifest)');
  assert.deepEqual([...PRIVILEGED_PERMISSIONS], OLD.PRIVILEGED, 'PRIVILEGED_PERMISSIONS (GrantStore)');
  assert.deepEqual([...APP_ACCESS_PERMISSIONS], OLD.APP_ACCESS, 'APP_ACCESS_PERMISSIONS');
  assert.deepEqual([...RESERVED_APP_ACCESS_PERMISSIONS], OLD.RESERVED_APP_ACCESS);
  assert.deepEqual([...GRANTABLE_PERMISSIONS], [...OLD.PRIVILEGED, ...OLD.APP_ACCESS], 'GRANTABLE_PERMISSIONS');
  assert.deepEqual([...INSTALL_RISK_PERMISSIONS].sort(), [...OLD.INSTALL_RISK].sort(), 'INSTALL_RISK_PERMISSIONS (as a set)');
  assert.deepEqual({ ...LEGACY_PERMISSION_ALIASES }, OLD.ALIASES);
  assert.deepEqual(Object.keys(RETIRED_PERMISSIONS), OLD.RETIRED);
  assert.deepEqual([...reg.RESERVED_PERMISSION_NAMESPACES], OLD.RESERVED_NS);
  for (const [name, src] of Object.entries(OLD.RE)) assert.equal(reg[name].source, src, `${name} pattern unchanged`);
  const famNames = reg.PERMISSION_FAMILY_DEFINITIONS.map((f) => f.name);
  assert.equal(new Set(famNames).size, famNames.length, 'family names are unique');
  for (const f of reg.PERMISSION_FAMILY_DEFINITIONS) assert.equal(reg[f.name], f.pattern, `${f.name} is the exported constant`);
  // The manifest families: exactly the declarable ones, same patterns.
  assert.deepEqual(reg.PERMISSION_FAMILY_DEFINITIONS.filter((f) => f.declarable).map((f) => f.pattern.source).sort(),
    OLD.MANIFEST_FAMILIES.map((r) => r.source).sort());
});

test('parity: ENFORCED_PERMISSIONS keeps every old name; the only additions are the 8 formerly auto-granted built-ins', () => {
  for (const p of OLD.ENFORCED) assert.ok(ENFORCED_PERMISSIONS.includes(p), p);
  const added = ENFORCED_PERMISSIONS.filter((p) => !OLD.ENFORCED.includes(p)).sort();
  assert.deepEqual(added, ['ipc.broadcast', 'network.internet', 'network.local', 'storage.read', 'storage.write', 'system.clipboard',
    'system.overlay', 'system.theme.broadcast']);
});

test('parity: isKnownPermission, isPrivilegedPermission and isHighRiskPermission answer as before for the whole corpus', () => {
  const rows = [];
  for (const p of CORPUS) {
    assert.equal(reg.isKnownPermission(p), oldKnown(p), `isKnownPermission(${p})`);
    assert.equal(isPrivilegedPermission(p), oldPrivileged(p), `isPrivilegedPermission(${p})`);
    assert.equal(isHighRiskPermission(p), oldHighRisk(p), `isHighRiskPermission(${p})`);
    rows.push(p);
  }
  console.log(`[parity] ${rows.length} names: isKnownPermission / isPrivilegedPermission / isHighRiskPermission identical`);
});

test('every class is the one its old lists imply; every definition has docs', () => {
  const expect = (p) => {
    if (OLD.APP_ACCESS.includes(p)) return 'app-access';
    if (OLD.PRIVILEGED.includes(p) || OLD.ALIASES[p]) return 'privileged';
    if (OLD.INSTALL_RISK.includes(p)) return 'install-approved';
    return 'declared';
  };
  for (const p of OLD.BUILTIN) assert.equal(reg.permissionClass(p), expect(p), p);
  const famClass = Object.fromEntries(reg.PERMISSION_FAMILY_DEFINITIONS.map((f) => [f.name, f.class]));
  assert.deepEqual(famClass, {
    DATA_PROVIDER_PERMISSION_RE: 'declared', CONTEXT_READ_PERMISSION_RE: 'privileged', CREDENTIAL_READ_PERMISSION_RE: 'privileged',
    KV_OS_WRITE_PERMISSION_RE: 'privileged', HOME_PRIVATE_PERMISSION_RE: 'owner-grant', HOME_INHERIT_SIDECAR_PERMISSION_RE: 'owner-grant',
    CONTEXT_KEY_GRANT_PERMISSION_RE: 'owner-grant', INTERFACE_USE_PERMISSION_RE: 'owner-grant', USER_APP_PERMISSION_RE: 'user-grant',
  });
  for (const d of [...reg.PERMISSION_DEFINITIONS, ...reg.PERMISSION_FAMILY_DEFINITIONS]) assert.ok(d.docs && d.docs.length > 10, d.id ?? d.name);
  for (const p of UNKNOWN) assert.equal(reg.permissionClass(p), null, `unknown: ${p}`);
});

// ── 2. decision parity ───────────────────────────────────────────────────────

/** The intended differences (allow → deny only), by why. */
function intended(p, scenario) {
  const known = reg.isDefinedPermission(canonicalPermission(p));
  if (!known) return 'unknown';
  if (scenario.startsWith('undeclared') && !OLD.ENFORCED.includes(p)) return 'auto-grant';
  if (scenario.startsWith('declared') && OLD.ALIASES[p]) return 'alias';
  return null;
}

test('decision parity: the manifest gate decides as before except the intended allow → deny changes', async () => {
  const counts = {};
  await quiet(async () => {
    for (const p of CORPUS) {
      for (const scenario of ['declared', 'undeclared']) {
        const declared = scenario === 'declared' ? [p] : [];
        const gate = new PermissionManager({ getById: () => ({ permissions: declared }) });
        const before = oldGate(declared, p);
        const after = gate.hasPermission('com.example.a', p);
        if (before === after) { counts.same = (counts.same ?? 0) + 1; continue; }
        assert.equal(before, true, `${p} ${scenario}: a change is never deny → allow`);
        // Besides the Authorizer's reasons, the gate no longer affirms a declared grant-bearing permission.
        const why = intended(p, scenario) ?? (scenario === 'declared' && !['declared', 'install-approved'].includes(reg.permissionClass(canonicalPermission(p))) ? 'grant-bearing' : null);
        assert.ok(why, `${p} ${scenario}: unexpected change ${before} → ${after}`);
        counts[why] = (counts[why] ?? 0) + 1;
      }
    }
  });
  console.log(`[parity] gate: ${JSON.stringify(counts)}`);
  assert.ok(counts.same > 0);
});

test('decision parity: the Authorizer decides as before for every name, declared or not, granted or not, except the intended changes', async () => {
  const counts = {};
  await quiet(async () => {
    for (const p of CORPUS) {
      for (const scenario of ['declared+granted', 'declared', 'undeclared+granted', 'undeclared']) {
        const declared = scenario.startsWith('declared') ? [p] : [];
        const granted = scenario.endsWith('+granted');
        const rec = { appScope: 'user', installationId: 'inst-1' };
        const authz = new Authorizer({
          grants: { get: async () => (granted ? rec : null) },
          declared: () => declared,
          appBinding: async () => ({ scope: 'user', installationId: 'inst-1' }),
        });
        const principal = { kind: 'instance', appId: 'com.example.a', instanceId: 'com.example.a-1', verification: 'verified', userId: 'alice' };
        const before = oldAuthorize(declared, p, granted);
        const after = (await authz.authorize(principal, p)).allow;
        if (before === after) { counts.same = (counts.same ?? 0) + 1; continue; }
        assert.equal(before, true, `${p} ${scenario}: a change is never deny → allow`);
        const why = intended(p, scenario);
        assert.ok(why, `${p} ${scenario}: unexpected change ${before} → ${after}`);
        counts[why] = (counts[why] ?? 0) + 1;
      }
    }
  });
  console.log(`[parity] authorizer: ${JSON.stringify(counts)}`);
});

// ── 3. negative tests on every path ──────────────────────────────────────────

const authzFor = (declared, granted = false) => new Authorizer({
  grants: { get: async () => (granted ? { appScope: 'user', installationId: 'inst-1' } : null) },
  declared: (id) => (id === 'com.example.a' ? declared : undefined),
  appBinding: async () => ({ scope: 'user', installationId: 'inst-1' }),
});
const INST = { kind: 'instance', appId: 'com.example.a', instanceId: 'com.example.a-1', verification: 'verified' };

test('negative: an unknown permission is denied for every principal kind (not-grantable) and logged as a structured D105 refusal', async () => {
  const warned = [];
  const warn = console.warn;
  console.warn = (...a) => warned.push(a.join(' '));
  try {
    const authz = authzFor(['custom.thing'], true);
    const principals = [
      INST,
      { kind: 'apiKey', keyId: 'k1', name: 'k', scopes: ['custom.thing'], verification: 'verified' },
      { kind: 'user', userId: 'alice', role: 'member', sessionId: 's', verification: 'verified' },
      { kind: 'anonymous', verification: 'unverified' },
    ];
    for (const pr of principals) {
      const d = await authz.authorize(pr, 'custom.thing');
      assert.equal(d.allow, false, pr.kind);
      assert.equal(d.missing, 'not-grantable', pr.kind);
    }
  } finally { console.warn = warn; }
  const lines = warned.filter((l) => l.startsWith('[Permission] DENY '));
  assert.equal(lines.length, 4);
  const body = JSON.parse(lines[0].slice('[Permission] DENY '.length));
  assert.equal(body.error, 'access-denied');
  assert.equal(body.reason, 'unknown-permission');
  assert.equal(body.category, 'not-grantable');
  assert.equal(body.permission, 'custom.thing');
  assert.equal(body.docs, '/docs/reference/permissions');
});

test('negative: near-miss family names are denied on the gate and by the Authorizer, even declared and granted', async () => {
  await quiet(async () => {
    for (const p of NEAR_MISSES) {
      assert.equal(new PermissionManager({ getById: () => ({ permissions: [p] }) }).hasPermission('com.example.a', p), false, p);
      assert.equal((await authzFor([p], true).authorize(INST, p)).allow, false, p);
    }
  });
});

test('negative: an undeclared but enforced permission is denied on both paths (missing: declaration)', async () => {
  await quiet(async () => {
    for (const p of ['apps.mount', 'sidecars.tools', 'storage.read', 'system.clipboard', 'ipc.broadcast', 'data:com.example.p:notes.read']) {
      assert.equal(new PermissionManager({ getById: () => ({ permissions: [] }) }).hasPermission('com.example.a', p), false, p);
      const d = await authzFor([]).authorize(INST, p);
      assert.equal(d.allow, false, p);
      assert.equal(d.missing, 'declaration', p);
    }
  });
});

test('negative: the deprecated alias is decided as its current name: declared and ungranted it is denied', async () => {
  await quiet(async () => {
    const d = await authzFor(['notifications.desktopModal']).authorize(INST, 'notifications.desktopModal');
    assert.equal(d.allow, false);
    assert.equal(d.missing, 'grant');
    assert.equal((await authzFor(['notifications.desktopModal'], true).authorize(INST, 'notifications.systemModal')).allow, true, 'the alias still requests it');
  });
});

test('negative: a grant of an unknown, near-miss, reserved or retired permission is refused at grant time (400) and stores nothing', async () => {
  let t = 1_800_000_000_000;
  const kv = memoryKv({ now: () => t });
  const grants = new GrantStore(() => kv, () => t);
  const by = { kind: 'operator' };
  await quiet(async () => {
    for (const p of [...UNKNOWN, ...NEAR_MISSES]) {
      for (const subject of [{ kind: 'app', id: 'com.example.a' }, { kind: 'apiKey', id: 'k1' }, { kind: 'user', id: 'alice' }]) {
        await assert.rejects(grants.grant(subject, p, { by, installationId: 'inst-1' }), (e) => e instanceof GrantError && e.status === 400, `${subject.kind} ${p}`);
      }
    }
    await assert.rejects(grants.grant({ kind: 'app', id: 'com.example.a' }, 'apps.mounts', { by, installationId: 'inst-1' }), /did you mean 'apps.mount'/);
  });
  assert.deepEqual(await grants.listAll(), []);
});

test('unknownPermissionError: the D105 body names no grant command; reserved and retired names say so', () => {
  const b = reg.unknownPermissionError('apps.interact', 'app com.x');
  assert.match(b.message, /reserved/);
  assert.doesNotMatch(JSON.stringify(b), /aura grant/);
  assert.match(reg.unknownPermissionError('terminal.agent.transcript.read').message, /retired/);
});
