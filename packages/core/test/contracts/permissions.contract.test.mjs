// The permissions contract suite against the built-in implementations: the
// manifest gate `PermissionManager` over a fake catalog port (`getById`), and
// the owner's grants `GrantStore` over the in-memory KV fake (the `KvPort`
// stand-in) and a fake clock. No Valkey, no AppManager. The event sink is
// today's process-wide `OsEventBus` (seam gap: GrantStore has no injected
// event port), read only through `onEvent`.
// Run via: node tools/run-tests.mjs --only=core

import { runPermissionsContract } from './permissions/suite.mjs';
import { memoryKv } from './fakes/memory-kv.mjs';
import { ENFORCED_PERMISSIONS, PermissionManager } from '../../dist/permissions/PermissionManager.js';
import { GrantStore } from '../../dist/auth/GrantStore.js';
import { OsEventBus } from '../../dist/ipc/OsEventBus.js';

function fakes() {
  let t = 1_800_000_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const manifests = new Map();
  const catalog = {
    set: (id, m) => { if (m) manifests.set(id, m); else manifests.delete(id); },
    getById: (id) => manifests.get(id),
  };
  return { clock, catalog, kv: memoryKv({ now: clock.now }) };
}

runPermissionsContract((ports) => ({
  gate: new PermissionManager({ getById: ports.catalog.getById }),
  enforced: [...ENFORCED_PERMISSIONS],
  grants: new GrantStore(() => ports.kv, ports.clock.now),
  onEvent: (listener) => {
    OsEventBus.on('permissions:changed', listener);
    return () => OsEventBus.off('permissions:changed', listener);
  },
}), fakes);
