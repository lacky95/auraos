/**
 * The apps the dock and the launcher show: every installed app that has a
 * UI (services are headless and never get a tile), with the manifest fields
 * the tiles, menus and details need.
 *
 * Seeded from the SSR blob `<script type="application/json"
 * id="aura-app-catalog">` (LauncherOverlay.astro renders it from the
 * AppManager), so the first paint needs no request. Live afterwards:
 * `app:installed` / `app:removed` refetch `/api/apps`, `app:enabledChanged`
 * flips one app's `enabled`. Disabled apps stay in the catalog (their pins and
 * tags survive) and the views hide them.
 */
import { getAppsSnapshot } from './appsSnapshot.ts';
import { osEvents } from './osEvents.ts';

export { glyphOf, catalogEntry, sortCatalog, type CatalogApp, type CatalogManifest } from './catalogEntry.ts';
import { catalogEntry, sortCatalog, type CatalogApp, type CatalogManifest } from './catalogEntry.ts';

type Listener = (apps: readonly CatalogApp[]) => void;
const listeners = new Set<Listener>();
let apps: CatalogApp[] = [];
let byId = new Map<string, CatalogApp>();
let started = false;

function set(next: CatalogApp[]): void {
  apps = sortCatalog(next);
  byId = new Map(apps.map((a) => [a.id, a]));
  for (const fn of listeners) fn(apps);
}

function readSeed(): CatalogApp[] | null {
  const el = document.getElementById('aura-app-catalog');
  if (!el?.textContent) return null;
  try {
    const list = JSON.parse(el.textContent) as unknown;
    return Array.isArray(list) ? list as CatalogApp[] : null;
  } catch { return null; }
}

function start(): void {
  if (started) return;
  started = true;
  const seed = readSeed();
  if (seed) set(seed);
  else void refreshCatalog().catch((err) => console.warn(`[appCatalog] load failed: ${(err as Error).message}`));
  osEvents?.subscribe(['app:enabledChanged', 'app:installed', 'app:removed'], (ev) => {
    if (ev.type === 'app:enabledChanged') {
      const { appId, enabled } = ev as { appId?: unknown; enabled?: unknown };
      const app = typeof appId === 'string' ? byId.get(appId) : undefined;
      if (!app || typeof enabled !== 'boolean' || app.enabled === enabled) return;
      set(apps.map((a) => (a === app ? { ...a, enabled } : a)));
      return;
    }
    // A blip leaves the current list; the next install/remove event retries.
    void refreshCatalog().catch((err) => console.warn(`[appCatalog] refresh failed: ${(err as Error).message}`));
  });
}

/** Refetches `/api/apps` and replaces the catalog. Throws on failure (the launcher's reload button shows it). */
export async function refreshCatalog(): Promise<readonly CatalogApp[]> {
  const list = await getAppsSnapshot({ fresh: true });
  const next: CatalogApp[] = [];
  for (const a of list) {
    const m = a.manifest as CatalogManifest | undefined;
    if (!m?.id || !m.name) continue;
    const e = catalogEntry(m, (a as { enabled?: unknown }).enabled !== false);
    if (e) next.push(e);
  }
  set(next);
  return apps;
}

export function getCatalog(): readonly CatalogApp[] {
  start();
  return apps;
}

export function catalogApp(id: string): CatalogApp | undefined {
  start();
  return byId.get(id);
}

/** Calls `fn` on every change (not now). Returns an unsubscribe. */
export function onCatalog(fn: Listener): () => void {
  start();
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
