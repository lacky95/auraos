// The home import markers as the shell composes them (shell lib/identityReports.ts homeImportMarkers, owner D9):
// the shipped generic file, the shipped capability registry's `home` hints and the base tools' infra data
// (os/infra/tools.json). Tests use these instead of the shipped file alone, which names no tool.
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { capabilityHomeHints, parseCapabilityRegistry } from '../dist/capabilities/definition.js';
import { loadHomeImportMarkers } from '../dist/homes/importMarkers.js';
import { infraToolHomeHints } from '../dist/infra/osInfra.js';

const REPO = new URL('../../../', import.meta.url);
export const SHIPPED_MARKERS = new URL('os/home-import/markers.json', REPO).pathname;
export const SHIPPED_REGISTRY = new URL('.aura/capabilities.yaml', REPO).pathname;
export const SHIPPED_INFRA = new URL('os/infra', REPO).pathname;

/** The shipped sources: the registry's tool hints and the infra tool hints. */
export function shippedToolHints() {
  return [capabilityHomeHints(parseCapabilityRegistry(parseYaml(readFileSync(SHIPPED_REGISTRY, 'utf8')))), infraToolHomeHints(SHIPPED_INFRA)];
}

/** The markers of the shipped tree; `dataDir` adds an installation's app hints. */
export function shippedMarkers(dataDir) {
  return loadHomeImportMarkers({ AURA_HOME_IMPORT_MARKERS: SHIPPED_MARKERS }, { tools: shippedToolHints(), ...(dataDir ? { dataDir } : {}) });
}
