// The Interface Registry contract suite against the static-file alternative
// (test/contracts/alt/static-catalog.mjs; R1, plan §5): a read-only
// `InterfaceCatalog` built from one JSON file per scenario plus the instance
// lookup port. The read group runs; the writer group skips (no writer).
// Fakes and data dir as in interfaces.contract.test.mjs.
// Run via: node tools/run-tests.mjs --only=core

import { after } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInterfacesContract } from './interfaces/suite.mjs';
import { StaticInterfaceCatalog } from './alt/static-catalog.mjs';
import { AppManifestSchema, CustomInterfaceSchema } from '../../dist/types/manifest.js';

const DATA = mkdtempSync(join(tmpdir(), 'aura-interfaces-static-'));
process.env.AURA_DATA_DIR = DATA;
after(() => rmSync(DATA, { recursive: true, force: true }));

function fakes() {
  const instances = new Map();
  return {
    instances,
    manifest: (over = {}) => AppManifestSchema.parse({ id: 'com.example.api', name: 'API', version: '1.0.0', entrypoint: 'index.js', ...over }),
    custom: (over = {}) => CustomInterfaceSchema.parse({ name: 'remote-mcp', kind: 'mcp', address: 'https://mcp.example.invalid/sse', ...over }),
    instance: (over = {}) => ({
      instanceId: 'com.example.api', appId: 'com.example.api', state: 'resumed', pid: 1234, port: 4002,
      startedAt: new Date(0), lastTransitionAt: new Date(0), restartCount: 0, ...over,
    }),
  };
}

let n = 0;
runInterfacesContract((ports, scenario) => {
  const file = join(DATA, `catalog-${++n}.json`);
  // Registration order: a later record for the same instance id replaces the earlier one (one slot per instance).
  const served = new Map();
  for (const { instance, manifest } of scenario.live) served.set(instance.instanceId, { instanceId: instance.instanceId, instance, provides: manifest?.provides ?? [] });
  writeFileSync(file, JSON.stringify({
    declared: scenario.manifests.map((m) => ({ appId: m.id, provides: m.provides, consumes: m.consumes, hosts: m.hosts ?? [] })),
    custom: scenario.custom,
    served: [...served.values()],
  }));
  return { catalog: new StaticInterfaceCatalog(file, (id) => ports.instances.get(id)) };
}, fakes, { gaps: {} });
