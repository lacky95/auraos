// The privilege review against the live objects it reads (faked here): an app that runs with its user's Private Home is
// judged by what it is authorized for now, decided by the kernel's own rule (homePrivateAuthorized, home.private).
//
//   cd packages/shell && npx tsx --test test/privilege-review-private.test.ts
import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { privilegeReview } from '../src/lib/identityReports.ts';

const g = globalThis as unknown as Record<string, unknown>;
const KEYS = ['__aura_app_manager__', '__auraAuthServices'];
const saved = KEYS.map((k) => g[k]);
after(() => KEYS.forEach((k, i) => { if (saved[i] === undefined) delete g[k]; else g[k] = saved[i]; }));

const APP = 'org.p.webui';
const PLAIN = 'org.p.plain';
const INSTALL = '6f1c1c7e-4d7a-4c55-9b2e-0000000000a1';
const APP_UID = 200_007;
const CAPS = {
  isolation: 'namespace', network: 'bridge', appHome: true, privateHomeSession: true, sessionExec: true, identity: 'enforced',
  readOnlyBinds: true, hostFilesystem: true, mounts: true, idmappedMounts: false, portExpose: true, sidecars: true, warmPool: true,
  survivesShellRestart: true, usage: true, gpu: false, userNamespaces: false,
};
const base = { name: 'W', version: '1.0.0', scopeId: 'user', appDir: '/nowhere', services: [], tools: [], permissions: [] };
const manifests = [
  { ...base, id: APP, homeEnvironments: { supported: ['app', 'private'] }, profiles: [{ id: 'personal-private' }] },
  { ...base, id: PLAIN },
];

type Instance = { instanceId: string; appId: string; uid?: number; runAs?: string; owner?: string; inPool?: boolean; state?: string };
let instances: Instance[];
let granted: { user: string; installation: string } | null;
let effectiveHome: () => 'app' | 'private' | null;
let users: Record<string, { uid: number; gid: number; state: string }>;
let grantsFail: boolean;
let asked: string[];
let gateRuns = 0;
let installation: Record<string, unknown>;
let policy: Record<string, string>;
let block: { message: string } | null;
let runtimeIdentity: string;
afterEach(() => assert.equal(gateRuns, 0, 'the review is read-only: it never runs the start gate'));

beforeEach(() => {
  instances = [{ instanceId: APP, appId: APP, uid: 1000, runAs: 'user', owner: 'default' }];
  granted = { user: 'default', installation: INSTALL };
  effectiveHome = () => 'private';
  users = { default: { uid: 1000, gid: 1000, state: 'active' }, bob: { uid: 100_000, gid: 100_000, state: 'active' } };
  grantsFail = false;
  asked = [];
  policy = { 'app-private-home': 'grant' };
  block = null;
  runtimeIdentity = 'enforced';
  delete (manifests[1] as Record<string, unknown>)['execution'];
  installation = { installationId: INSTALL, runAs: 'app' };
  g['__aura_app_manager__'] = {
    registry: { getAll: () => manifests, getById: (id: string) => manifests.find((m) => m.id === id) },
    getAllInstances: () => instances,
    ensureInstallation: async () => ({ installation }),
    installationRunAs: async () => installation,
    appGrantBinding: async () => ({ scope: 'user', installationId: INSTALL }),
    resolveRuntime: async () => ({ runtime: 'container', capabilities: { ...CAPS, identity: runtimeIdentity }, module: {}, settings: {} }),
    sourceModeOf: () => ({ mode: 'closed' }),
    lastAppStart: () => undefined,
    setup: {
      effectiveHome: (appId: string) => { asked.push(appId); return effectiveHome(); },
      knownBlock: () => block,
      manifestView: (_id: string, m: unknown) => m,
      // On a lost authorization the start gate blocks the app and stops it: never from a report.
      check: () => { gateRuns += 1; return Promise.resolve({ ok: false, block: { message: 'gate' } }); },
    },
  };
  g['__auraAuthServices'] = {
    version: Number.MAX_SAFE_INTEGER,
    identity: { getApp: async () => ({ uid: APP_UID, gid: APP_UID, state: 'active' }), getUser: async (id: string) => users[id] ?? null },
    securityPolicy: { get: async () => policy },
    grants: {
      get: async (subject: { kind: string; id: string }, permission: string, scope: { kind: string; id: string }) => {
        if (grantsFail) throw new Error('the grants can\'t be read');
        return granted && granted.user === scope.id && permission === 'home.private'
          ? { subject, permission, scope, appScope: 'user', installationId: granted.installation } : null;
      },
    },
  };
});

async function look(appId = APP) {
  const row = (await privilegeReview()).rows.find((r) => r.appId === appId)!;
  return { mismatched: row.mismatched, expected: row.instances[0]!.expectedUid, reason: row.instances[0]!.expectedReason, runAs: row.instances[0]!.runAs,
    notJudged: row.notJudged, state: row.instances[0]!.state, restartHelps: row.instances[0]!.restartHelps, missing: row.instances[0]!.missing };
}

test('an app with a home.private grant that counts runs as its user: no mismatch, and the review says why', async () => {
  const r = await look();
  assert.deepEqual([r.mismatched, r.expected, r.runAs], [[], 1000, 'user']);
  assert.match(r.reason, /home\.private/);
});

test('the grant is revoked while the container still runs: a mismatch', async () => {
  granted = null;
  const r = await look();
  assert.deepEqual([r.mismatched, r.expected], [[APP], null]);
  assert.match(r.reason, /holds no home\.private grant/);
});

test('a grant of another installation or another user does not count', async () => {
  granted = { user: 'default', installation: '6f1c1c7e-4d7a-4c55-9b2e-0000000000a2' };
  assert.deepEqual([(await look()).mismatched, (await look()).expected], [[APP], null]);
  granted = { user: 'bob', installation: INSTALL };
  assert.deepEqual([(await look()).mismatched, (await look()).expected], [[APP], null]);
});

test('another user\'s uid, uid 0, the app uid and an unknown uid are mismatches where the owner\'s is expected', async () => {
  for (const [uid, runAs] of [[100_000, 'user'], [0, 'root'], [APP_UID, 'app'], [undefined, undefined]] as const) {
    instances = [{ instanceId: APP, appId: APP, owner: 'default', ...(uid === undefined ? {} : { uid, runAs }) }];
    const r = await look();
    assert.deepEqual([r.mismatched, r.expected], [[APP], 1000], `uid ${uid}`);
  }
});

test('an unknown or unreadable state is a mismatch, for the user\'s uid and for the app\'s', async () => {
  const cases: Record<string, () => void> = {
    'the setup is blocked': () => { effectiveHome = () => null; },
    'the setup can\'t be read': () => { effectiveHome = () => { throw new Error('no answer'); }; },
    'the grants can\'t be read': () => { grantsFail = true; },
    'the user has no identity': () => { users = {}; },
    'the user\'s identity is retired': () => { users['default']!.state = 'retired'; },
    'the instance has no owner': () => { delete instances[0]!.owner; },
  };
  for (const [name, breakIt] of Object.entries(cases)) {
    for (const [uid, runAs] of [[1000, 'user'], [APP_UID, 'app']] as const) {
      effectiveHome = () => 'private';
      users = { default: { uid: 1000, gid: 1000, state: 'active' } };
      grantsFail = false;
      instances = [{ instanceId: APP, appId: APP, uid, runAs, owner: 'default' }];
      breakIt();
      const r = await look();
      assert.deepEqual([r.mismatched, r.expected], [[APP], null], `${name}, uid ${uid}`);
    }
  }
});

test('the same app set up with its App Home, and an app that declares none, are expected as their app identity', async () => {
  effectiveHome = () => 'app';
  assert.deepEqual([(await look()).mismatched, (await look()).expected], [[APP], APP_UID]);
  instances = [{ instanceId: PLAIN, appId: PLAIN, uid: APP_UID, runAs: 'app', owner: 'default' }];
  asked = [];
  assert.deepEqual([(await look(PLAIN)).mismatched, (await look(PLAIN)).expected], [[], APP_UID]);
  assert.deepEqual(asked, [], 'no setup is looked up for it');
});

test('an instance being created, or failed before it had a uid, is not judged and says its state; a running one is a mismatch', async () => {
  for (const [state, mismatched, notJudged] of [['creating', [], [APP]], ['error', [], [APP]], ['resumed', [APP], []]] as const) {
    instances = [{ instanceId: APP, appId: APP, owner: 'default', state }];
    const r = await look();
    assert.deepEqual([r.mismatched, r.notJudged, r.state], [mismatched, notJudged, state]);
  }
});

test('a private app switched to root: no restart is advised, and the review says why it would not start', async () => {
  installation['runAs'] = 'root';
  let r = await look();
  assert.deepEqual([r.mismatched, r.expected, r.restartHelps], [[APP], 0, false]);
  assert.equal(r.missing, `a root installation gets no Private Home (switch it back: aura admin apps run-as ${APP} app)`);
  // Once the start gate has refused it, the setup is blocked and says so itself.
  effectiveHome = () => null;
  block = { message: 'its setup is blocked' };
  r = await look();
  assert.deepEqual([r.mismatched, r.restartHelps, r.missing], [[APP], false, 'its setup is blocked']);
});

test('other refused starts: no restart is advised, and the review says what is missing', async () => {
  const wrong = () => { instances = [{ instanceId: PLAIN, appId: PLAIN, uid: 1000, runAs: 'user', owner: 'default', state: 'resumed' }]; };
  wrong();
  assert.deepEqual([(await look(PLAIN)).restartHelps, (await look(PLAIN)).missing], [true, undefined], 'nothing in the way: restart it');
  (manifests[1] as Record<string, unknown>)['execution'] = { runAs: 'root', reason: 'r' };
  policy = { ...policy, 'app-root-execution': 'approve' };
  assert.match((await look(PLAIN)).missing!, /^its root request is not approved: use a version of the app without the request, or approve root \(/);
  policy = { ...policy, 'app-root-execution': 'refuse' };
  assert.equal((await look(PLAIN)).missing, 'root execution is turned off (security option app-root-execution)');
  delete (manifests[1] as Record<string, unknown>)['execution'];
  installation['runAsMigration'] = { to: 'app', startedAt: 0, journal: 'j' };
  assert.match((await look(PLAIN)).missing!, /^its last run-as change did not finish \(restore it: .* --recover\)$/);
  delete installation['runAsMigration'];
  runtimeIdentity = 'none';
  assert.equal((await look(PLAIN)).missing, 'its runtime can\'t run it as its own identity');
});
