import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import chokidar from 'chokidar';
import { AppManifestSchema, type AppManifest } from '../types/manifest.js';
import { OsEventBus } from '../ipc/OsEventBus.js';
import type { ScopeDefinition, ScopeId, ScopedManifest } from '../scopes/types.js';
import type { ManifestHostGuard } from '../app-hosts/manifestHostGuard.js';

/** A runtime provider's catalog as a manifest source (ADR 0052 of the native host). */
export interface ProvidedSource {
  /** The runtime whose provider supplies it (becomes `providedBy`). */
  runtime: string;
  /** The scope its apps are installed in (installations are per app and scope). */
  scopeId: ScopeId;
}

/** What `setProvided` changed: app ids that appeared, disappeared, or changed in place. */
export interface ProvidedChange { installed: string[]; removed: string[]; changed: string[] }

/**
 * The app catalog: one manifest per app id, from two kinds of source.
 *
 * - **Scope directories** (`<appsDir>/<id>/app.manifest.json`, watched): the
 *   higher-priority scope wins (user > global > system).
 * - **Provided manifests** (`setProvided`): a runtime provider's catalog,
 *   already projected through the kernel's whitelist (runtimes/remote/
 *   catalog.ts), held in memory, installed in the source's scope.
 *
 * Precedence for one id: a provided manifest wins over directory manifests
 * only when the best directory manifest names the providing runtime as its
 * `sandbox` (a stale copy of that runtime's own app, e.g. a hand-made or
 * generated manifest); any other directory manifest wins, so a provider can
 * never replace an app that runs elsewhere. Each shadowing is logged. Two
 * providers offering one id: the first keeps it.
 */
export class AppRegistry {
  private manifests = new Map<string, ScopedManifest>();
  /** runtime → its provided manifests by id. */
  private readonly provided = new Map<string, Map<string, ScopedManifest>>();
  /** Scopes sorted ascending by priority (0=system, 1=global, 2=user). */
  private readonly scopes: ScopeDefinition[];
  /** Decides which manifest `hosts[]` take effect, however the app arrived. */
  private hostGuard: ManifestHostGuard | null = null;

  constructor(scopes: ScopeDefinition[]) {
    this.scopes = scopes.slice().sort((a, b) => a.priority - b.priority);
  }

  setHostGuard(guard: ManifestHostGuard | null): void {
    this.hostGuard = guard;
  }

  private guarded(m: ScopedManifest): ScopedManifest {
    if (!this.hostGuard) return m;
    const hosts = this.hostGuard.filter(m, this.manifests.values());
    return hosts === m.hosts ? m : { ...m, hosts };
  }

  async init(): Promise<void> {
    // Ensure every scope's appsDir exists BEFORE scanning/watching. The
    // global/user scope dirs (under /data/scopes/…) don't exist on a fresh
    // boot; without this, chokidar tries to watch a missing glob-parent, hits
    // ENOENT, and silently establishes no watch (never re-arming when the dir
    // later appears). Creating them up front makes both the boot scan and the
    // watcher reliable.
    for (const scope of this.scopes) {
      try { mkdirSync(scope.appsDir, { recursive: true }); } catch { /* best-effort */ }
    }

    // Initial scan of all scope dirs in priority order (lower first so higher
    // priority overwrites on conflict when calling mergeForApp).
    for (const scope of this.scopes) {
      await this.scanScope(scope);
    }

    // One chokidar watcher per scope dir.
    for (const scope of this.scopes) {
      const watcher = chokidar.watch(`${scope.appsDir}/*/app.manifest.json`, {
        ignoreInitial: true,
        depth: 1,
      });

      watcher.on('add',    (path) => this.loadManifestFile(path, scope));
      watcher.on('change', (path) => this.loadManifestFile(path, scope));
      watcher.on('unlink', (path) => this.handleUnlink(path, scope));
    }
  }

  private async scanScope(scope: ScopeDefinition): Promise<void> {
    const { readdirSync } = await import('node:fs');
    if (!existsSync(scope.appsDir)) return;
    const entries = readdirSync(scope.appsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        this.loadManifestFile(join(scope.appsDir, entry.name, 'app.manifest.json'), scope);
      }
    }
  }

  private loadManifestFile(manifestPath: string, scope: ScopeDefinition): void {
    if (!existsSync(manifestPath)) return;
    try {
      const raw = JSON.parse(readFileSync(manifestPath, 'utf-8'));
      const base = AppManifestSchema.parse(raw);
      // A provider offers this id: the precedence rule decides (and logs).
      if (this.providedEntry(base.id)) { this.resolve(base.id); return; }
      const candidate = this.guarded({
        ...base,
        scopeId: scope.id,
        appDir:  join(scope.appsDir, base.id),
      });

      const existing = this.manifests.get(base.id);
      // Higher priority scope wins; only update if incoming priority is >= current.
      if (!existing || scope.priority >= this.scopePriority(existing.scopeId)) {
        if (existing && existing.scopeId !== scope.id) {
          console.log(`[AppRegistry] ${base.id}: scope ${scope.id} (priority ${scope.priority}) shadows ${existing.scopeId}`);
        }
        const isNew = !existing || existing.scopeId !== scope.id;
        this.manifests.set(base.id, candidate);
        if (isNew) OsEventBus.emit('app:installed', { appId: base.id });
        console.log(`[AppRegistry] Loaded: ${base.id} v${base.version} (scope=${scope.id})`);
      }
    } catch (err) {
      console.error(`[AppRegistry] Invalid manifest at ${manifestPath}:`, err);
    }
  }

  private handleUnlink(manifestPath: string, scope: ScopeDefinition): void {
    // Find if this scope was the winner for the appId in this path.
    const appId = this.appIdFromPath(manifestPath, scope);
    if (!appId) return;
    if (this.providedEntry(appId)) { this.resolve(appId); return; }
    const current = this.manifests.get(appId);
    if (!current || current.scopeId !== scope.id) return;

    // Winner was removed — try to unmask the next-best entry from lower scopes.
    this.manifests.delete(appId);
    const lowerScope = this.findLowerScopeEntry(appId, scope.priority);
    if (lowerScope) {
      this.manifests.set(appId, lowerScope);
      OsEventBus.emit('app:installed', { appId });
      console.log(`[AppRegistry] ${appId}: unmasked from scope ${lowerScope.scopeId}`);
    } else {
      OsEventBus.emit('app:removed', { appId });
      console.log(`[AppRegistry] Removed: ${appId}`);
    }
  }

  /** Scan all lower-priority scope dirs for appId and return the highest entry found. */
  private findLowerScopeEntry(appId: string, abovePriority: number): ScopedManifest | null {
    const candidates = this.scopes
      .filter((s) => s.priority < abovePriority)
      .sort((a, b) => b.priority - a.priority); // highest first

    for (const scope of candidates) {
      const manifestPath = join(scope.appsDir, appId, 'app.manifest.json');
      if (!existsSync(manifestPath)) continue;
      try {
        const raw = JSON.parse(readFileSync(manifestPath, 'utf-8'));
        const base = AppManifestSchema.parse(raw);
        return this.guarded({ ...base, scopeId: scope.id, appDir: join(scope.appsDir, base.id) });
      } catch { /* skip corrupt */ }
    }
    return null;
  }

  private scopePriority(id: string): number {
    return this.scopes.find((s) => s.id === id)?.priority ?? 0;
  }

  private appIdFromPath(manifestPath: string, scope: ScopeDefinition): string | null {
    // Extract `<appId>` from `<scope.appsDir>/<appId>/app.manifest.json`
    const prefix = scope.appsDir + '/';
    if (!manifestPath.startsWith(prefix)) return null;
    const rest = manifestPath.slice(prefix.length);
    const slash = rest.indexOf('/');
    return slash > 0 ? rest.slice(0, slash) : null;
  }

  /**
   * Force a re-parse of an app's manifest across all scopes. Used by
   * `/api/admin/manifest-edit` after a direct file write.
   */
  public reloadFromDisk(appId: string): void {
    if (this.providedEntry(appId)) { this.resolve(appId, { quiet: true }); return; }
    // Re-scan all scope dirs for this appId and re-apply priority merge.
    this.manifests.delete(appId);
    const candidates: ScopedManifest[] = [];
    for (const scope of this.scopes) {
      const manifestPath = join(scope.appsDir, appId, 'app.manifest.json');
      if (!existsSync(manifestPath)) continue;
      try {
        const raw = JSON.parse(readFileSync(manifestPath, 'utf-8'));
        const base = AppManifestSchema.parse(raw);
        candidates.push({ ...base, scopeId: scope.id, appDir: join(scope.appsDir, base.id) });
      } catch { /* skip */ }
    }
    if (candidates.length === 0) return;
    // Pick the highest-priority candidate.
    const winner = candidates.sort((a, b) => this.scopePriority(b.scopeId) - this.scopePriority(a.scopeId))[0]!;
    this.manifests.set(appId, this.guarded(winner));
  }

  // ── provided manifests ───────────────────────────────────────────────────────

  /**
   * Replace a runtime provider's catalog: `manifests` are raw manifests (each
   * parsed with AppManifestSchema; an invalid one is skipped and logged), or
   * null to withdraw them all. Every id must start with its namespace; the
   * caller (runtimes/remote) has already forced `sandbox` and the whitelist.
   * Emits `app:installed` / `app:removed` like a directory change; answers
   * what changed (empty: nothing to refresh).
   */
  setProvided(source: ProvidedSource, manifests: readonly unknown[] | null): ProvidedChange {
    const scope = this.scopes.find((s) => s.id === source.scopeId);
    if (!scope) throw new Error(`setProvided: unknown scope ${source.scopeId}`);
    const before = this.provided.get(source.runtime) ?? new Map<string, ScopedManifest>();
    const next = new Map<string, ScopedManifest>();
    for (const raw of manifests ?? []) {
      try {
        const base = AppManifestSchema.parse(raw);
        if (base.sandbox !== source.runtime) throw new Error(`sandbox must be ${source.runtime}`);
        const other = [...this.provided].find(([rt, map]) => rt !== source.runtime && map.has(base.id));
        if (other) { console.warn(`[AppRegistry] ${base.id}: offered by runtimes ${other[0]} and ${source.runtime}; ${other[0]} keeps it`); continue; }
        next.set(base.id, { ...base, scopeId: scope.id, appDir: join(scope.appsDir, base.id), providedBy: source.runtime });
      } catch (err) {
        const id = raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string' ? (raw as { id: string }).id : '?';
        console.warn(`[AppRegistry] provided manifest ${id} of runtime ${source.runtime} refused: ${(err as Error).message.slice(0, 300)}`);
      }
    }
    if (next.size) this.provided.set(source.runtime, next); else this.provided.delete(source.runtime);
    const change: ProvidedChange = { installed: [], removed: [], changed: [] };
    for (const id of new Set([...before.keys(), ...next.keys()])) {
      const was = this.manifests.get(id);
      const a = before.get(id), b = next.get(id);
      if (a && b && JSON.stringify(a) === JSON.stringify(b)) continue;
      this.resolve(id);
      const now = this.manifests.get(id);
      if (!was && now) change.installed.push(id);
      else if (was && !now) change.removed.push(id);
      else if (was !== now) change.changed.push(id);
    }
    return change;
  }

  /** The provided manifest for `appId`, from whichever runtime offers it. */
  private providedEntry(appId: string): ScopedManifest | undefined {
    for (const map of this.provided.values()) {
      const m = map.get(appId);
      if (m) return m;
    }
    return undefined;
  }

  /** The best valid directory manifest of `appId` across all scopes (highest priority), read from disk. */
  private directoryEntry(appId: string): ScopedManifest | null {
    return this.findLowerScopeEntry(appId, Number.POSITIVE_INFINITY);
  }

  /**
   * Re-decide the winner for one id from its directory manifests and any
   * provided one (precedence: class comment), and emit what changed:
   * `app:installed` when it appears or its source changes (scope or
   * provider), `app:removed` when it disappears.
   */
  private resolve(appId: string, opts: { quiet?: boolean } = {}): void {
    const was = this.manifests.get(appId);
    const dir = this.directoryEntry(appId);
    const prov = this.providedEntry(appId);
    let winner: ScopedManifest | null = dir;
    if (prov && (!dir || dir.sandbox === prov.providedBy)) {
      winner = prov;
      if (dir) console.log(`[AppRegistry] ${appId}: the catalog of runtime ${prov.providedBy} supersedes the directory manifest in scope ${dir.scopeId} (same runtime)`);
    } else if (prov && dir) {
      console.warn(`[AppRegistry] ${appId}: runtime ${prov.providedBy} offers this id, but the directory manifest in scope ${dir.scopeId} runs on ${dir.sandbox ?? 'the default runtime'}: the directory manifest wins`);
    }
    if (!winner) {
      if (!was) return;
      this.manifests.delete(appId);
      if (!opts.quiet) OsEventBus.emit('app:removed', { appId });
      console.log(`[AppRegistry] Removed: ${appId}`);
      return;
    }
    this.manifests.set(appId, winner);
    const sourceOf = (m: ScopedManifest) => `${m.scopeId}|${m.providedBy ?? ''}`;
    if (!opts.quiet && (!was || sourceOf(was) !== sourceOf(winner))) {
      OsEventBus.emit('app:installed', { appId });
      console.log(`[AppRegistry] Loaded: ${appId} (scope=${winner.scopeId}${winner.providedBy ? `, provided by runtime ${winner.providedBy}` : ''})`);
    }
  }

  getAll(): ScopedManifest[] {
    return Array.from(this.manifests.values());
  }

  getById(id: string): ScopedManifest | undefined {
    return this.manifests.get(id);
  }

  has(id: string): boolean {
    return this.manifests.has(id);
  }

  /** Pre-computed absolute path to the app's source directory. */
  getAppDir(id: string): string {
    const m = this.manifests.get(id);
    if (m) return m.appDir;
    // Fallback: system scope (keeps backward compat for callers before init).
    return join(this.scopes[0]!.appsDir, id);
  }

  getScopeId(id: string): ScopedManifest['scopeId'] | undefined {
    return this.manifests.get(id)?.scopeId;
  }

  /**
   * Returns the system scope's appsDir for backward-compatible callers
   * (Nexus preview, installed.ts fallback ref) that predate scopes.
   */
  getAppsDir(): string {
    return this.scopes.find((s) => s.id === 'system')?.appsDir ?? this.scopes[0]!.appsDir;
  }
}
