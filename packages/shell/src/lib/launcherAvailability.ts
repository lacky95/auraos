/**
 * The Launcher tile's availability state (lib/appAvailability.ts computes it
 * per `GET /api/apps`), kept current: the Launcher reads it again whenever it
 * opens and on `app:installationChanged` (core app-hosts: an owner decision
 * such as a host-account approval or revoke changed), and applies it to the
 * tiles in place, so an approval removes "NEEDS OWNER APPROVAL" and a revoke
 * shows it again without a reload. Browser-safe; text nodes only (manifest
 * names are app-supplied).
 */

export type TileAvailability = { status: 'ready' | 'needs-owner-approval' | 'unavailable'; message?: string } | null | undefined;

/** Events after which the Launcher reads availability again. */
export const AVAILABILITY_EVENTS = ['app:installationChanged'] as const;

export function availabilityLabel(status: string): string {
  return status === 'needs-owner-approval' ? 'NEEDS OWNER APPROVAL' : 'UNAVAILABLE';
}

/** The tile's blocked state, or null when nothing stands in the way. */
export function blockedOf(a: TileAvailability): { status: string; message: string } | null {
  return a && a.status !== 'ready' ? { status: a.status, message: a.message ?? '' } : null;
}

/** Set (or clear) a tile's availability: `data-availability`, its title, the state line. */
export function applyTileAvailability(tile: HTMLElement, name: string, a: TileAvailability, doc: Document = document): void {
  const blocked = blockedOf(a);
  const state = tile.querySelector<HTMLElement>('.lo-app-state');
  if (!blocked) {
    delete tile.dataset['availability'];
    tile.title = name;
    state?.remove();
    return;
  }
  tile.dataset['availability'] = blocked.status;
  tile.title = `${name}: ${blocked.message}`;
  const label = availabilityLabel(blocked.status);
  if (state) { if (state.textContent !== label) state.textContent = label; return; }
  const el = doc.createElement('span');
  el.className = 'lo-app-state';
  el.textContent = label;
  tile.append(el);
}

export interface CatalogEntry { manifest: { id: string; name: string }; availability?: TileAvailability }

/**
 * Apply a fresh catalog to the tiles that exist (by `data-app-id`). Returns
 * the app ids the grid does not have (the caller rebuilds for those).
 */
export function applyCatalogAvailability(grid: ParentNode, apps: readonly CatalogEntry[], doc: Document = document): string[] {
  const missing: string[] = [];
  for (const a of apps) {
    const tile = Array.from(grid.querySelectorAll<HTMLElement>('.lo-app')).find((t) => t.dataset['appId'] === a.manifest.id);
    if (!tile) { missing.push(a.manifest.id); continue; }
    applyTileAvailability(tile, a.manifest.name, a.availability ?? null, doc);
  }
  return missing;
}
