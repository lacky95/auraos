import type { APIRoute } from 'astro';
import { getAppManager, getNexusManager } from '@aura/core';
import { jsonResponse, errorResponse } from '../../../lib/appResponse.js';
import { nexusFailure } from '../../../lib/nexusErrors.ts';
import { catalogViewOf, generalCatalog, pageOf, paged, publicSourceNames } from '../../../lib/nexusCatalogView.ts';

/**
 * GET — the aggregated app-store catalog across every registered source
 * (OCI registries, git-index repos, git-app repos) plus the bundled seed.
 * Each entry carries `install` — its InstallState (core NexusManager
 * .installStates: matched by id AND originId, so an app installed under
 * another id or built here still reads as installed). `installed` /
 * `installedVersion` / `installing` stay for older clients.
 *
 * RP35-P1: two views (lib/nexusCatalogView.ts). The owner gets all of the
 * above (`access: 'owner'`); the Nexus app's own server by its instance token
 * (a page render without the owner's SSR claim) gets the general catalog
 * only (`access: 'catalog'`: provably public sources, no install state, no source
 * error). Anyone else is refused, in every access mode. `syncedAt` / `stale`
 * and each source's `fetchedAt` / `stale` say how fresh the persistent
 * catalog is (last known good while a source is offline).
 *
 * Empty `apps` is valid (no sources registered, all offline, etc.) — ref
 * install still works without any catalog.
 *
 * `?refresh=1` forces every source to re-fetch, bypassing the per-source
 * cache: the owner's action only. `?limit=&offset=` pages `apps` (optional;
 * absent, the whole list).
 */
export const GET: APIRoute = async ({ url, request, locals }) => {
  const refresh = url.searchParams.get('refresh') === '1';
  let who: ReturnType<typeof catalogViewOf>;
  try { who = catalogViewOf(locals.access, getAppManager()); }
  catch { return errorResponse(503, { error: 'starting', message: 'The kernel is not ready yet.' }); }
  if ('status' in who) return errorResponse(who.status, { error: who.error, message: who.message });
  if (refresh && who.view !== 'owner') {
    return errorResponse(403, { error: 'owner-required', message: 'Refreshing every store source is the owner\'s action.' });
  }
  const page = pageOf(url);
  if (page && 'error' in page) return errorResponse(400, { error: 'invalid-request', message: page.error });
  const nexus = getNexusManager();
  try {
    await nexus.ensureSourcesLoaded();
    const cat = refresh ? await nexus.catalog.refresh() : await nexus.catalog.get();
    if (who.view === 'catalog') return jsonResponse(paged(generalCatalog(cat, publicSourceNames(nexus.getSourcesConfig())), page));
    const states = nexus.installStates(cat.apps);
    const apps = cat.apps.map((a) => {
      const install = states[a.id]!;
      return {
        ...a,
        install,
        installed: install.status === 'installed',
        installedVersion: install.status === 'installed' ? install.installedVersion ?? null : null,
        installing: install.status === 'installing',
      };
    });
    return jsonResponse(paged({ ...cat, apps, access: 'owner' as const }, page));
  } catch (err) {
    return nexusFailure({ request, locals }, err);
  }
};
