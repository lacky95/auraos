// The Interface Registry contract suite against the built-in
// `InterfaceRegistry` (catalog and writer are the same object), over a fake
// instance table (`lookupInstance`) and schema-parsed manifests: no Valkey,
// no AppManager, no shell. The registry reads this system's id through
// system/ `localSystemId()` (seam gap: no port), so the data dir points at a
// temp dir (read at call time, so before the first case).
// Run via: node tools/run-tests.mjs --only=core

import { after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInterfacesContract } from './interfaces/suite.mjs';
import { InterfaceRegistry } from '../../dist/interfaces/InterfaceRegistry.js';
import { AppManifestSchema, CustomInterfaceSchema } from '../../dist/types/manifest.js';

const DATA = mkdtempSync(join(tmpdir(), 'aura-interfaces-contract-'));
process.env.AURA_DATA_DIR = DATA;
after(() => rmSync(DATA, { recursive: true, force: true }));

/**
 * R7 (interface-registry-review.md): the stable tie-break (`id`, then
 * `instanceId`) is not in the built-in yet (not on phase8/int, phase6/int-next,
 * phase7/b or phase7/a-int, 2026-11-29); ties still resolve by input order.
 */
const gaps = {
  'r7-tie-break': 'R7: InterfaceRegistry rank() ties resolve by input order; add the id-then-instanceId tie-break (collapse, resolve, consumers)',
};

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

runInterfacesContract((ports, scenario) => {
  const registry = new InterfaceRegistry((id) => ports.instances.get(id));
  registry.reload(scenario.manifests);
  registry.setCustom(scenario.custom);
  for (const { instance, manifest } of scenario.live) registry.registerInstance(instance, manifest);
  return { catalog: registry, writer: registry };
}, fakes, { gaps });
