// The `homes` contract suite (Phase 8 C, D97 A4; plan §3.5): what any
// `HomeResolver` (homes/types.ts) must do, run over fakes only.
//
//   runHomesContract(factory, fakes, { gaps })
//     fakes()                  fresh ports per case: { dataDir (an empty temp dir),
//                                users: Map userId → { uid, gid } (the identity port),
//                                jumpGrants: Set "<userId>:<installationId>" (the app.jump port),
//                                caps(over) → RuntimeCapabilities, jumpAsks: [] }
//     factory(ports, { create })  { resolver: HomeResolver, requirements(req) → HomeRequirements }
//
// Contract: one function decides `/home/aura` per execution context
// (application, sidecar, user-environment and its alias terminal-session,
// jump private|app|ephemeral); fail closed, never a downgrade: a refusal is
// `HomeDeniedError` with its `reason` code, or `RuntimeCapabilityError`
// (`capability-missing`). A missing home is created once, empty, 0700, owned
// by its identity, under root-owned 0711 parents; an existing one is never
// chowned or chmodded; a symbolic link or a non-directory is refused, never
// followed. Report mode (`create: false`) decides the same and creates
// nothing. State: directories under `<data>/aura/apphomes` and
// `<data>/aura/home` only. Events: none.
//
// Seam note: the filesystem is not a port today (node:fs inside the
// resolver); the suite gives it an empty temp directory and reads ownership
// back from it. There is no chown seam (removed in 224ab425: a new home is
// fchowned through its own descriptor), so the suite runs as root, like
// phase5-homes and the check container.

import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readdirSync, symlinkSync, writeFileSync, chmodSync, chownSync, existsSync, readlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { assertPlain, caseFactory, failure, isolationGuard } from '../harness.mjs';

const INST = 'inst-notes-1';
const APP_ID = { uid: 200_001, gid: 200_001 };
const OTHER_ID = { uid: 200_002, gid: 200_002 };
const OWNER = { userId: 'default', role: 'owner' };
const MEMBER = { userId: 'alice', role: 'member' };
const mode = (p) => lstatSync(p).mode & 0o777;
const owner = (p) => { const s = lstatSync(p); return [s.uid, s.gid]; };

export function runHomesContract(factory, fakes, { gaps = {} } = {}) {
  const guard = isolationGuard('homes');
  const contractCase = caseFactory('homes', gaps);
  const setup = (opts = {}) => {
    const ports = fakes();
    ports.users.set('default', { uid: 1000, gid: 1000, homePath: '/home/owner' });
    ports.users.set('alice', { uid: 100_000, gid: 100_000, homePath: '/home/alice' });
    return { ports, ...factory(ports, opts) };
  };
  const app = (ports, over = {}) => ({
    installationId: INST, environmentScope: 'global', executionContext: 'application', runtime: ports.caps(), appIdentity: APP_ID, ...over,
  });
  const denied = async (fn, reason) => {
    const err = await failure(fn);
    assert.equal(err.name, 'HomeDeniedError', `${err.name}: ${err.message}`);
    assert.equal(err.reason, reason);
    return err;
  };
  const missingCaps = async (fn, missing) => {
    const err = await failure(fn);
    assert.equal(err.code, 'capability-missing', `${err.name}: ${err.message}`);
    for (const m of missing) assert.ok(err.missing.includes(m), m);
    return err;
  };

  contractCase('app-global', 'application: the installation\'s global App Home, created 0700 for the app identity under 0711 parents', async () => {
    const { resolver, ports } = setup();
    const home = await resolver.resolve(app(ports));
    assert.deepEqual(home, {
      kind: 'app-global', hostPath: join(ports.dataDir, 'aura/apphomes', INST, 'global'), volumeSubpath: `aura/apphomes/${INST}/global`,
      logicalPath: '/home/aura', uid: APP_ID.uid, gid: APP_ID.gid, mode: 0o700,
    });
    assertPlain(home, 'the resolved home');
    assert.ok(lstatSync(home.hostPath).isDirectory());
    assert.equal(mode(home.hostPath), 0o700);
    assert.deepEqual(readdirSync(home.hostPath), [], 'created empty');
    assert.deepEqual(owner(home.hostPath), [APP_ID.uid, APP_ID.gid], 'owned by the app identity');
    assert.deepEqual(owner(join(ports.dataDir, 'aura/apphomes', INST)), [process.geteuid(), process.getegid()], 'parents stay the kernel\'s');
    assert.equal(mode(join(ports.dataDir, 'aura/apphomes', INST)), 0o711);
    assert.equal(mode(join(ports.dataDir, 'aura/apphomes')), 0o711);
    const side = await resolver.resolve(app(ports, { executionContext: 'sidecar' }));
    assert.equal(side.hostPath, home.hostPath, 'a sidecar shares the instance\'s App Home');
  });

  contractCase('app-user', 'application, user scope: the owner\'s own App Home under users/<userId>; no user is `user-required`', async () => {
    const { resolver, ports } = setup();
    const home = await resolver.resolve(app(ports, { environmentScope: 'user', userId: 'alice' }));
    assert.equal(home.kind, 'app-user');
    assert.equal(home.volumeSubpath, `aura/apphomes/${INST}/users/alice`);
    assert.equal(home.uid, APP_ID.uid, 'still the app identity\'s');
    await denied(() => resolver.resolve(app(ports, { environmentScope: 'user' })), 'user-required');
  });

  contractCase('installation-unresolved', 'an unknown or invalid installation is `installation-unresolved`', async () => {
    const { resolver, ports } = setup();
    await denied(() => resolver.resolve(app(ports, { installationId: null })), 'installation-unresolved');
    await denied(() => resolver.resolve(app(ports, { installationId: '../etc' })), 'installation-unresolved');
    await denied(() => resolver.resolve({ ...app(ports, { installationId: null }), executionContext: 'jump', jumpHomeMode: 'app', principal: OWNER, userId: 'default' }),
      'installation-unresolved');
  });

  contractCase('private-not-allowed', 'an app process never gets a Private Home: a principal on application/sidecar is `private-home-not-allowed`', async () => {
    const { resolver, ports } = setup();
    for (const ctx of ['application', 'sidecar']) {
      await denied(() => resolver.resolve(app(ports, { executionContext: ctx, principal: OWNER })), 'private-home-not-allowed');
    }
  });

  contractCase('user-environment', 'user-environment (and its alias terminal-session): the session user\'s Private Home, as that user', async () => {
    const { resolver, ports } = setup();
    const req = { installationId: 'inst-term', environmentScope: 'global', runtime: ports.caps(), appIdentity: { uid: 100_000, gid: 100_000 }, principal: MEMBER, userId: 'alice' };
    const home = await resolver.resolve({ ...req, executionContext: 'user-environment' });
    assert.equal(home.kind, 'private');
    assert.equal(home.hostPath, join(ports.dataDir, 'aura/home/alice'));
    assert.equal(home.volumeSubpath, 'aura/home/alice');
    assert.deepEqual([home.uid, home.gid], [100_000, 100_000]);
    assert.equal(home.logicalPath, '/home/alice', 'D116: the user\'s own fixed home path, never /home/aura');
    assert.deepEqual(await resolver.resolve({ ...req, executionContext: 'terminal-session' }), home, 'the alias resolves the same home');
    const ownerHome = await resolver.resolve({ ...req, principal: OWNER, userId: 'default', appIdentity: { uid: 0, gid: 0 }, executionContext: 'user-environment' });
    assert.equal(ownerHome.uid, 1000, 'root only while the owner\'s home awaits its ownership apply; the home is still the owner\'s');
  });

  contractCase('personal-home-path', 'D116 Q5: a personal home without its assigned home path is refused (no /home/aura fallback); App Homes keep APP_HOME_PATH', async () => {
    const { resolver, ports } = setup();
    for (const homePath of [undefined, null, '/home/aura/x', '/etc', '/home/A']) {
      ports.users.set('nohome', { uid: 100_001, gid: 100_001, homePath });
      const req = { installationId: 'inst-term', environmentScope: 'global', runtime: ports.caps(), appIdentity: { uid: 100_001, gid: 100_001 }, principal: { userId: 'nohome', role: 'member' }, userId: 'nohome' };
      await denied(() => resolver.resolve({ ...req, executionContext: 'user-environment' }), 'identity-unresolved');
    }
  });

  contractCase('user-environment-refusals', 'user-environment refusals: no principal, another user, another identity, no namespace isolation', async () => {
    const { resolver, ports } = setup();
    const base = { installationId: 'inst-term', environmentScope: 'global', executionContext: 'user-environment', runtime: ports.caps(), appIdentity: { uid: 100_000, gid: 100_000 } };
    await denied(() => resolver.resolve({ ...base, userId: 'alice' }), 'user-required');
    await denied(() => resolver.resolve({ ...base, principal: MEMBER, userId: 'default' }), 'not-authorized');
    await denied(() => resolver.resolve({ ...base, principal: MEMBER, userId: 'alice', appIdentity: APP_ID }), 'not-authorized');
    await missingCaps(() => resolver.resolve({ ...base, principal: MEMBER, userId: 'alice', runtime: ports.caps({ isolation: 'ptrace' }) }), ['isolation']);
    assert.equal(existsSync(join(ports.dataDir, 'aura/home/alice')), false, 'nothing created on a refusal');
  });

  contractCase('jump-private', 'jump (default private): the jumping user\'s Private Home; a root or unknown target is `root-instance`; no session runtime is refused', async () => {
    const { resolver, ports } = setup();
    const base = { installationId: INST, environmentScope: 'global', executionContext: 'jump', runtime: ports.caps(), appIdentity: APP_ID, principal: MEMBER };
    const home = await resolver.resolve(base);
    assert.equal(home.kind, 'private');
    assert.equal(home.uid, 100_000);
    await denied(() => resolver.resolve({ ...base, appIdentity: { uid: 0, gid: 0 } }), 'root-instance');
    await denied(() => resolver.resolve({ ...base, appIdentity: null }), 'root-instance');
    await missingCaps(() => resolver.resolve({ ...base, runtime: ports.caps({ sessionExec: false, privateHomeSession: false }) }), ['sessionExec', 'privateHomeSession']);
  });

  contractCase('jump-app', 'jump --home app: the App Home as the app identity; a member needs app.jump, the owner does not', async () => {
    const { resolver, ports } = setup();
    const base = { installationId: INST, environmentScope: 'global', executionContext: 'jump', jumpHomeMode: 'app', runtime: ports.caps(), appIdentity: APP_ID };
    await denied(() => resolver.resolve({ ...base, principal: MEMBER }), 'not-authorized');
    ports.jumpGrants.add(`alice:${INST}`);
    const home = await resolver.resolve({ ...base, principal: MEMBER });
    assert.equal(home.kind, 'app-global');
    assert.equal(home.uid, APP_ID.uid);
    ports.jumpAsks.length = 0;
    assert.equal((await resolver.resolve({ ...base, principal: OWNER })).kind, 'app-global');
    assert.deepEqual(ports.jumpAsks, [], 'the owner is never asked for a grant');
    await missingCaps(() => resolver.resolve({ ...base, principal: OWNER, runtime: ports.caps({ sessionExec: false }) }), ['sessionExec']);
  });

  contractCase('jump-ephemeral', 'jump --home ephemeral: a tmpfs home (no path), the user\'s identity, nothing created', async () => {
    const { resolver, ports } = setup();
    const home = await resolver.resolve({ installationId: INST, environmentScope: 'global', executionContext: 'jump', jumpHomeMode: 'ephemeral', runtime: ports.caps(), appIdentity: APP_ID, principal: MEMBER });
    assert.deepEqual(home, { kind: 'ephemeral', hostPath: null, volumeSubpath: null, logicalPath: '/home/alice', uid: 100_000, gid: 100_000, mode: 0o700 });
    assert.equal(existsSync(join(ports.dataDir, 'aura')), false);
  });

  contractCase('identity-unresolved', 'no allocated identity is `identity-unresolved`: nothing is created under a guessed uid', async () => {
    const { resolver, ports } = setup();
    await denied(() => resolver.resolve(app(ports, { appIdentity: null })), 'identity-unresolved');
    ports.users.delete('alice');
    await denied(() => resolver.resolve({ installationId: INST, environmentScope: 'global', executionContext: 'user-environment', runtime: ports.caps(), appIdentity: null, principal: MEMBER, userId: 'alice' }),
      'identity-unresolved');
    assert.equal(existsSync(join(ports.dataDir, 'aura/apphomes', INST)), false);
  });

  contractCase('home-unsafe', 'a home that is a symbolic link or not a directory, or a parent that is one, is `home-unsafe`, never followed', async () => {
    const { resolver, ports } = setup();
    const outside = join(ports.dataDir, 'outside');
    mkdirSync(outside);
    const parent = join(ports.dataDir, 'aura/apphomes', INST);
    mkdirSync(parent, { recursive: true });
    symlinkSync(outside, join(parent, 'global'));
    await denied(() => resolver.resolve(app(ports)), 'home-unsafe');
    assert.equal(readlinkSync(join(parent, 'global')), outside, 'the link is left as it is');
    assert.deepEqual(readdirSync(outside), [], 'and its target untouched');
    writeFileSync(join(parent, 'users'), 'x');
    await denied(() => resolver.resolve(app(ports, { environmentScope: 'user', userId: 'alice' })), 'home-unsafe');
    symlinkSync(outside, join(ports.dataDir, 'aura/apphomes', 'inst-2'));
    await denied(() => resolver.resolve(app(ports, { installationId: 'inst-2' })), 'home-unsafe');
    assert.deepEqual(owner(outside), [process.geteuid(), process.getegid()], 'never chowned through a link');
    assert.deepEqual(readdirSync(outside), [], 'nothing created through a link');
  });

  contractCase('idempotent', 'idempotent: resolving again gives the same home; an existing home is never chowned or chmodded', async () => {
    const { resolver, ports } = setup();
    const first = await resolver.resolve(app(ports));
    assert.deepEqual(owner(first.hostPath), [APP_ID.uid, APP_ID.gid], 'chowned at creation');
    // Another owner and mode than the resolver would give: a second resolve must leave both.
    chmodSync(first.hostPath, 0o750);
    chownSync(first.hostPath, OTHER_ID.uid, OTHER_ID.gid);
    const again = await resolver.resolve(app(ports));
    assert.deepEqual(again, first);
    assert.deepEqual(owner(first.hostPath), [OTHER_ID.uid, OTHER_ID.gid], 'an existing home is never chowned');
    assert.equal(mode(first.hostPath), 0o750, 'an existing home is checked, never changed');
  });

  contractCase('report-mode', 'report mode (`create: false`): the same decision, nothing created', async () => {
    const { resolver, ports } = setup({ create: false });
    const { resolver: creating } = factory(ports, {});
    const home = await resolver.resolve(app(ports));
    assert.equal(existsSync(home.hostPath), false);
    assert.equal(existsSync(join(ports.dataDir, 'aura')), false, 'not even a parent');
    await denied(() => resolver.resolve(app(ports, { installationId: null })), 'installation-unresolved');
    assert.deepEqual(await creating.resolve(app(ports)), home);
  });

  contractCase('preview', 'a preview instance gets its own App Home per user, never the installed app\'s', async () => {
    const { resolver, ports } = setup();
    const home = await resolver.resolve(app(ports, { preview: true, userId: 'alice' }));
    assert.equal(home.volumeSubpath, `aura/apphomes/${INST}/previews/alice`);
    await denied(() => resolver.resolve(app(ports, { preview: true })), 'user-required');
  });

  contractCase('requirements', 'requirements: plain data per context, the same rules resolve() enforces', () => {
    const { requirements } = setup();
    const ue = requirements({ executionContext: 'terminal-session' });
    assertPlain(ue, 'the requirements');
    assert.equal(ue.executionContext, 'user-environment');
    assert.deepEqual(ue.capabilities, { isolation: 'namespace' });
    assert.equal(ue.principal, true);
    const jump = requirements({ executionContext: 'jump' });
    assert.equal(jump.jumpHomeMode, 'private');
    assert.equal(jump.nonRootTarget, true);
    assert.deepEqual(jump.capabilities, { sessionExec: true, privateHomeSession: true });
    const jumpApp = requirements({ executionContext: 'jump', jumpHomeMode: 'app' });
    assert.equal(jumpApp.jumpAuthorization, true);
    assert.equal(jumpApp.installation, true);
    assert.equal(jumpApp.nonRootTarget, false);
    const a = requirements({ executionContext: 'application' });
    assert.deepEqual(a.capabilities, {});
    assert.equal(a.installation, true);
    assert.equal(a.principal, false);
  });

  contractCase('ownership', 'state ownership: everything it creates lies under <data>/aura/apphomes or <data>/aura/home', async () => {
    const { resolver, ports } = setup();
    await resolver.resolve(app(ports));
    await resolver.resolve(app(ports, { environmentScope: 'user', userId: 'alice' }));
    await resolver.resolve({ installationId: INST, environmentScope: 'global', executionContext: 'jump', runtime: ports.caps(), appIdentity: APP_ID, principal: MEMBER });
    const all = [];
    const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); all.push(relative(ports.dataDir, p)); if (lstatSync(p).isDirectory()) walk(p); } };
    walk(ports.dataDir);
    const stray = all.filter((p) => p !== 'aura' && !p.startsWith('aura/apphomes') && !p.startsWith('aura/home'));
    assert.deepEqual(stray, []);
  });

  guard.finish();
}
