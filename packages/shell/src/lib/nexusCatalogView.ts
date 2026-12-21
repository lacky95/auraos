import { NEXUS_APP_ID, OFFICIAL_INDEX_URL, type Catalog, type SourcesConfig } from '@aura/core';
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
 *            catalog only, from sources it is provably public (publicSourceNames); no install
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
    const relayedForOwner = access.relayedFor === 'owner';
    if (isTrustedOwnerAgent(p, deps as Parameters<typeof isTrustedOwnerAgent>[1], { relayedForOwner })) return { view: 'owner' };
    if (p.appId === NEXUS_APP_ID && deps.isTrustedSystemCopy(NEXUS_APP_ID) === true) return { view: 'catalog' };
  }
  return { status: 403, error: 'owner-required', message: 'The store catalog is the owner\'s, or the Nexus app\'s own catalog read.' };
}

/** An http(s) URL without credentials in it, or null. */
function plainHttpUrl(url: unknown): URL | null {
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password ? u : null;
  } catch { return null; }
}

/**
 * The sources whose listing the kernel reads with no credential at all: only
 * these reach the `catalog` view (an allowlist: anything not provably public
 * is the owner's). Public: an OCI registry without a login, on a host no other
 * source holds a login for (oras would use it), at a URL without credentials;
 * the official store index; a git-index read as a plain https YAML URL
 * without credentials. Never public: a git-index that is cloned (the shell's
 * git may hold credentials for it), a git-app (registered from a repository
 * that may be private), anything with credentials in its URL. The bundled
 * seed (`sourceName: 'seed'`) is public.
 */
export function publicSourceNames(cfg: SourcesConfig): Set<string> {
  // An OCI source may be written without a scheme (`reg.example:5000`): read it as https.
  const ociUrl = (raw: unknown): URL | null =>
    plainHttpUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(String(raw)) ? raw : `https://${String(raw)}`);
  const hostOf = (raw: unknown): string => {
    try { return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(String(raw)) ? String(raw) : `https://${String(raw)}`).host; } catch { return String(raw); }
  };
  const loginHosts = new Set<string>();
  for (const s of cfg.sources) if ((s as { auth?: unknown }).auth) loginHosts.add(hostOf((s as { url?: unknown }).url));
  const out = new Set<string>();
  for (const s of cfg.sources) {
    const raw = (s as { url?: unknown }).url;
    if (s.kind === 'oci') {
      const u = ociUrl(raw);
      if (u && !(s as { auth?: unknown }).auth && !loginHosts.has(u.host)) out.add(s.name);
    } else if (s.kind === 'git-index') {
      const u = plainHttpUrl(raw);
      if (raw === OFFICIAL_INDEX_URL || (u && u.protocol === 'https:' && /\.ya?ml$/i.test(u.pathname))) out.add(s.name);
    }
  }
  return out;
}

/** The fields an install state adds to a catalog entry (the owner view only). */
const INSTALL_FIELDS = ['install', 'installed', 'installedVersion', 'installing'] as const;

/**
 * The `catalog` view of an aggregated catalog: the entries of public sources
 * (publicSourceNames) and the seed; featured, categories and freshness only as
 * those entries and sources give them; each public source's status without its
 * error text. Never an install state.
 */
export function generalCatalog(cat: Catalog, publicSources: ReadonlySet<string>): Catalog & { access: 'catalog' } {
  // The bundled seed by its kind, never by name: an owner's source may be called "seed".
  const apps = cat.apps
    .filter((a) => a.sourceKind === 'seed' || (publicSources.has(a.sourceName) && a.sourceKind !== 'seed'))
    .map((a) => {
      const e = { ...a } as Record<string, unknown>;
      for (const f of INSTALL_FIELDS) delete e[f];
      return e as unknown as Catalog['apps'][number];
    });
  const ids = new Set(apps.map((a) => a.id));
  const used = new Set(apps.flatMap((a) => a.categories ?? []));
  const sources = cat.sources.filter((s) => publicSources.has(s.name)).map(({ error: _error, ...s }) => s);
  const synced = sources.filter((s) => s.apps > 0 && s.fetchedAt).map((s) => s.fetchedAt!);
  return {
    schema: cat.schema,
    apps,
    featured: cat.featured.filter((id) => ids.has(id)),
    categories: cat.categories.filter((c) => used.has(c.slug)),
    sources,
    ...(synced.length ? { syncedAt: Math.min(...synced) } : {}),
    ...(sources.some((s) => s.stale) ? { stale: true } : {}),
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
