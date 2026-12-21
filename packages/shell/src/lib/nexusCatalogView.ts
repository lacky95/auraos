import { NEXUS_APP_ID, type Catalog, type SourcesConfig } from '@aura/core';
import { isOwnerPrincipal, isTrustedOwnerAgent } from './access/identify.ts';
import type { VerifiedIdentity } from './access/types.ts';

/**
 * RP35-P1 (owner decision 2026-12-21): who reads GET /api/nexus, and which
 * data classes each caller gets. The route manifest admits the owner (and a
 * trusted owner agent, D29) and the Nexus app's own system copy by its own
 * instance token; this handler check repeats it in every access mode and
 * picks the view, failing closed:
 *
 *   owner    the whole answer: the catalog, every install state (what is
 *            installed here, a system record), every source's error text
 *   catalog  the Nexus system copy's server acting for nobody (its page
 *            rendered without the owner's SSR claim, D45): the general
 *            catalog only, from sources without a stored login; no install
 *            state, no source error, no forced refresh (a refresh is the
 *            owner's action). The shell syncs an empty catalog for it with
 *            each source's own login: no owner is impersonated.
 *
 * Anything else is refused: an anonymous caller 401, any other principal 403.
 */
export type CatalogView = 'owner' | 'catalog';

export interface CatalogViewDeps {
  isTrustedSystemCopy(appId: string): boolean;
  getInstance(instanceId: string): unknown;
}

export type CatalogViewResult = { view: CatalogView } | { status: 401 | 403; error: string; message: string };

export function catalogViewOf(access: VerifiedIdentity | null | undefined, deps: CatalogViewDeps): CatalogViewResult {
  const p = access?.principal;
  if (!p || p.kind === 'anonymous') {
    return { status: 401, error: 'unauthenticated', message: 'The store catalog needs a verified caller.' };
  }
  if (isOwnerPrincipal(p)) return { view: 'owner' };
  if (p.kind === 'instance' && access.via === 'instance-token' && !p.sidecar && !p.delegation) {
    if (isTrustedOwnerAgent(p, deps as Parameters<typeof isTrustedOwnerAgent>[1])) return { view: 'owner' };
    if (p.appId === NEXUS_APP_ID && deps.isTrustedSystemCopy(NEXUS_APP_ID) === true) return { view: 'catalog' };
  }
  return { status: 403, error: 'owner-required', message: 'The store catalog is the owner\'s, or the Nexus app\'s own catalog read.' };
}

/** A source whose listing the owner's login opens (a private registry): never in the `catalog` view. */
export function privateSourceNames(cfg: SourcesConfig): Set<string> {
  const out = new Set<string>();
  for (const s of cfg.sources) {
    const url = (s as { url?: unknown }).url;
    const userinfo = typeof url === 'string' && /^[a-z][a-z0-9+.-]*:\/\/[^/@]*@/i.test(url);
    if ((s as { auth?: unknown }).auth || userinfo) out.add(s.name);
  }
  return out;
}

/** The fields an install state adds to a catalog entry (the owner view only). */
const INSTALL_FIELDS = ['install', 'installed', 'installedVersion', 'installing'] as const;

/**
 * The `catalog` view of an aggregated catalog: the entries of public sources
 * and the seed, featured and categories as they are, and each public source's
 * status without its error text. Never an install state.
 */
export function generalCatalog(cat: Catalog, privateSources: ReadonlySet<string>): Catalog & { access: 'catalog' } {
  const apps = cat.apps
    .filter((a) => !privateSources.has(a.sourceName))
    .map((a) => {
      const e = { ...a } as Record<string, unknown>;
      for (const f of INSTALL_FIELDS) delete e[f];
      return e as unknown as Catalog['apps'][number];
    });
  const ids = new Set(apps.map((a) => a.id));
  return {
    schema: cat.schema,
    apps,
    featured: cat.featured.filter((id) => ids.has(id)),
    categories: cat.categories,
    sources: cat.sources.filter((s) => !privateSources.has(s.name)).map(({ error: _error, ...s }) => s),
    ...(cat.syncedAt ? { syncedAt: cat.syncedAt } : {}),
    ...(cat.stale ? { stale: true } : {}),
    access: 'catalog',
  };
}

/** Optional paging (`?limit=&offset=`): absent, the whole list, as before. */
export interface Page { offset: number; limit: number }

export function pageOf(url: URL): Page | null | { error: string } {
  const l = url.searchParams.get('limit');
  const o = url.searchParams.get('offset');
  if (l === null && o === null) return null;
  const limit = l === null ? 100 : Number(l);
  const offset = o === null ? 0 : Number(o);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500 || !Number.isInteger(offset) || offset < 0) {
    return { error: 'limit must be 1..500 and offset a non-negative integer' };
  }
  return { offset, limit };
}

export function paged<T extends { apps: unknown[] }>(doc: T, page: Page | null): T | (T & { page: Page & { total: number; next: number | null } }) {
  if (!page) return doc;
  const total = doc.apps.length;
  const end = page.offset + page.limit;
  return { ...doc, apps: doc.apps.slice(page.offset, end), page: { ...page, total, next: end < total ? end : null } };
}
