// Ports an instance can actually be reached on (D116 L2, vm4 20261130-131535-vm4): a crash-looping app leaked
// one port per crash until the allocator reached 4045, a Fetch "bad port" the shell's own fetch refuses, so every
// later start failed its health check with no answer. The crash-loop regression over every exit path (>= 30 cycles
// each, the real engine and allocator) is contracts/lifecycle.contract.test.mjs `exit-cycles-*`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LifecycleEngine } from '../dist/app-manager/LifecycleEngine.js';
import { FETCH_BLOCKED_PORTS, PortAllocator } from '../dist/app-manager/PortAllocator.js';

test('the shell fetch refuses a blocked port before it connects (why the allocator skips them)', async () => {
  const err = await fetch('http://127.0.0.1:4045/').then(() => null, (e) => e);
  assert.equal(String(err?.cause?.message ?? err?.message), 'bad port');
});

test('the allocator never hands out a Fetch blocked port', async () => {
  assert.ok(FETCH_BLOCKED_PORTS.has(4045) && FETCH_BLOCKED_PORTS.has(4190));
  const ports = new PortAllocator(4045, 4045);
  await assert.rejects(ports.allocate('com.e2e.only-blocked'), /No free port/);
  const range = new PortAllocator(4044, 4046);
  range.reserve(4044);
  assert.equal(await range.allocate('com.e2e.next'), 4046);
});

test('an unexpected exit gives the instance port back although the runner already dropped its entry', () => {
  const released = [];
  const inst = { instanceId: 'com.e2e.crashy', appId: 'com.e2e.crashy', port: 4013, state: 'running' };
  const fake = {
    instances: new Map([[inst.instanceId, inst]]),
    ports: { release: (p) => released.push(p) },
    // ContainerRunner.handleExit deletes its tracked container before it calls back.
    runnerOf: () => ({ getPort: () => null }),
    registry: { getById: () => null },
    providers: { unregisterInstance() {} },
    interfaceWriter: { unregisterInstance() {} },
    activities: { purgeActivitiesOfInstance() {} },
    sidecarParking: { park() {} },
    moduleOf: () => ({}),
    mounts: { removeAll() {} },
    tokens: { forgetInstance() {} },
    osSidecars: { removeAll() {} },
    portExpose: { removeAll() {} },
    fsm: { set() {} },
    noteRespawn() {},
  };
  for (const m of ['releasePort', 'releaseInstancePort', 'releaseExited']) fake[m] = LifecycleEngine.prototype[m].bind(fake);
  const err = console.error; console.error = () => {};
  try { LifecycleEngine.prototype.handleUnexpectedExit.call(fake, inst.instanceId, inst.appId, 1); } finally { console.error = err; }
  assert.deepEqual(released, [4013]);
  assert.equal(inst.port, null);
  assert.equal(inst.state, 'error');
});
