/**
 * NexusManager singleton, stored on globalThis to survive Vite SSR module
 * graph splits. Lazily constructs from AppManager's scope definitions and
 * the persisted multi-registry config.
 */
import { NexusManager } from './NexusManager.js';
import { getAppManager } from '../app-manager/index.js';
import { OsEventBus } from '../ipc/OsEventBus.js';
import { getAppHostServices } from '../app-hosts/index.js';
import type { SourcesConfig } from './SourcesConfig.js';
import { DEFAULT_SOURCES_CONFIG } from './SourcesConfig.js';
import * as Publisher from './Publisher.js';
import * as CatalogAggregatorMod from './CatalogAggregator.js';
import * as Installer from './Installer.js';
import * as Resolver from './Resolver.js';
import * as RegistryAuth from './RegistryAuth.js';
import * as RegistryConfig from './RegistryConfig.js';
import * as RegistryProbe from './RegistryProbe.js';
import * as OciCatalog from './OciCatalog.js';
import * as OciListing from './OciListing.js';
import * as PublishFiles from './PublishFiles.js';
import * as SourcesConfigMod from './SourcesConfig.js';
import * as Validator from './Validator.js';
import * as OciFetcher from './Fetchers/OciFetcher.js';
import * as GitFetcher from './Fetchers/GitFetcher.js';

const GLOBAL_KEY = '__aura_nexus_manager__';
const CODE_KEY = '__aura_nexus_manager_code__';
type GlobalWithNexus = typeof globalThis & { [GLOBAL_KEY]?: NexusManager; [CODE_KEY]?: string };

/**
 * The source of the running Nexus code. The prod shell swaps in a new build
 * in-process (shell-watch) and globalThis outlives the swap: without this the
 * manager built by the OLD code keeps serving publish / install / the catalog
 * — through its OLD imports — until the next restart. So the fingerprint
 * covers the modules the manager works through, not only its class. A split
 * module graph loads the same code twice — same source, so that instance is
 * kept.
 */
const CODE = [
  NexusManager, Publisher, CatalogAggregatorMod, Installer, Resolver, RegistryAuth, RegistryConfig,
  RegistryProbe, OciCatalog, OciListing, PublishFiles, SourcesConfigMod, Validator, OciFetcher, GitFetcher,
].flatMap((m) => (typeof m === 'function' ? [m] : Object.values(m)))
  .filter((v): v is (...a: unknown[]) => unknown => typeof v === 'function')
  .map((f) => f.toString())
  .join('\n');

/** Synchronous singleton accessor. The sources config defaults to
 *  DEFAULT_SOURCES_CONFIG on first construction; AppManager's first-boot
 *  seeder rewrites the KV-persisted version and the live shell route handler
 *  calls `setSourcesConfig` on the singleton when the user mutates it. */
export function getNexusManager(): NexusManager {
  const g = globalThis as GlobalWithNexus;
  const existing = g[GLOBAL_KEY];
  // Built by older code (in-process swap): replace it. The new one loads the
  // persisted sources itself (ensureSourcesLoaded); in-flight work of the old
  // one finishes on the old object.
  if (existing && g[CODE_KEY] === CODE) return existing;
  const mgr = getAppManager();
  const instance = new NexusManager({
    scopes:        mgr.getScopeDefinitions(),
    rootDataDir:   mgr.getDataDir(),
    bus:           OsEventBus,
    sourcesConfig: DEFAULT_SOURCES_CONFIG,
    // Deterministically (re)register scoped apps after install/uninstall —
    // the fs-watch on scope dirs is unreliable (see AppManager.reloadScopedApp).
    onAppChanged:  (id) => { try { getAppManager().reloadScopedApp(id); } catch { /* pre-init */ } },
    hostLifecycle: getAppHostServices().lifecycle,
    // D11: a manifest host's port is judged on the capabilities of the runtime the app starts on (ARI).
    runtimeFeatures: async (manifest, scope) => {
      const m = getAppManager();
      const installationId = (await getAppHostServices().lifecycle.installationOf(manifest.id, scope))?.installationId ?? null;
      return m.runtimes.featuresForManifest({ manifest, installationId, record: await m.runtimeSettings.get() });
    },
    // Dependencies install in the throwaway builder, never in the shell (P5-3).
    provision:     (id, onLine) => getAppManager().provisionApp(id, { onLine }),
    // Phase 6 stream M: an update drains, switches, runs onUpdate in a maintenance start, then serves.
    updater:       { updateInstance: (id, o) => getAppManager().updateInstance(id, o) },
    // Phase 7a: provision and build the staged tree before the swap, in the builder.
    prepare:       (id, dir, manifest, onLine) => getAppManager().prepareStagedTree(id, dir, manifest, { onLine }),
  });
  g[GLOBAL_KEY] = instance;
  g[CODE_KEY] = CODE;
  return instance;
}

/** Replace the singleton's sources config in-place. Called by the
 *  /api/nexus/sources (and /registries shim) shell routes after a successful
 *  persist so subsequent catalog reads + installs see the change immediately.
 *  Idempotent if no singleton exists yet. */
export function refreshNexusSources(cfg: SourcesConfig): void {
  const existing = (globalThis as GlobalWithNexus)[GLOBAL_KEY];
  if (existing) existing.setSourcesConfig(cfg);
}

export function initNexusManager(opts: { appsDir: string; dataDir: string }): NexusManager {
  const existing = (globalThis as GlobalWithNexus)[GLOBAL_KEY];
  if (existing) return existing;
  // Legacy path for tests/tools that bypass AppManager.
  const instance = new NexusManager({
    scopes: [{
      id: 'global', appsDir: opts.appsDir, dataDir: opts.dataDir,
      immutable: false, priority: 1,
    }],
    rootDataDir: opts.dataDir,
    bus: OsEventBus,
  });
  (globalThis as GlobalWithNexus)[GLOBAL_KEY] = instance;
  return instance;
}

/** The running background sync's stop (module state: bootSystem starts one per boot). */
let stopSync: (() => void) | null = null;

/** After boot, before the first sync (the boot's own work goes first). */
export const CATALOG_SYNC_DELAY_MS = 30_000;
/** Between background syncs. Reads in between revalidate on their own (CatalogAggregator TTLs). */
export const CATALOG_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** A non-negative integer from the environment, else the default; `off` (or 0 for both) disables. */
function syncSetting(name: string, fallback: number): number | null {
  const raw = (process.env[name] ?? '').trim();
  if (raw === '') return fallback;
  if (raw === 'off') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * RP35-P1: the catalog syncs on its own, independent of the Nexus app running:
 * once after boot, then periodically (between them a read older than the
 * cache TTL revalidates, a publish busts its source, a sources change
 * invalidates, `?refresh=1` forces). The kernel does it with each source's own
 * configured login; it acts for no user and needs no caller. Best effort: a
 * failure keeps the last known good catalog. Idempotent; the timers never hold
 * the process. AURA_NEXUS_SYNC=off disables it; AURA_NEXUS_SYNC_DELAY_MS and
 * AURA_NEXUS_SYNC_INTERVAL_MS (0: no periodic sync) tune it. Returns the stop.
 */
export function startNexusCatalogSync(
  opts: { delayMs?: number; intervalMs?: number; sync?: () => Promise<unknown> } = {},
): () => void {
  stopSync?.();
  stopSync = null;
  if ((process.env['AURA_NEXUS_SYNC'] ?? '').trim() === 'off') return () => undefined;
  const delay = opts.delayMs ?? syncSetting('AURA_NEXUS_SYNC_DELAY_MS', CATALOG_SYNC_DELAY_MS);
  const interval = opts.intervalMs ?? syncSetting('AURA_NEXUS_SYNC_INTERVAL_MS', CATALOG_SYNC_INTERVAL_MS);
  const sync = opts.sync ?? (async () => {
    const nexus = getNexusManager();
    await nexus.ensureSourcesLoaded();
    await nexus.catalog.sync();
  });
  let running = false;
  const once = (): void => {
    if (running) return;
    running = true;
    sync().catch((err: unknown) => console.warn(`[nexus] catalog sync failed, keeping the last known good catalog: ${(err as Error)?.message ?? err}`))
      .finally(() => { running = false; });
  };
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  if (delay !== null) { const t = setTimeout(once, delay); t.unref?.(); timers.push(t); }
  if (interval) { const t = setInterval(once, interval); t.unref?.(); timers.push(t); }
  const stop = (): void => { for (const t of timers) clearTimeout(t); };
  stopSync = stop;
  return stop;
}
