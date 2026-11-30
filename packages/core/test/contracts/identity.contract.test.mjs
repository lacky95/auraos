// The identity contract suite against the built-in `LinuxIdentityStore` and
// the spawn identity providers on it (`appIdentityProvider`,
// `sessionHostIdentityProvider`), over the in-memory KV fake (the `KvPort`
// stand-in), a fake clock, a temp high-water-mark file and a fake account
// port: no Valkey, no AppManager, no users module. The real-Valkey
// behaviour stays covered by identity.test.mjs / phase5-identity.test.mjs.
// Run via: node tools/run-tests.mjs --only=core

import { after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runIdentityContract } from './identity/suite.mjs';
import { memoryKv } from './fakes/memory-kv.mjs';
import { IDENTITY_SCRIPTS } from './fakes/lua.mjs';
import { LinuxIdentityStore } from '../../dist/identity/LinuxIdentityStore.js';
import { appIdentityProvider, sessionHostIdentityProvider } from '../../dist/identity/appIdentityProvider.js';

const ROOT = mkdtempSync(join(tmpdir(), 'aura-identity-contract-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;

function fakes() {
  let t = 1_800_000_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  return { clock, kv: memoryKv({ now: clock.now, scripts: IDENTITY_SCRIPTS }), hwmFile: join(ROOT, `s${++n}`, 'identity', 'hwm.json'), accounts: new Map() };
}

runIdentityContract((ports) => {
  const store = new LinuxIdentityStore({ redis: () => ports.kv, hwmFile: ports.hwmFile, now: ports.clock.now });
  const appProvider = appIdentityProvider(async () => store);
  const sessionProvider = sessionHostIdentityProvider(appProvider, {
    isUserEnvironment: (inst) => inst.appId === 'com.example.term',
    account: async (userId) => ports.accounts.get(userId) ?? null,
    identity: (userId) => store.ensureUser(userId),
    ownerId: () => 'default',
  });
  return { store, appProvider, sessionProvider };
}, fakes);
