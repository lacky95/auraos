// The homes contract suite against the kernel Home Resolver
// (`kernelHomeResolver`), over fake identity and app.jump ports, a fake chown
// and an empty temp data dir: no Valkey, no Docker, no AppManager, no
// identity store.
// Run via: node tools/run-tests.mjs --only=core

import { after } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHomesContract } from './homes/suite.mjs';
import { homeRequirements, kernelHomeResolver } from '../../dist/homes/HomeResolver.js';
import { RUNTIME_BOOLEAN_CAPABILITIES } from '../../dist/runtimes/types.js';

const ROOT = mkdtempSync(join(tmpdir(), 'aura-homes-contract-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;

/** A runtime that declares everything (namespace isolation, enforced identity), with overrides. */
const caps = (over = {}) => ({
  ...Object.fromEntries(RUNTIME_BOOLEAN_CAPABILITIES.map((k) => [k, k !== 'gpu'])),
  isolation: 'namespace', identity: 'enforced', network: 'bridge', ...over,
});

function fakes() {
  const dataDir = join(ROOT, `d${++n}`);
  mkdirSync(dataDir);
  return { dataDir, users: new Map(), jumpGrants: new Set(), chowns: [], jumpAsks: [], caps };
}

runHomesContract((ports, { create } = {}) => ({
  resolver: kernelHomeResolver({
    dataDir: ports.dataDir,
    userIdentity: async (userId) => ports.users.get(userId) ?? null,
    mayJumpApp: async (principal, installationId) => {
      ports.jumpAsks.push([principal.userId, installationId]);
      return ports.jumpGrants.has(`${principal.userId}:${installationId}`);
    },
    chown: (path, uid, gid) => { ports.chowns.push([path, uid, gid]); },
    ...(create !== undefined ? { create } : {}),
  }),
  requirements: homeRequirements,
}), fakes);
