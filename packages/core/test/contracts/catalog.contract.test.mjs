// The catalog contract suite against the built-in `AppCatalogService`
// (stream D5) over temp-dir scopes with real manifest files and fake ports:
// no Valkey, no AppManager, no shell. The event sink is today's process-wide
// `OsEventBus`, read only through `onEvent`.
// Run via: node tools/run-tests.mjs --only=core

import { after } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCatalogContract } from './catalog/suite.mjs';
import { AppCatalogService } from '../../dist/catalog/index.js';
import { OsEventBus } from '../../dist/ipc/OsEventBus.js';
import { effectiveSourceMode, installRecordPath } from '../../dist/app-manager/contracts.js';
import { readOriginId } from '../../dist/app-manager/AppIdentity.js';
import { appSourceFingerprint } from '../../dist/app-hosts/sourceFingerprint.js';

const ROOT = mkdtempSync(join(tmpdir(), 'aura-catalog-contract-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;

/**
 * Known product gaps (cases run as todo). `persisted`: the enable state is
 * written through `defaultKv()`; the catalog has no KV port until stream B
 * hands one in.
 */
const gaps = { persisted: 'no KvPort in CatalogPorts yet (stream B)' };

function fakes() {
  const base = join(ROOT, String(n++));
  const scopes = ['system', 'global', 'user'].map((id, priority) => {
    const def = { id, priority, appsDir: join(base, id, 'apps'), dataDir: join(base, id, 'data'), ...(id === 'system' ? { immutable: true } : {}) };
    mkdirSync(def.appsDir, { recursive: true });
    return def;
  });
  const at = (scopeId) => scopes.find((s) => s.id === scopeId);
  return {
    scopes,
    putApp: (scopeId, id, extra = {}) => {
      const dir = join(at(scopeId).appsDir, id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'app.manifest.json'), JSON.stringify({ id, name: id, version: '1.0.0', entrypoint: 'index.js', ...extra }));
    },
    dropApp: (scopeId, id) => rmSync(join(at(scopeId).appsDir, id), { recursive: true, force: true }),
  };
}

runCatalogContract((ports, scopes) => new AppCatalogService({
  scopeRegistry: { getAll: () => scopes, getById: (id) => scopes.find((s) => s.id === id) },
  overlayAppsDir: join(ROOT, 'no-overlay'),
  installRecovery: null,
  pullCredential: null,
  sources: { effectiveSourceMode, installRecordPath, readOriginId, appSourceFingerprint, secret: async () => null },
  auth: () => { throw new Error('no auth services in the catalog contract'); },
  settleAdoptedSlots: async () => {},
  rebindMounts: () => {},
}, ports), fakes, {
  gaps,
  onEvent: (listener) => {
    const on = { installed: (ev) => listener('app:installed', ev), removed: (ev) => listener('app:removed', ev) };
    OsEventBus.on('app:installed', on.installed);
    OsEventBus.on('app:removed', on.removed);
    return () => { OsEventBus.off('app:installed', on.installed); OsEventBus.off('app:removed', on.removed); };
  },
});
