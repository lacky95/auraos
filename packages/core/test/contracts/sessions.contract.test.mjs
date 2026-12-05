// The sessions contract suite (D9 S3) against the kernel's execution contexts
// (`createExecutionContexts`, sessions/), over fake lifecycle, catalog and auth ports, the real
// Home Resolver over a temp data dir with a fake chown: no Valkey, no Docker, no AppManager.
// The launcher (os/session-enter) and the broker's docker argv stay in phase5-sessions.test.mjs.
// Run via: node tools/run-tests.mjs --only=core

import { after } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSessionsContract } from './sessions/suite.mjs';
import { createExecutionContexts } from '../../dist/sessions/index.js';
import { kernelHomeResolver } from '../../dist/homes/HomeResolver.js';
import { appJumpPermission } from '../../dist/auth/GrantStore.js';
import { RUNTIME_BOOLEAN_CAPABILITIES } from '../../dist/runtimes/types.js';

const ROOT = mkdtempSync(join(tmpdir(), 'aura-sessions-contract-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;

const allTrue = Object.fromEntries(RUNTIME_BOOLEAN_CAPABILITIES.map((k) => [k, k !== 'gpu']));
const CAPS = {
  container: { ...allTrue, isolation: 'namespace', identity: 'enforced', network: 'bridge' },
  ptrace: { ...allTrue, isolation: 'ptrace', identity: 'enforced', network: 'bridge', sessionExec: false, privateHomeSession: false, readOnlyBinds: false },
};

function fakes() {
  const dataDir = join(ROOT, `d${++n}`);
  mkdirSync(dataDir);
  return {
    dataDir,
    users: {
      default: { uid: 1000, gid: 1000, account: 'alice', homePath: '/home/alice' },
      'u-bob': { uid: 100000, gid: 100000, account: 'bob', homePath: '/home/bob' },
    },
    caps: CAPS,
  };
}

runSessionsContract((ports, o = {}) => {
  const { runAs = 'app', runtime = 'container', appId = 'io.test.app', owner = 'default', grants = [], seal, record = {}, manifest = {} } = o;
  const instRunAs = o.instRunAs ?? runAs;
  const USERS = ports.users;
  const inst = { appId, instanceId: `${appId}-1`, owner, runAs: instRunAs, ...(instRunAs === 'app' ? { uid: 200001, gid: 200001 } : { uid: 0, gid: 0 }) };
  const unused = (name) => () => { throw new Error(`${name} is not used by sessionContext`); };
  const sessions = createExecutionContexts({
    lifecycle: {
      getInstance: (id) => (id === inst.instanceId ? inst : undefined),
      getInstancesByApp: (id) => (id === appId ? [inst] : []),
      getAllInstances: () => [inst],
      instanceHome: () => null,
      rememberInstanceHome: unused('rememberInstanceHome'),
      poolHome: () => undefined,
      instanceInfra: () => undefined,
      runnerOf: () => ({ capabilities: () => ports.caps[runtime] }),
      sessionRuntimes: () => [],
      homeRequest: unused('homeRequest'), serveState: unused('serveState'),
      start: unused('start'), stop: unused('stop'), resolveRuntime: unused('resolveRuntime'),
    },
    catalog: {
      getManifest: (id) => (id === appId ? { id: appId, environmentScope: 'global', ...manifest } : undefined),
      effectiveManifest: unused('effectiveManifest'), sourceModeOf: () => null, getScopeRegistry: unused('getScopeRegistry'),
      ensureInstallation: async () => ({ installation: { installationId: 'inst-1', runAs, ...record } }),
    },
    homes: kernelHomeResolver({
      dataDir: ports.dataDir, userIdentity: async (id) => USERS[id] ?? null,
      mayJumpApp: async (p, i) => grants.includes(`${p.userId}:${i}`),
      chown: () => {},
    }),
    identities: { identityFor: unused('identityFor') },
    context: {},
    auth: () => ({
      identity: { getUser: async (id) => (USERS[id] ? { uid: USERS[id].uid, gid: USERS[id].gid, state: 'active' } : null) },
      users: { getUser: async (id) => (USERS[id] ? { username: USERS[id].account } : null) },
      grants: { get: async (subject, perm) => (grants.some((g) => { const [u, i] = g.split(':'); return u === subject.id && perm === appJumpPermission(i); }) ? [{ perm }] : null) },
    }),
    dataDir: ports.dataDir,
    ...(seal ? { executionSeal: seal } : {}),
  });
  return { sessions, ctx: (mode, caller) => sessions.sessionContext(inst.instanceId, { mode, caller }) };
}, fakes);
