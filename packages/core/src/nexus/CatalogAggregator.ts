/**
 * CatalogAggregator — merges every registered Nexus source into one browsable
 * catalog for the app store. Supersedes the single-URL IndexClient: instead of
 * one curated index.yaml, it fans out over the sources config and combines:
 *
 *   • 'oci'       → `oras repo ls` + `oras manifest fetch :latest` per repo,
 *                   reading storefront metadata from the artifact annotations
 *                   (self-describing registry — no separate index needed).
 *   • 'git-index' → fetch/clone the repo's `index.yaml` (IndexDocument shape).
 *   • 'git-app'   → the manifest snapshot captured at registration.
 *
 * Resilience mirrors IndexClient: every source is fetched independently, never
 * throws, and falls back to its last good disk cache on failure. A per-source
 * `ok`/`error` line is reported in the result so the UI can show which sources
 * are degraded. The bundled seed (category taxonomy) is merged last.
 *
 * Merge rule: sources are visited in ascending `priority`; the FIRST source to
 * provide a given app id wins (lower priority number = higher precedence).
 */
import { GIT_PROTOCOLS } from '../patches/index.js';
import { readInfraPolicy, refusePublic } from '../infra/index.js';
import { renderDigest } from '../infra/index.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import * as YAML from 'yaml';
import type { IndexDocument, IndexEntry } from './types.js';
import { seedIndex } from './defaultIndex.js';
import { parseStoreAnnotations } from './ociMetadata.js';
import { listingScreenshotUrls, readListingAsync, type Listing } from './OciListing.js';
import { orasFlagsForUrl, orasHostFromUrl } from './RegistryConfig.js';
import { artifactTypeOf, OrasAuthError, orasAsync } from './RegistryAuth.js';
import { catalogRepo, readOciCatalogAsync } from './OciCatalog.js';
import {
  DEFAULT_APP_REPO_PREFIX, OFFICIAL_INDEX_URL, sortedSources,
  type GitIndexSource, type OciSource, type SourceEntry, type SourcesConfig,
} from './SourcesConfig.js';

/** How long a source's fetched entries stay usable on disk before we go back
 *  to the network. This is the layer that protects the network, so it is the
 *  one that decides how stale a catalogue can be. An index is a few kB behind
 *  a CDN, so a minute costs nothing and keeps "new app appears in the store"
 *  measured in seconds rather than tens of minutes. */
const CACHE_TTL_MS      = 60 * 1000;        // 1 min

/** How long the in-memory aggregate is reused before re-reading the per-source
 *  disk caches. Its only job is to stop a burst of requests re-parsing the same
 *  small JSON files; it must NOT outlive the disk TTL, or it silently becomes
 *  the real cache and the one below it never gets consulted. */
const MEMO_TTL_MS       = 15 * 1000;        // 15 s
const FETCH_TIMEOUT_MS  = 10_000;
const ORAS_TIMEOUT_MS   = 15_000;
const MAX_REPOS_PER_OCI = 200;
const OCI_PARALLEL = 6;                     // registry reads in flight per source              // defensive cap on N+1 fetches

/** One aggregated app, with attribution back to the source that provided it. */
export interface CatalogEntry extends IndexEntry {
  /** Name of the source (config entry) this came from. */
  sourceName: string;
  sourceKind: SourceEntry['kind'] | 'seed';
  /** Latest known version (OCI: from the artifact's version annotation). */
  version?: string;
  /** Detail-page body (OCI: release annotation, overridden by the listing). */
  longDescription?: string;
  license?: string;
  /** What the app asks for, from the manifest a release carries (OCI). */
  requires?: AppRequirements;
}

/** The parts of a manifest a user weighs before installing. */
export interface AppRequirements {
  sandbox?:      string;
  componentType?: string;
  permissions:   string[];
  tools:         string[];
  services:      Array<{ name: string; image: string }>;
  provides:      Array<{ name: string; kind: string }>;
  dependencies:  Array<{ appId: string; required: boolean }>;
  /** `consumes: ["*"]`: it wants to discover every provider and may ask for access (never a grant). Set only when true. */
  consumesAll?:  true;
}

/** Summarise a (possibly partial, older-schema) manifest. */
export function manifestRequirements(m: unknown): AppRequirements | undefined {
  if (!m || typeof m !== 'object') return undefined;
  const r = m as Record<string, unknown>;
  const arr = (k: string): unknown[] => (Array.isArray(r[k]) ? r[k] as unknown[] : []);
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  return {
    sandbox: str(r['sandbox']),
    componentType: str(r['componentType']),
    permissions: arr('permissions').map((p) => (typeof p === 'string' ? p : str((p as { name?: unknown })?.name) ?? '')).filter(Boolean),
    tools: arr('tools').filter((t): t is string => typeof t === 'string'),
    services: arr('services').flatMap((sv) => {
      const o = sv as { name?: unknown; image?: unknown };
      return typeof o?.name === 'string' && typeof o?.image === 'string' ? [{ name: o.name, image: o.image }] : [];
    }),
    provides: arr('provides').flatMap((pv) => {
      const o = pv as { name?: unknown; kind?: unknown };
      return typeof o?.name === 'string' ? [{ name: o.name, kind: str(o.kind) ?? '' }] : [];
    }),
    dependencies: arr('dependencies').flatMap((d) => {
      const o = d as { appId?: unknown; required?: unknown };
      return typeof o?.appId === 'string' ? [{ appId: o.appId, required: o.required !== false }] : [];
    }),
    ...(arr('consumes').includes('*') ? { consumesAll: true as const } : {}),
  };
}

/** Per-source fetch outcome, surfaced so the UI can flag degraded sources. */
export interface SourceStatus {
  name:  string;
  kind:  SourceEntry['kind'];
  ok:    boolean;
  apps:  number;
  error?: string;
  /** When the entries served for this source were synced from it (ms epoch); absent when it has none. */
  fetchedAt?: number;
  /** The entries are the last known good ones, not a sync within CACHE_TTL_MS (RP35-P1 freshness). */
  stale?: boolean;
}

/** The merged, browsable catalog. Additive superset of IndexDocument. */
export interface Catalog {
  schema:     number;
  apps:       CatalogEntry[];
  featured:   string[];
  categories: IndexDocument['categories'];
  sources:    SourceStatus[];
  /** The oldest sync among the sources that have entries (ms epoch): how fresh the whole catalog is at worst. */
  syncedAt?:  number;
  /** Some source is served from its last known good entries (offline, or revalidating after a restart). */
  stale?:     boolean;
}

/** One source's entries as last synced, from its disk cache (the persistent local catalog). */
interface CachedSource { ts: number; entries: CatalogEntry[] }

/**
 * What a source's cache belongs to: its kind, address and login (never the
 * priority). A cache synced under another configuration of the same name (a
 * login added or removed, the URL changed, deleted and re-added) is no longer
 * that source's last known good listing, and is never served (RP35-P1: a
 * private listing must not survive as a public one).
 */
export function sourceFingerprint(src: SourceEntry): string {
  const { name: _n, priority: _p, ...rest } = src as SourceEntry & Record<string, unknown>;
  const canon = JSON.stringify(Object.keys(rest).sort().map((k) => [k, rest[k]]));
  return createHash('sha256').update(canon).digest('hex').slice(0, 32);
}

type SourceResult = { ok: boolean; entries: CatalogEntry[]; featured?: string[]; error?: string; fetchedAt?: number; stale?: boolean; denied?: boolean };

// ─── D-A: the infra policy is authoritative on every catalog read ─────────
// Owner decision D-A (a), 2026-12-23: deny overrides last-known-good. A source
// the current D94 infra policy refuses lists nothing: not from a fresh fetch,
// not from its disk cache within the TTL, not as the stale fallback, not as
// the last known good catalog after a restart, and not from an in-memory
// aggregate taken while it was still allowed. The refusal is decided by ONE
// rule (catalogSourceRefusals), which loadGitIndexDoc uses as well, and it is
// re-evaluated on every read; the cache files are kept, so a source allowed
// again lists its entries without a special path.

const OFFICIAL_INDEX_WHAT = 'the default Nexus store index';
const OFFICIAL_INDEX_FIX  = 'set endpoints.nexusIndex to an internal mirror of the store, or remove the official source';

/** Whether the infra policy governs this source at all (D94 IC-6: the built-in public
 *  store index while an infrastructure config is rendered; a configured
 *  endpoints.nexusIndex is not public, it replaces the URL in SourcesConfig). */
function policyGoverned(src: SourceEntry, configured: boolean): boolean {
  return configured && src.kind === 'git-index' && src.url === OFFICIAL_INDEX_URL;
}

/** The one infra switch the catalog obeys (infra InfraPolicy.publicFallback). */
export type PublicFallbackPolicy = { publicFallback: 'allow' | 'deny' };

export interface CatalogPolicyDeps {
  /** The running system's infra policy (default readInfraPolicy, which already reads an unavailable store as deny). */
  readPolicy?: () => Promise<PublicFallbackPolicy>;
  /** Whether an infrastructure config is rendered (default renderDigest() !== null). */
  configured?: () => boolean;
}

/**
 * The sources the current infra policy refuses, by name, with the refusal message.
 * Fail closed: a policy that cannot be read refuses every governed source. The
 * policy is read only when some source is governed.
 */
export async function catalogSourceRefusals(sources: readonly SourceEntry[], deps: CatalogPolicyDeps = {}): Promise<Map<string, string>> {
  const refused = new Map<string, string>();
  let configured: boolean;
  try { configured = (deps.configured ?? (() => renderDigest() !== null))(); } catch { configured = true; }
  const governed = sources.filter((src) => policyGoverned(src, configured));
  if (governed.length === 0) return refused;
  let policy: PublicFallbackPolicy;
  // @security-control infra-public-fallback
  try { policy = await (deps.readPolicy ?? readInfraPolicy)(); } catch { policy = { publicFallback: 'deny' }; }
  for (const src of governed) {
    try { refusePublic(policy, OFFICIAL_INDEX_WHAT, src.url, OFFICIAL_INDEX_FIX); }
    catch (err) { refused.set(src.name, (err as Error).message || 'refused by the infra policy'); }
  }
  return refused;
}

/** A refused source's result: no entries from any source of them, no sync time. */
const refusedResult = (error: string): SourceResult => ({ ok: false, entries: [], error, denied: true });

/** What a catalog was built from: re-merged under the policy of the moment it is served. */
interface CatalogBasis {
  ordered: SourceEntry[];
  results: SourceResult[];
  /** The refused source names the results were built under (refusalKey). */
  key: string;
  bySource: Map<string, Map<string, CatalogEntry>>;
}
const refusalKey = (refused: Map<string, string>): string => [...refused.keys()].sort().join('\n');

export interface CatalogAggregatorOpts {
  rootDataDir: string;
  /** Live getter so config changes (add/remove source) take effect without
   *  reconstructing the aggregator. */
  getSources: () => SourcesConfig;
  /** D-A: the infra policy (tests inject it); default the running system's. */
  policy?: CatalogPolicyDeps;
}

export class CatalogAggregator {
  private readonly cacheDir: string;
  private readonly getSources: () => SourcesConfig;
  /** In-memory memo of the last full aggregation, and when it was taken.
   *
   *  The timestamp is the point. Without it, get() returned the first
   *  aggregation for the entire life of the process: the disk TTL below was
   *  unreachable, and a store that had been open since boot never showed an
   *  app added afterwards. It looked like a caching policy and behaved like a
   *  snapshot. */
  private memo: Catalog | null = null;
  private memoAt = 0;
  /** What each catalog this aggregator built came from (its per-source results and
   *  the refusals they were built under), so a served catalog is always re-checked
   *  against the policy of the moment, and lookupIn reads the same view. */
  private readonly basis = new WeakMap<Catalog, CatalogBasis>();
  private readonly policyDeps: CatalogPolicyDeps;

  constructor(opts: CatalogAggregatorOpts) {
    this.cacheDir   = join(opts.rootDataDir, 'nexus', 'sources');
    this.getSources = opts.getSources;
    this.policyDeps = opts.policy ?? {};
  }

  private refusals(sources: readonly SourceEntry[]): Promise<Map<string, string>> {
    return catalogSourceRefusals(sources, this.policyDeps);
  }

  /**
   * D-A: every catalog leaves this class through here. When the refusals of the
   * moment differ from those it was built under, it is re-merged with each refused
   * source emptied (a lower-priority source of the same id then wins, as in a
   * fresh aggregation), the memo is dropped, and one aggregation is started under
   * the current policy (a source allowed again lists its entries after it).
   */
  private async served(c: Catalog): Promise<Catalog> {
    const b = this.basis.get(c);
    if (!b) return c;
    const refused = await this.refusals(b.ordered);
    if (refusalKey(refused) === b.key) return c;
    const view = this.merge(b.ordered, b.results.map((r, i) => {
      const msg = refused.get(b.ordered[i]!.name);
      return msg !== undefined ? refusedResult(msg) : r;
    }), refusalKey(refused));
    if (this.memo === c) {
      this.invalidate();
      this.reaggregate(false).catch(() => undefined);
    }
    return view;
  }

  /**
   * Aggregated catalog, using per-source disk caches when fresh.
   *
   * Stale-while-revalidate: once the memo is older than its TTL the caller
   * gets it right away and one re-aggregation runs in the background
   * (concurrent callers share it). Only the very first read — or one after
   * invalidate() / a sources change — waits for the sources. The store polls
   * this; a page must never wait on a registry round-trip to get an answer.
   */
  async get(): Promise<Catalog> {
    return this.served(await this.current());
  }

  private async current(): Promise<Catalog> {
    if (this.memo && Date.now() - this.memoAt < MEMO_TTL_MS) return this.memo;
    // RP35-P1: after a restart (no memo) the persistent local catalog answers at
    // once, marked stale, while one sync revalidates it. Only a source with no
    // cache at all (an empty catalog) makes this read wait for the sync.
    if (!this.memo) {
      const known = await this.lastKnownGood();
      if (known) {
        this.memo = known;
        this.memoAt = 0;
        this.reaggregate(false).catch(() => undefined);
        return known;
      }
    }
    const next = this.reaggregate(false);
    if (this.memo) { next.catch(() => undefined); return this.memo; }
    return next;
  }

  /** Force every source to re-fetch, bypassing caches. */
  async refresh(): Promise<Catalog> {
    return this.served(await this.reaggregate(true));
  }

  /**
   * One background sync (startup, periodic): re-fetches each source whose
   * cache is older than CACHE_TTL_MS and keeps the last known good entries of
   * one that fails. Shares a sync already running.
   */
  async sync(): Promise<Catalog> {
    return this.served(await this.reaggregate(false));
  }

  /**
   * The catalog from the disk caches alone, whatever their age (no network),
   * or null when some allowed source has never been synced (nothing to show for
   * it). A source the infra policy refuses lists nothing, whatever its cache holds.
   */
  private async lastKnownGood(): Promise<Catalog | null> {
    const ordered = sortedSources(this.getSources());
    if (ordered.length === 0) return null;
    const refused = await this.refusals(ordered);
    const results: SourceResult[] = [];
    for (const src of ordered) {
      const msg = refused.get(src.name);
      if (msg !== undefined) { results.push(refusedResult(msg)); continue; }
      const rec = this.readCacheRecord(src);
      if (!rec) return null;
      results.push({ ok: true, entries: rec.entries, fetchedAt: rec.ts, stale: Date.now() - rec.ts >= CACHE_TTL_MS });
    }
    return this.merge(ordered, results, refusalKey(refused));
  }

  private inflight: { force: boolean; gen: number; p: Promise<Catalog> } | null = null;
  /** Bumped by invalidate()/bustSource(): an aggregation started before never becomes the memo, nor is it shared. */
  private gen = 0;
  /** One aggregation at a time; a forced one never reuses a cached run. */
  private reaggregate(force: boolean): Promise<Catalog> {
    if (this.inflight && this.inflight.gen === this.gen && (this.inflight.force || !force)) return this.inflight.p;
    const gen = this.gen;
    const p = this.aggregate(force)
      .then((c) => { if (gen === this.gen) { this.memo = c; this.memoAt = Date.now(); } return c; })
      .finally(() => { if (this.inflight?.p === p) this.inflight = null; });
    this.inflight = { force, gen, p };
    return p;
  }

  /** Drop the in-memory memo (keeps disk caches) so the next `get()`
   *  re-aggregates against the current sources config. Cheap — no I/O. */
  invalidate(): void {
    this.gen++;
    this.memo = null;
    this.memoAt = 0;
  }

  /** Drop the memo + one source's disk cache so the next read re-fetches it.
   *  Called after a publish so the store reflects the new app immediately. */
  bustSource(name: string): void {
    this.gen++;
    this.memo = null;
    this.memoAt = 0;
    try {
      const p = this.cachePath(name);
      if (existsSync(p)) writeFileSync(p, JSON.stringify({ ts: 0, entries: [] }));
    } catch { /* best-effort */ }
  }

  async lookup(id: string): Promise<CatalogEntry | null> {
    const cat = await this.get();
    return cat.apps.find((a) => a.id === id) ?? null;
  }

  /** An app as one particular source lists it — even when a higher-priority
   *  source shadows that id in the merged catalog. Used by updates, so an app
   *  installed from a private store keeps updating from it. */
  async lookupIn(id: string, sourceName: string): Promise<CatalogEntry | null> {
    const cat = await this.get();
    return this.basis.get(cat)?.bySource.get(sourceName)?.get(id) ?? null;
  }

  async search(query: string): Promise<CatalogEntry[]> {
    const cat = await this.get();
    const q = query.toLowerCase().trim();
    if (!q) return cat.apps;
    return cat.apps.filter((a) => {
      const hay = [a.id, a.name, a.description ?? '', ...(a.tags ?? [])]
        .join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  async featured(): Promise<CatalogEntry[]> {
    const cat = await this.get();
    const ids = new Set(cat.featured);
    return cat.apps.filter((a) => ids.has(a.id));
  }

  // ─── Aggregation ────────────────────────────────────────────────────────
  private async aggregate(force: boolean): Promise<Catalog> {
    const ordered = sortedSources(this.getSources());
    // D-A: a refused source is neither fetched nor read from its cache (no TTL hit, no stale fallback).
    const refused = await this.refusals(ordered);
    const results: SourceResult[] = [];
    for (const src of ordered) {
      const msg = refused.get(src.name);
      results.push(msg !== undefined ? refusedResult(msg) : await this.fetchSource(src, force));
    }
    return this.merge(ordered, results, refusalKey(refused));
  }

  /** The merged catalog of each source's result (same order as `ordered`), built under the refusals `key`. */
  private merge(ordered: SourceEntry[], results: SourceResult[], key: string): Catalog {
    const byId = new Map<string, CatalogEntry>();
    const featured: string[] = [];
    const statuses: SourceStatus[] = [];

    const bySource = new Map<string, Map<string, CatalogEntry>>();
    for (const [i, src] of ordered.entries()) {
      const res = results[i]!;
      statuses.push({
        name: src.name, kind: src.kind, ok: res.ok, apps: res.entries.length, error: res.error,
        ...(res.fetchedAt ? { fetchedAt: res.fetchedAt } : {}), ...(res.stale ? { stale: true } : {}),
      });
      bySource.set(src.name, new Map(res.entries.map((e) => [e.id, e])));
      for (const e of res.entries) {
        if (!byId.has(e.id)) byId.set(e.id, e);   // first (highest-priority) wins
      }
      for (const f of res.featured ?? []) {
        if (!featured.includes(f)) featured.push(f);
      }
    }


    // Merge the bundled seed LAST: only its categories (always) and any apps/
    // featured it declares that no live source already provided.
    const seed = seedIndex();
    for (const e of seed.apps) {
      if (!byId.has(e.id)) byId.set(e.id, { ...e, sourceName: 'seed', sourceKind: 'seed' });
    }
    for (const f of seed.featured) if (!featured.includes(f)) featured.push(f);

    // Union categories: seed taxonomy + any category slugs surfaced by apps.
    const categories = [...seed.categories];
    const catSlugs = new Set(categories.map((c) => c.slug));
    for (const e of byId.values()) {
      for (const c of e.categories ?? []) {
        if (!catSlugs.has(c)) { categories.push({ slug: c, label: titleCase(c) }); catSlugs.add(c); }
      }
    }

    const synced = statuses.filter((st) => st.apps > 0 && st.fetchedAt).map((st) => st.fetchedAt!);
    const catalog: Catalog = {
      schema:   1,
      apps:     [...byId.values()],
      featured: featured.filter((id) => byId.has(id)),
      categories,
      sources:  statuses,
      ...(synced.length ? { syncedAt: Math.min(...synced) } : {}),
      ...(statuses.some((st) => st.stale) ? { stale: true } : {}),
    };
    this.basis.set(catalog, { ordered, results, key, bySource });
    return catalog;
  }

  /** Fetch one source, with disk-cache fallback. Never throws. */
  private async fetchSource(src: SourceEntry, force: boolean): Promise<SourceResult> {
    if (!force) {
      const cached = this.readCacheRecord(src);
      if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return { ok: true, entries: cached.entries, fetchedAt: cached.ts };
    }
    try {
      let entries: CatalogEntry[];
      let featured: string[] | undefined;
      switch (src.kind) {
        case 'oci':       entries = await this.fetchOciCatalog(src, this.readCacheRecord(src)?.entries ?? []); break;
        case 'git-index': ({ entries, featured } = await this.fetchGitIndexCatalog(src)); break;
        case 'git-app':   entries = this.fetchGitAppEntry(src); break;
      }
      const fetchedAt = this.writeCache(src, entries);
      return { ok: true, entries, featured, fetchedAt };
    } catch (err) {
      const msg = (err as Error).message;
      // Degrade to the last known good entries when available, otherwise report empty+error.
      const stale = this.readCacheRecord(src);
      if (stale) return { ok: false, entries: stale.entries, error: `${msg} (using stale cache)`, fetchedAt: stale.ts, stale: true };
      return { ok: false, entries: [], error: msg };
    }
  }

  // ─── OCI source ─────────────────────────────────────────────────────────
  /** `previous`: the source's last cached entries — what a repo that cannot
   *  be read right now keeps showing, instead of vanishing from the store. */
  private async fetchOciCatalog(src: OciSource, previous: CatalogEntry[] = []): Promise<CatalogEntry[]> {
    const host = orasHostFromUrl(src.url);
    const flags = orasFlagsForUrl(src.url);
    const prefix = (src.appRepoPrefix ?? DEFAULT_APP_REPO_PREFIX).replace(/\/+$/, '');

    // Which repos hold apps: the source's catalog artifact (OciCatalog — the
    // only list on registries without /v2/_catalog, e.g. GitLab) merged with
    // `oras repo ls <host>` where the registry allows it. Only when neither
    // answers is the source down. orasAsync adds the source's login
    // (private registries) — RegistryAuth.ts.
    const found = new Set<string>();
    // Everything here is async (orasAsync): a remote registry answering slowly
    // must not freeze the shell for everyone while the store refreshes.
    const catalog = await readOciCatalogAsync({ host, prefix, flags });
    for (const a of catalog?.apps ?? []) found.add(a.repo);
    try {
      const listOut = (await orasAsync(['repo', 'ls', host, ...flags], { timeout: ORAS_TIMEOUT_MS })).toString();
      for (const r of listOut.split('\n').map((x) => x.trim()).filter(Boolean)) {
        if (r.startsWith(`${prefix}/`)) found.add(r);
      }
    } catch (err) {
      // A registry that refuses /v2/_catalog to every login (GitLab:
      // "Type:registry Name:catalog") just has no apps listed yet when the
      // catalog artifact is missing too — empty, not down. The login itself
      // was checked when the source was added (RegistryProbe).
      const catalogApiRefused = err instanceof OrasAuthError
        && /Name:catalog\b[^\]]*Type:registry|registry:catalog/i.test(err.message);
      if (!catalog && !catalogApiRefused) throw err;
    }
    found.delete(catalogRepo(prefix));
    const repos = [...found].slice(0, MAX_REPOS_PER_OCI);

    const previousByRef = new Map(previous.filter((e) => e.sources.oci).map((e) => [e.sources.oci!.ref, e]));
    const readRepo = async (repo: string): Promise<CatalogEntry | null> => {
      let raw: string;
      try {
        raw = (await orasAsync(['manifest', 'fetch', `${host}/${repo}:latest`, ...flags],
          { timeout: ORAS_TIMEOUT_MS })).toString();
      } catch {
        // Unreadable right now (a timeout, a rate limit, a registry hiccup) is
        // not "gone" — dropping it would hide the app from the store and from
        // installs until the next refresh. Keep what the last read listed for
        // this repo; a repo with no :latest yet had nothing there.
        return previousByRef.get(`${host}/${repo}`) ?? null;
      }
      try {
        const manifest = JSON.parse(raw) as {
          artifactType?: string; annotations?: Record<string, string>; config?: { mediaType?: string };
        };
        // Only surface artifacts published as Aura apps.
        const type = artifactTypeOf(manifest);
        if (type && !type.startsWith('application/vnd.aura.app')) return null;
        const meta = parseStoreAnnotations(manifest.annotations);
        const id = meta.id ?? repo.slice(prefix.length + 1);
        if (!id) return null;
        // The listing (OciListing.ts) holds screenshots + edited texts apart
        // from releases; it wins over the release annotations when present.
        let listing: Listing | null = null;
        try { listing = await readListingAsync({ host, repo, flags }); } catch { /* unreadable: release data only */ }
        const lm = listing?.meta ?? {};
        const shots = listing && listing.screenshots.length
          ? listingScreenshotUrls(listing, src.name, id)
          : (meta.screenshots ?? []);
        return {
          id,
          ...(meta.originId ? { originId: meta.originId } : {}),
          name:        meta.name ?? id,
          description: lm.description ?? meta.description,
          longDescription: lm.longDescription ?? meta.longDescription,
          icon:        meta.icon,
          publisher:   lm.publisher ?? meta.publisher,
          homepage:    lm.homepage ?? meta.homepage,
          license:     meta.license,
          categories:  meta.category ? [meta.category] : [],
          tags:        lm.tags ?? meta.tags ?? [],
          screenshots: shots,
          sources:     { oci: { ref: `${host}/${repo}` } },
          sourceName:  src.name,
          sourceKind:  'oci',
          version:     meta.version,
          requires:    manifestRequirements(meta.manifest),
        };
      } catch { return null; /* not an Aura app manifest */ }
    };
    // A few repos at a time: quick on a remote registry, gentle on a small one.
    const entries: CatalogEntry[] = [];
    const results = new Array<CatalogEntry | null>(repos.length).fill(null);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(OCI_PARALLEL, repos.length) }, async () => {
      while (next < repos.length) { const i = next++; results[i] = await readRepo(repos[i]!); }
    }));
    for (const e of results) if (e) entries.push(e);
    return entries;
  }

  // ─── git-index source ───────────────────────────────────────────────────
  private async fetchGitIndexCatalog(
    src: GitIndexSource,
  ): Promise<{ entries: CatalogEntry[]; featured: string[] }> {
    const doc = await loadGitIndexDoc(src);
    const entries: CatalogEntry[] = doc.apps.map((e) => ({
      ...e,
      sourceName: src.name,
      sourceKind: 'git-index' as const,
    }));
    return { entries, featured: doc.featured };
  }

  // ─── git-app source ─────────────────────────────────────────────────────
  private fetchGitAppEntry(src: import('./SourcesConfig.js').GitAppSource): CatalogEntry[] {
    const m = src.appMeta;
    if (!m) return [];
    return [{
      id:          m.id,
      ...(m.originId ? { originId: m.originId } : {}),
      name:        m.name,
      description: m.description,
      icon:        m.icon,
      categories:  m.category ? [m.category] : [],
      tags:        [],
      sources:     { git: { ref: normaliseGitRef(src.url), 'default-branch': src.ref } },
      sourceName:  src.name,
      sourceKind:  'git-app',
      version:     m.version,
    }];
  }

  // ─── Disk cache ─────────────────────────────────────────────────────────
  private cachePath(name: string): string {
    return join(this.cacheDir, `${sanitize(name)}.json`);
  }

  /**
   * A source's last synced entries and when (any age), or null when it has none:
   * no file, unreadable, busted (`ts: 0`, bustSource: the next read must sync),
   * or synced under another configuration of that name (`fp`, sourceFingerprint;
   * a file without one, from before RP35-P1, counts as another: one sync). A
   * `ts` in the future (clock skew) counts as now.
   */
  private readCacheRecord(src: SourceEntry): CachedSource | null {
    const p = this.cachePath(src.name);
    if (!existsSync(p)) return null;
    try {
      const parsed = JSON.parse(readFileSync(p, 'utf-8')) as { ts?: unknown; fp?: unknown; entries?: CatalogEntry[] };
      if (!Array.isArray(parsed.entries) || typeof parsed.ts !== 'number' || parsed.ts <= 0) return null;
      if (parsed.fp !== sourceFingerprint(src)) return null;
      return { ts: Math.min(parsed.ts, Date.now()), entries: parsed.entries };
    } catch {
      return null;
    }
  }

  /** Persist a source's entries with its configuration's fingerprint; returns the sync time recorded. */
  private writeCache(src: SourceEntry, entries: CatalogEntry[]): number {
    const ts = Date.now();
    try {
      mkdirSync(this.cacheDir, { recursive: true });
      writeFileSync(this.cachePath(src.name), JSON.stringify({ ts, fp: sourceFingerprint(src), entries }));
    } catch { /* best-effort */ }
    return ts;
  }
}

// ─── git-index document loading (reused by the shell validation route) ─────
/** Fetch + parse a git-index source's index.yaml. Throws on unreachable /
 *  unparseable — the aggregator catches and degrades; the POST validator
 *  surfaces the error to reject a bad registration. */
export async function loadGitIndexDoc(src: GitIndexSource): Promise<IndexDocument> {
  // D94 IC-6: the built-in public store index is refused under infra-public-fallback=deny
  // (a configured endpoints.nexusIndex is not public: it replaces the URL in SourcesConfig).
  // D-A: the same rule the aggregator applies to every read (policyGoverned).
  if (policyGoverned(src, renderDigest() !== null)) {
    refusePublic(await readInfraPolicy(), OFFICIAL_INDEX_WHAT, src.url, OFFICIAL_INDEX_FIX);
  }
  const text = /\.ya?ml$/i.test(src.url)
    ? await fetchYamlUrl(src.url)
    : cloneAndReadIndex(src.url, src.ref);
  return parseIndexDoc(text);
}

async function fetchYamlUrl(url: string): Promise<string> {
  // Ask any cache in front of the index to revalidate rather than answer from
  // its own copy: a store index on GitHub Pages comes back with
  // cache-control max-age=600, which would otherwise stack a second ten-minute
  // window on top of ours.
  //
  // Measured, so the expectation here is honest: Fastly, which fronts Pages,
  // IGNORES a client no-cache and still answers x-cache: HIT. CDNs generally
  // do, or any client could bust their cache at will. The header stays because
  // it is the correct instruction to intermediaries that DO honour it, such as
  // a proxy between an AuraOS box and the internet.
  //
  // Pages purges its own edge on deploy, so a merged PR shows up almost at
  // once regardless; max-age is the ceiling, not the usual case.
  const res = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { 'cache-control': 'no-cache', pragma: 'no-cache' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.text();
}

function cloneAndReadIndex(url: string, ref?: string): string {
  const tmp = join('/tmp', `aura-gitindex-${Date.now()}-${Math.floor(process.hrtime()[1] % 1e6)}`);
  const args = ['clone', '--depth', '1'];
  if (ref) args.push('--branch', ref);
  args.push('--', url, tmp);
  try {
    execFileSync('git', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, env: { ...process.env, ...GIT_PROTOCOLS } });
    const p = join(tmp, 'index.yaml');
    if (!existsSync(p)) throw new Error(`no index.yaml at repo root of ${url}`);
    return readFileSync(p, 'utf-8');
  } finally {
    try { execFileSync('rm', ['-rf', tmp]); } catch { /* best-effort */ }
  }
}

function parseIndexDoc(text: string): IndexDocument {
  const raw = YAML.parse(text) as Partial<IndexDocument> | null;
  if (!raw || typeof raw !== 'object') throw new Error('index.yaml is empty or not an object');
  return {
    schema:     raw.schema ?? 1,
    apps:       Array.isArray(raw.apps)       ? raw.apps       : [],
    featured:   Array.isArray(raw.featured)   ? raw.featured   : [],
    categories: Array.isArray(raw.categories) ? raw.categories : [],
  };
}

// ─── helpers ──────────────────────────────────────────────────────────────
function normaliseGitRef(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/\.git$/, '');
}

function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function titleCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
