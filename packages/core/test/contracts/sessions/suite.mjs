// The `sessions` contract suite (Phase 8 C, D97 A4; plan §3.5; D9 S3): the security invariants of
// an execution context (`ExecutionContexts.sessionContext` / `installationRunAs`, sessions/types.ts),
// run over fakes only.
//
//   runSessionsContract(factory, fakes, { gaps })
//     fakes()            fresh ports per case: { dataDir (an empty temp dir),
//                          users: { [userId]: { uid, gid, account, homePath } } (identity + users ports),
//                          caps: { container, ptrace } (RuntimeCapabilities of a namespace runtime and
//                          of a ptrace one: no sessionExec, no Private Home boundary) }
//     factory(ports, o)  { sessions, ctx(mode, caller) } for one app instance; o: { runAs, instRunAs,
//                          runtime ('container'|'ptrace'), appId, owner, grants ['<userId>:<installationId>'],
//                          seal, record, manifest }. The installation is 'inst-1', the app identity
//                          200001/200001, the instance `<appId>-1`.
//
// Contract (D74, D79, D82, D89, J.5, D69, D117 R4, D116 R-A):
//   - fail closed without isolation: a runtime without sessionExec refuses every mode
//     (`capability-missing`), no fallback;
//   - D74/D79: an `app` session enters the real app environment as the app identity with its App
//     Home; the user is only authorized;
//   - the uid drop: a `private`/`ephemeral` session runs as the user's own uid/gid with only its own
//     group, never the app's uid, never root, with no credential in its env;
//   - J.5: a root instance (or root installation) gets no private/ephemeral session;
//   - D82: a member needs app.jump for the installation, in every mode; D69: a session host
//     (Terminal) is entered only by its own user;
//   - D117 R4: an execution identity whose seal does not verify is refused (`app-identity-unsealed`).
// Errors: `HomeDeniedError` (`reason`), `RuntimeCapabilityError` (`code: capability-missing`), coded
// kernel errors. State: home directories under `<data>/aura/home` (the resolver's). Events: none.

import assert from 'node:assert/strict';
import { caseFactory, failure, isolationGuard } from '../harness.mjs';

const OWNER = { user: { userId: 'default', role: 'owner' } };
const BOB = { user: { userId: 'u-bob', role: 'member' } };
const APP_UID = 200001;

export function runSessionsContract(factory, fakes, { gaps = {} } = {}) {
  const guard = isolationGuard('sessions');
  const contractCase = caseFactory('sessions', gaps);
  const make = (o = {}) => factory(fakes(), o);
  const denied = async (p, reason) => {
    const err = await failure(() => p);
    assert.equal(err.name, 'HomeDeniedError', `${err.name}: ${err.message}`);
    assert.equal(err.reason, reason);
  };

  contractCase('fail-closed', 'fail closed without isolation: a runtime without sessionExec refuses every mode, no fallback', async () => {
    const m = make({ runtime: 'ptrace' });
    for (const mode of ['private', 'app', 'ephemeral']) {
      const err = await failure(() => m.ctx(mode, OWNER));
      assert.equal(err.code, 'capability-missing', `${mode}: ${err.message}`);
      assert.ok(err.missing.includes('sessionExec'), mode);
    }
  });

  contractCase('d74-app', 'D74/D79: an app session is the app identity with its App Home; the user is only authorized', async () => {
    const m = make();
    const c = await m.ctx('app', OWNER);
    assert.deepEqual([c.kind, c.uid, c.gid, c.home.mode, c.userId], ['app', APP_UID, APP_UID, 'app', 'default']);
    assert.deepEqual(c.groups, [], 'no user group');
    assert.equal(c.home.hostPath, null, 'no Private Home is bound');
    assert.ok(!JSON.stringify(c.env).includes('aura/home'), 'no Private Home path in the env');
    assert.equal(c.dockerSocket, undefined);
  });

  contractCase('uid-drop', 'the uid drop: private/ephemeral run as the user\'s own uid and group, never the app\'s, never root, no credential in env', async () => {
    const m = make({ grants: ['u-bob:inst-1'] });
    for (const [mode, caller, uid] of [['private', OWNER, 1000], ['ephemeral', OWNER, 1000], ['private', BOB, 100000], ['ephemeral', BOB, 100000]]) {
      const c = await m.ctx(mode, caller);
      const who = `${mode} ${caller.user.userId}`;
      assert.deepEqual([c.kind, c.uid, c.gid, c.groups], ['user', uid, uid, [uid]], who);
      assert.notEqual(c.uid, APP_UID);
      assert.ok(c.uid !== 0 && c.gid !== 0, `${who}: never root`);
      const leaked = Object.keys(c.env).filter((k) => /TOKEN|SECRET|CREDENTIAL|PASSWORD|^AURA_INSTANCE|^AURA_RELAY/i.test(k));
      assert.deepEqual(leaked, [], `${who}: no credential in the env`);
      assert.equal(c.dockerSocket, undefined);
    }
  });

  contractCase('private-home', 'a private session gets the caller\'s own Private Home; ephemeral none', async () => {
    const m = make();
    const p = await m.ctx('private', OWNER);
    assert.equal(p.home.mode, 'private');
    assert.ok(typeof p.home.hostPath === 'string' && p.home.hostPath.endsWith('/aura/home/default'), p.home.hostPath);
    const e = await m.ctx('ephemeral', OWNER);
    assert.deepEqual([e.home.mode, e.home.hostPath], ['ephemeral', null]);
  });

  contractCase('j5-root', 'J.5: a root instance or root installation gets no private or ephemeral session', async () => {
    for (const [runAs, instRunAs] of [['root', 'root'], ['root', 'app'], ['app', 'root']]) {
      const m = make({ runAs, instRunAs });
      for (const mode of ['private', 'ephemeral']) await denied(m.ctx(mode, OWNER), 'root-instance');
    }
  });

  contractCase('d82-member', 'D82: a member needs app.jump for every mode; the instance itself never gets a Private Home', async () => {
    await denied(make().ctx('private', BOB), 'not-authorized');
    await denied(make().ctx('app', BOB), 'not-authorized');
    await denied(make().ctx('ephemeral', BOB), 'not-authorized');
    await denied(make().ctx('private', {}), 'not-authorized');
    const c = await make({ grants: ['u-bob:inst-1'] }).ctx('private', BOB);
    assert.equal(c.uid, 100000);
  });

  contractCase('d69-host', 'D69: a session-host instance is entered only by its own user, whatever app.jump they hold', async () => {
    const m = make({ appId: 'com.aura.terminal', grants: ['u-bob:inst-1'] });
    for (const mode of ['private', 'app', 'ephemeral']) await denied(m.ctx(mode, BOB), 'not-authorized');
    assert.equal((await m.ctx('private', OWNER)).uid, 1000);
  });

  contractCase('unknown-user', 'an unknown user (no active Linux identity) gets nothing: no shared or root fallback', async () => {
    const err = await failure(() => make({ grants: ['u-ghost:inst-1'] }).ctx('private', { user: { userId: 'u-ghost', role: 'member' } }));
    assert.ok(err instanceof Error);
  });

  contractCase('seal', 'D117 R4: an execution identity whose seal does not verify is refused for starts and sessions', async () => {
    const bad = { verify: () => ({ ok: false, problem: 'tampered' }) };
    const m = make({ seal: bad, record: { scope: 'user', source: { kind: 'oci' } } });
    assert.equal((await failure(() => m.sessions.installationRunAs('io.test.app'))).code, 'app-identity-unsealed');
    assert.equal((await failure(() => m.ctx('private', OWNER))).code, 'app-identity-unsealed');
    const ok = make({ seal: { verify: () => ({ ok: true, runAs: 'app', typeReview: false, generation: 1 }) } });
    assert.equal((await ok.sessions.installationRunAs('io.test.app')).runAs, 'app');
  });

  guard.finish();
}
