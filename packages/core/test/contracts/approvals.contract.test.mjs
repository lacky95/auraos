// The approvals contract suite against the built-in `ValkeyApprovalStore`,
// over the in-memory KV fake (the `KvPort` stand-in) and a fake clock: no
// Valkey, no AppManager, no other real module. The real-Valkey behaviour
// stays covered by approval-store.test.mjs.
// Run via: node tools/run-tests.mjs --only=core

import { runApprovalsContract } from './approvals/suite.mjs';
import { memoryKv } from './fakes/memory-kv.mjs';
import { APPROVAL_SCRIPTS } from './fakes/lua.mjs';
import { ValkeyApprovalStore } from '../../dist/approvals/ValkeyApprovalStore.js';
import { approvalDecider, approvalRequester } from '../../dist/approvals/types.js';

function fakes() {
  let t = 1_800_000_000_000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  return { clock, kv: memoryKv({ now: clock.now, scripts: APPROVAL_SCRIPTS }) };
}

runApprovalsContract((ports) => {
  const store = new ValkeyApprovalStore({ redis: () => ports.kv, now: ports.clock.now });
  return {
    store,
    admin: { block: (appId, by) => store.block(appId, by), unblock: (appId) => store.unblock(appId) },
    principals: { requester: approvalRequester, decider: approvalDecider },
  };
}, fakes);
