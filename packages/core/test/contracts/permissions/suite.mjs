// The `permissions` contract suite (Phase 8 C, D97 A4; plan §3.5), run over
// fakes only. Two halves of one contract:
//
//   the manifest gate    `PermissionManager.hasPermission(source, permission)`
//                        (permissions/): `system` always; a declared permission
//                        a declaration decides; everything else is denied and
//                        logged: an unknown name (declared or not), an
//                        undeclared one, a grant-bearing one (D9 batch K: no
//                        MVP auto-grant)
//   the owner's grants   `GrantStore` (auth/GrantStore.ts, the state and the
//                        `permissions:changed` event of permissions): grant,
//                        revoke, get, listFor, listAll, revokeAll,
//                        revokeAppScope, the two one-time migrations
//
//   runPermissionsContract(factory, fakes, { gaps })
//     fakes()          fresh ports per case: { kv, clock: { now(), advance(ms) },
//                        catalog: { set(appId, manifest|undefined), getById(appId) } }
//     factory(ports)   { gate: { hasPermission(source, permission) },
//                        enforced: string[] (ENFORCED_PERMISSIONS),
//                        grants: GrantStore,
//                        onEvent(listener) → off  (the `permissions:changed` sink) }
//
// Errors: GrantError with an HTTP-like `status` (400 invalid, 409 an app grant
// with no installation). Events: `permissions:changed` once per effective
// change ({ subjectKind, subjectId, permission, change }); none for an
// unchanged re-grant, a revoke of nothing, or a migration. State: only
// `grant:*` keys.

import assert from 'node:assert/strict';
import { assertPlain, caseFactory, failure, isolationGuard, keysOutside } from '../harness.mjs';

const APP = { kind: 'app', id: 'com.example.notes' };
const KEY = { kind: 'apiKey', id: 'key-1' };
const USER = { kind: 'user', id: 'alice' };
const BY = { kind: 'user', userId: 'default', session: 'abc' };
const OS = { kind: 'os' };
const INST = 'inst-notes-1';
const PRIV = 'notifications.popup';

const manifest = (id, permissions = []) => ({ id, name: id, version: '1.0.0', permissions });

export function runPermissionsContract(factory, fakes, { gaps = {} } = {}) {
  const guard = isolationGuard('permissions');
  const contractCase = caseFactory('permissions', gaps);
  const setup = () => {
    const ports = fakes();
    const impl = factory(ports);
    const events = [];
    const off = impl.onEvent((ev) => events.push(ev));
    return { ports, ...impl, events, off };
  };
  const quiet = async (fn) => {
    const warn = console.warn;
    console.warn = () => {};
    try { return await fn(); } finally { console.warn = warn; }
  };

  // ── the manifest gate ─────────────────────────────────────────────────────

  contractCase('gate-system', 'gate: `system` (shell-internal) is always allowed, enforced permissions too', () => {
    const { gate, enforced, off } = setup();
    for (const p of [...enforced, 'anything.at.all']) assert.equal(gate.hasPermission('system', p), true, p);
    off();
  });

  contractCase('gate-declared', 'gate: a permission the app declares is allowed when a declaration decides it', async () => {
    const { gate, ports, off } = setup();
    ports.catalog.set('com.example.a', manifest('com.example.a', ['apps.mount', 'storage.read', 'data:com.example.p:notes.read']));
    assert.equal(gate.hasPermission('com.example.a', 'apps.mount'), true);
    assert.equal(gate.hasPermission('com.example.a', 'storage.read'), true);
    assert.equal(gate.hasPermission('com.example.a', 'data:com.example.p:notes.read'), true, 'a declared family member');
    off();
  });

  contractCase('gate-enforced', 'gate: every ENFORCED permission is denied when undeclared, also for an unknown app', async () => {
    const { gate, enforced, ports, off } = setup();
    ports.catalog.set('com.example.a', manifest('com.example.a', ['user.confirm']));
    assert.ok(enforced.includes('apps.mount') && enforced.length >= 10, 'the enforced set is non-trivial');
    await quiet(() => {
      for (const p of enforced.filter((x) => x !== 'user.confirm')) assert.equal(gate.hasPermission('com.example.a', p), false, p);
      assert.equal(gate.hasPermission('com.example.unknown', 'apps.mount'), false, 'no manifest, no permission');
    });
    off();
  });

  contractCase('gate-unknown', 'gate: an unknown permission is denied, declared or not, and logged as one structured D105 refusal', async () => {
    const { gate, ports, off } = setup();
    ports.catalog.set('com.example.a', manifest('com.example.a', ['custom.thing']));
    const warned = [];
    const warn = console.warn;
    console.warn = (...a) => warned.push(a.join(' '));
    try {
      assert.equal(gate.hasPermission('com.example.a', 'custom.thing'), false, 'declared, unknown');
      assert.equal(gate.hasPermission('com.example.a', 'some.unenforced'), false, 'undeclared, unknown');
      assert.equal(gate.hasPermission('com.example.a', 'apps.mounts'), false, 'a near miss');
    } finally { console.warn = warn; }
    assert.equal(warned.length, 3, 'each refusal is logged once');
    const body = JSON.parse(warned[2].replace(/^\[Permission\] DENY /, ''));
    assert.equal(body.error, 'access-denied');
    assert.equal(body.category, 'not-grantable');
    assert.equal(body.permission, 'apps.mounts');
    assert.deepEqual(body.suggest, ['apps.mount']);
    off();
  });

  contractCase('gate-no-auto-grant', 'gate: a defined permission the app does not declare is denied (no MVP auto-grant)', async () => {
    const { gate, ports, off } = setup();
    ports.catalog.set('com.example.a', manifest('com.example.a'));
    await quiet(() => {
      for (const p of ['storage.read', 'storage.write', 'network.internet', 'network.local', 'system.clipboard', 'system.overlay', 'system.theme.broadcast', 'ipc.broadcast']) {
        assert.equal(gate.hasPermission('com.example.a', p), false, p);
      }
    });
    off();
  });

  contractCase('gate-grant-bearing', 'gate: a declaration never decides a grant-bearing permission (it only requests it)', async () => {
    const { gate, ports, off } = setup();
    ports.catalog.set('com.example.a', manifest('com.example.a', ['notifications.popup', 'terminal.embed', 'apps.view', 'context.read:GH_TOKEN', 'system.kv.os.theme.write']));
    await quiet(() => {
      for (const p of ['notifications.popup', 'terminal.embed', 'apps.view', 'context.read:GH_TOKEN', 'system.kv.os.theme.write', 'app.use:inst-1']) {
        assert.equal(gate.hasPermission('com.example.a', p), false, p);
      }
    });
    off();
  });

  contractCase('gate-live', 'gate: reads the catalog on every check (a manifest change counts at once, no cache)', async () => {
    const { gate, ports, off } = setup();
    ports.catalog.set('com.example.a', manifest('com.example.a'));
    await quiet(() => assert.equal(gate.hasPermission('com.example.a', 'apps.mount'), false));
    ports.catalog.set('com.example.a', manifest('com.example.a', ['apps.mount']));
    assert.equal(gate.hasPermission('com.example.a', 'apps.mount'), true);
    ports.catalog.set('com.example.a', undefined);
    await quiet(() => assert.equal(gate.hasPermission('com.example.a', 'apps.mount'), false));
    off();
  });

  // ── the owner's grants ────────────────────────────────────────────────────

  contractCase('grant', 'grant: an app\'s privileged permission, pinned to its installation; one `granted` event', async () => {
    const { grants, events, ports, off } = setup();
    const { record, changed } = await grants.grant(APP, PRIV, { by: BY, appScope: 'user', installationId: INST });
    assert.equal(changed, true);
    assert.deepEqual(record, { subject: APP, permission: PRIV, scope: OS, appScope: 'user', installationId: INST, grantedAt: ports.clock.now(), grantedBy: BY });
    assertPlain(record, 'the grant record');
    assert.deepEqual(await grants.get(APP, PRIV), record);
    assert.deepEqual(await grants.listFor(APP), [record]);
    assert.deepEqual(await grants.listAll(), [record]);
    assert.deepEqual(events, [{ subjectKind: 'app', subjectId: APP.id, permission: PRIV, change: 'granted' }]);
    off();
  });

  contractCase('grant-idempotent', 'grant is idempotent: the same grant again is unchanged and emits nothing; a new installation is a change', async () => {
    const { grants, events, ports, off } = setup();
    await grants.grant(APP, PRIV, { by: BY, appScope: 'user', installationId: INST });
    ports.clock.advance(1000);
    const again = await grants.grant(APP, PRIV, { by: { kind: 'operator' }, appScope: 'user', installationId: INST });
    assert.equal(again.changed, false);
    assert.equal(events.length, 1, 'no event for an unchanged grant');
    assert.equal((await grants.listFor(APP)).length, 1);
    const moved = await grants.grant(APP, PRIV, { by: BY, appScope: 'user', installationId: 'inst-notes-2' });
    assert.equal(moved.changed, true);
    assert.equal(events.length, 2);
    assert.equal((await grants.get(APP, PRIV)).installationId, 'inst-notes-2');
    off();
  });

  contractCase('revoke', 'revoke: returns the removed record and emits one `revoked`; revoking nothing is null and silent', async () => {
    const { grants, events, ports, off } = setup();
    const { record } = await grants.grant(APP, PRIV, { by: BY, installationId: INST });
    const removed = await grants.revoke(APP, PRIV);
    assert.deepEqual(removed, record);
    assert.equal(await grants.get(APP, PRIV), null);
    assert.deepEqual(events.map((e) => e.change), ['granted', 'revoked']);
    assert.equal(await grants.revoke(APP, PRIV), null);
    assert.equal(events.length, 2, 'no event for revoking nothing');
    assert.deepEqual(ports.kv.peek.keys('grant:*'), [], 'the subject key and its index entry are gone');
    off();
  });

  contractCase('errors', 'refusals: GrantError 400 for what can\'t be granted or is mis-scoped, 409 for an app grant with no installation', async () => {
    const { grants, events, off } = setup();
    const status = async (fn) => {
      const err = await failure(fn);
      assert.equal(err.name, 'GrantError');
      return err.status;
    };
    assert.equal(await status(() => grants.grant(APP, 'apps.mount', { by: BY, installationId: INST })), 400, 'manifest permissions are not grantable');
    await quiet(async () => {
      assert.equal(await status(() => grants.grant(APP, 'whatever', { by: BY, installationId: INST })), 400, 'an unknown name');
      for (const near of ['notifications.popups', 'context.read:lower', 'system.kv.os..write', 'credential.read:', 'interface.use:Bad/x', 'home.private.sidecar:', 'apps.interact', 'terminal.agent.transcript.read']) {
        assert.equal(await status(() => grants.grant(APP, near, { by: BY, installationId: INST })), 400, `near miss / reserved / retired: ${near}`);
      }
    });
    assert.equal(await status(() => grants.grant(APP, PRIV, { by: BY })), 409, 'an app grant needs its installation');
    assert.equal(await status(() => grants.grant({ kind: 'app', id: '../x' }, PRIV, { by: BY, installationId: INST })), 400, 'invalid subject id');
    assert.equal(await status(() => grants.grant({ kind: 'robot', id: 'r' }, PRIV, { by: BY })), 400, 'unknown subject kind');
    assert.equal(await status(() => grants.grant(KEY, PRIV, { by: BY, installationId: INST })), 400, 'only an app grant is pinned');
    assert.equal(await status(() => grants.grant(USER, PRIV, { by: BY })), 400, 'a user holds only app.use/app.jump');
    assert.equal(await status(() => grants.grant(APP, 'app.use:inst-1', { by: BY, installationId: INST })), 400, 'app.use is a user\'s');
    assert.equal(await status(() => grants.grant(APP, 'credential.read:GH_TOKEN', { by: BY, installationId: INST })), 400, 'credential.read is per user, never OS-wide');
    assert.equal(await status(() => grants.grant(APP, PRIV, { by: BY, installationId: INST, scope: { kind: 'terminal-session', id: 'com.example.t-1#a' } })), 400,
      'only terminal.embed can be session-scoped');
    assert.equal(await status(() => grants.grant(APP, 'notifications.read', { by: BY, installationId: INST })), 400, 'notifications.read needs a read scope');
    assert.equal(await status(() => grants.revoke(APP, 'apps.mount')), 400);
    assert.deepEqual(events, [], 'a refusal emits nothing');
    assert.deepEqual(await grants.listAll(), [], 'and stores nothing');
    off();
  });

  contractCase('scoped-grants', 'scoped grants: a user\'s app.use (OS-wide, unpinned), an app\'s credential.read for one user, notifications.read with its read scope', async () => {
    const { grants, off } = setup();
    const use = await grants.grant(USER, 'app.use:inst-1', { by: BY });
    assert.equal('installationId' in use.record, false);
    const cred = await grants.grant(APP, 'credential.read:GH_TOKEN', { by: BY, installationId: INST, scope: { kind: 'user', id: 'alice' } });
    assert.deepEqual(cred.record.scope, { kind: 'user', id: 'alice' });
    assert.equal(await grants.get(APP, 'credential.read:GH_TOKEN'), null, 'not OS-wide');
    assert.deepEqual(await grants.get(APP, 'credential.read:GH_TOKEN', { kind: 'user', id: 'alice' }), cred.record);
    const read = await grants.grant(APP, 'notifications.read', { by: BY, installationId: INST, read: { scope: 'app:com.example.x' } });
    assert.deepEqual(read.record.read, { scope: { apps: ['com.example.x'] }, includeSecret: false });
    off();
  });

  contractCase('alias', 'a deprecated permission name is the current one: stored, read and revoked as `notifications.systemModal`', async () => {
    const { grants, events, off } = setup();
    const { record } = await grants.grant(APP, 'notifications.desktopModal', { by: BY, installationId: INST });
    assert.equal(record.permission, 'notifications.systemModal');
    assert.deepEqual(await grants.get(APP, 'notifications.desktopModal'), record);
    assert.deepEqual(await grants.get(APP, 'notifications.systemModal'), record);
    assert.equal(events[0].permission, 'notifications.systemModal');
    assert.deepEqual(await grants.revoke(APP, 'notifications.desktopModal'), record);
    off();
  });

  contractCase('narrower', 'revoking an OS-wide terminal.embed also drops its per-session grants (one `revoked`)', async () => {
    const { grants, events, off } = setup();
    await grants.grant(APP, 'terminal.embed', { by: BY, installationId: INST });
    const session = { kind: 'terminal-session', id: 'com.example.term-1#tab1' };
    await grants.grant(APP, 'terminal.embed', { by: BY, installationId: INST, scope: session, binding: 'life1' });
    assert.equal((await grants.listFor(APP)).length, 2);
    events.length = 0;
    await grants.revoke(APP, 'terminal.embed');
    assert.deepEqual(await grants.listFor(APP), [], 'nothing outlives the owner\'s answer');
    assert.equal(await grants.get(APP, 'terminal.embed', session), null);
    assert.equal(events.filter((e) => e.change === 'revoked').length, 1);
    off();
  });

  contractCase('revoke-scopes', 'revokeScopes: drops the matching narrower grants of every subject, one `revoked` each', async () => {
    const { grants, events, off } = setup();
    const other = { kind: 'app', id: 'com.example.other' };
    for (const [subject, id] of [[APP, 'com.example.term-1#a'], [other, 'com.example.term-1#b'], [APP, 'com.example.term-2#c']]) {
      await grants.grant(subject, 'terminal.embed', { by: BY, installationId: INST, scope: { kind: 'terminal-session', id } });
    }
    events.length = 0;
    const n = await grants.revokeScopes('terminal.embed', (s) => s.id.startsWith('com.example.term-1#'));
    assert.equal(n, 2);
    assert.equal(events.length, 2);
    assert.equal((await grants.listAll()).length, 1);
    off();
  });

  contractCase('revoke-all', 'revokeAll and revokeAppScope: drop a subject\'s grants (each one `revoked`), another scope\'s pinned grants stay', async () => {
    const { grants, events, off } = setup();
    await grants.grant(APP, PRIV, { by: BY, appScope: 'user', installationId: INST });
    await grants.grant(APP, 'notifications.locked', { by: BY, appScope: 'global', installationId: INST });
    await grants.grant(KEY, 'notifications.locked', { by: BY });
    events.length = 0;
    const dropped = await grants.revokeAppScope(APP.id, 'user');
    assert.deepEqual(dropped.map((g) => g.permission), [PRIV]);
    assert.deepEqual((await grants.listFor(APP)).map((g) => g.permission), ['notifications.locked']);
    assert.equal(await grants.revokeAll(KEY), 1);
    assert.equal(events.length, 2);
    assert.deepEqual((await grants.listAll()).map((g) => g.subject.id), [APP.id]);
    off();
  });

  contractCase('migrations', 'the one-time migrations are idempotent and emit nothing (legacy names, installation pinning)', async () => {
    const { grants, events, ports, off } = setup();
    const legacy = { subject: APP, permission: 'notifications.desktopModal', scope: OS, appScope: 'user', grantedAt: 1, grantedBy: BY };
    ports.kv.seed((s) => {
      s.hset(`grant:app:${APP.id}`, 'os|notifications.desktopModal', JSON.stringify(legacy));
      s.sadd('grant:idx', `grant:app:${APP.id}`);
    });
    const m1 = await grants.migrateLegacy();
    assert.deepEqual(m1, [{ subject: APP, from: 'notifications.desktopModal', to: 'notifications.systemModal' }]);
    assert.deepEqual(await grants.migrateLegacy(), []);
    const asked = [];
    const a1 = await grants.attachInstallations(async (appId, appScope) => { asked.push([appId, appScope]); return INST; });
    assert.equal(a1.length, 1);
    assert.equal(a1[0].installationId, INST);
    assert.deepEqual(asked, [[APP.id, 'user']]);
    assert.deepEqual(await grants.attachInstallations(async () => 'never'), [], 'a pinned grant is never re-pinned');
    assert.equal((await grants.get(APP, 'notifications.systemModal')).installationId, INST);
    assert.deepEqual(events, []);
    off();
  });

  contractCase('ownership', 'state ownership: writes only `grant:*`, leaves foreign keys alone; a second store over the same port sees the grants', async () => {
    const { grants, ports, off } = setup();
    ports.kv.seed((s) => { s.set('grants', 'foreign'); s.hset('other:hash', 'f', 'v'); });
    await grants.grant(APP, PRIV, { by: BY, installationId: INST });
    await grants.grant(KEY, 'notifications.locked', { by: BY });
    await grants.revoke(KEY, 'notifications.locked');
    assert.deepEqual(keysOutside(ports.kv, ['grant:']), []);
    assert.equal(ports.kv.peek.get('grants'), 'foreign');
    assert.deepEqual(ports.kv.peek.hgetall('other:hash'), { f: 'v' });
    const second = factory(ports).grants;
    assert.deepEqual(await second.listAll(), await grants.listAll());
    off();
  });

  guard.finish();
}
