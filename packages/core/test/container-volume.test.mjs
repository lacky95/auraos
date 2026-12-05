// Regression tests for container-runner volume auto-discovery. Run via:
//   pnpm --filter @aura/core build
//   node --test packages/core/test/container-volume.test.mjs
//
// Background: sibling app containers must mount the SAME named volumes the
// shell uses for /data and /workspace/node_modules. The volume name is
// `<project>_<volume>`, which depends on the directory / COMPOSE_PROJECT_NAME.
// Hardcoding the prefix broke every spawned app when the dir was named
// `auraos` but the project was `aura` (apps mounted an empty auto-created
// volume). ContainerRunner now discovers the real name from the shell's own
// `docker inspect .Mounts`. pickVolumeByDestination is the pure selection at
// the heart of that — it must pick the named volume at a destination and
// ignore bind mounts.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ContainerRunner, pickVolumeByDestination } from '../dist/app-manager/ContainerRunner.js';

const MOUNTS = [
  { Type: 'volume', Name: 'aura_aura-app-data',     Destination: '/data' },
  { Type: 'volume', Name: 'aura_aura-node-modules', Destination: '/workspace/node_modules' },
  { Type: 'bind',   Source: '/workspace',           Destination: '/workspace' },
  { Type: 'bind',   Source: '/run/docker.sock',     Destination: '/var/run/docker.sock' },
];

test('picks the named volume attached at a destination', () => {
  assert.equal(pickVolumeByDestination(MOUNTS, '/data'), 'aura_aura-app-data');
  assert.equal(pickVolumeByDestination(MOUNTS, '/workspace/node_modules'), 'aura_aura-node-modules');
});

test('resolves the real name regardless of project prefix (auraos_ vs aura_)', () => {
  const auraosMounts = [
    { Type: 'volume', Name: 'auraos_aura-app-data', Destination: '/data' },
  ];
  assert.equal(pickVolumeByDestination(auraosMounts, '/data'), 'auraos_aura-app-data');
});

test('returns undefined for a bind mount (no volume name)', () => {
  // A bind-mounted /data (some mac dev setups) has no volume name — the caller
  // must fall back to env / legacy default rather than mount a bogus name.
  const bound = [{ Type: 'bind', Source: '/host/data', Destination: '/data' }];
  assert.equal(pickVolumeByDestination(bound, '/data'), undefined);
});

test('returns undefined when the destination is not mounted', () => {
  assert.equal(pickVolumeByDestination(MOUNTS, '/nope'), undefined);
});

test('returns undefined for an empty mounts array', () => {
  assert.equal(pickVolumeByDestination([], '/data'), undefined);
});

test('ignores a volume entry that is missing a Name', () => {
  const noName = [{ Type: 'volume', Destination: '/data' }];
  assert.equal(pickVolumeByDestination(noName, '/data'), undefined);
});

// D121 F7: no fallback name. An undiscoverable volume without its override leaves the runner unable to start
// anything (fail closed): a guessed `aura_*` name could be another installation's volume on the same daemon.
test('F7: an unresolved volume is never replaced by a guessed name; sidecars, builds and provisioning refuse', async () => {
  const saved = { a: process.env['AURA_APP_DATA_VOLUME'], n: process.env['AURA_NODE_MODULES_VOLUME'] };
  delete process.env['AURA_APP_DATA_VOLUME'];
  delete process.env['AURA_NODE_MODULES_VOLUME'];
  try {
    const runner = new ContainerRunner({
      baseRootfs: '/nonexistent', toolchainDir: '/nonexistent', appsDir: '/nonexistent', dataDir: '/nonexistent', osApiBase: 'http://127.0.0.1:3000',
    });
    // No own container id in a test process: nothing is discovered.
    assert.throws(() => runner.sidecarRuntime(), /volume is unknown.*No fallback name/);
    await assert.rejects(runner.buildApp('io.x.app', '/nonexistent'), /volume is unknown/);
    await assert.rejects(runner.provisionApp('io.x.app', '/nonexistent', 'raw'), /volume is unknown/);
    process.env['AURA_APP_DATA_VOLUME'] = 'explicit_app-data';
    process.env['AURA_NODE_MODULES_VOLUME'] = 'explicit_node-modules';
    const overridden = new ContainerRunner({
      baseRootfs: '/nonexistent', toolchainDir: '/nonexistent', appsDir: '/nonexistent', dataDir: '/nonexistent', osApiBase: 'http://127.0.0.1:3000',
    });
    overridden.ownedBy = { systemId: () => '11111111-2222-4333-8444-555555555555', scope: () => '6cd3d3e7' };
    assert.equal(overridden.sidecarRuntime().appDataVolume, 'explicit_app-data', 'the explicit override is used');
    assert.equal(overridden.sidecarRuntime().network, 'aura-6cd3d3e7-net', 'D121 O3: the installation network by scope');
  } finally {
    for (const [k, v] of [['AURA_APP_DATA_VOLUME', saved.a], ['AURA_NODE_MODULES_VOLUME', saved.n]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

// Fresh Normal-layout install (lane run 20261205-143743-vm6): the release shell has no /workspace/node_modules volume
// (docker-compose.release.yml: a release mounts its own node_modules from the data volume). The node_modules volume is
// required only for the Developer checkout tree; the app-data volume in both layouts; never a guessed name.
test('F7 Normal layout: no node_modules volume needed (the release brings its own); app-data still required, no fallback', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const tmp = mkdtempSync(join(tmpdir(), 'aura-f7-normal-'));
  const rel = join(tmp, 'releases', '0.1.0-0123456789ab-cafebabe');
  mkdirSync(rel, { recursive: true });
  writeFileSync(join(rel, '.complete'), '');
  symlinkSync(rel, join(tmp, 'ws'));
  const keys = ['AURA_APP_DATA_VOLUME', 'AURA_NODE_MODULES_VOLUME', 'AURA_WORKSPACE_DIR'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const mk = () => new ContainerRunner({ baseRootfs: '/nonexistent', toolchainDir: '/nonexistent', appsDir: '/nonexistent', dataDir: '/nonexistent', osApiBase: 'http://127.0.0.1:3000' });
  try {
    delete process.env['AURA_NODE_MODULES_VOLUME'];
    process.env['AURA_WORKSPACE_DIR'] = join(tmp, 'ws');
    // As compose.release.yml: the data volume by name, no node_modules volume.
    process.env['AURA_APP_DATA_VOLUME'] = 'aura-6cd3d3e7-app-data';
    const normal = mk();
    normal.ownedBy = { systemId: () => '11111111-2222-4333-8444-555555555555', scope: () => '6cd3d3e7' };
    const rt = normal.sidecarRuntime();
    assert.equal(rt.systemTree.kind, 'release');
    assert.equal(rt.appDataVolume, 'aura-6cd3d3e7-app-data');
    // Negative: the app-data volume stays required in the Normal layout (fail closed, no guessed name).
    delete process.env['AURA_APP_DATA_VOLUME'];
    assert.throws(() => mk().sidecarRuntime(), /AURA_APP_DATA_VOLUME \(\/data\) volume is unknown.*No fallback name/);
    // Negative: the Developer checkout tree still requires its node_modules volume.
    delete process.env['AURA_WORKSPACE_DIR'];
    process.env['AURA_APP_DATA_VOLUME'] = 'aura-6cd3d3e7-app-data';
    assert.throws(() => mk().sidecarRuntime(), /AURA_NODE_MODULES_VOLUME \(\/workspace\/node_modules\) volume is unknown/);
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});
