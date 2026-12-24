import { readFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import chokidar from 'chokidar';
import { AppManifestSchema, LEGACY_MANIFEST_PERMISSIONS, legacyManifestPermissions, type AppManifest } from '../types/manifest.js';
import { OsEventBus } from '../ipc/OsEventBus.js';
import type { ScopeDefinition, ScopedManifest } from '../scopes/types.js';
import type { ManifestHostGuard } from '../app-hosts/manifestHostGuard.js';

/** What a manifest file looked like when it was read: a rename (git) changes the inode, an edit size or mtime. */
function fileSignature(path: string): string | null {
  try { const st = statSync(path); return `${st.ino}:${st.size}:${st.mtimeMs}`; } catch { return null; }
}

export class AppRegistry {
  private manifests = new Map<string, ScopedManifest>();
  /** appId → the signature of the file its registered manifest was read from (`changedOnDisk`). */
  private signatures = new Map<string, string>();
  /** Told when a registered app's manifest was re-read from a watcher event (AppManager rebuilds its projections). */
  private changeListener: ((appId: string) => void) | null = null;
  private watchers: chokidar.FSWatcher[] = [];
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

  /** Called with the app id whenever the watcher re-reads an already registered app's manifest. */
  onManifestChange(listener: ((appId: string) => void) | null): void {
    this.changeListener = listener;
  }

  private remember(m: ScopedManifest): void {
    const sig = fileSignature(join(m.appDir, 'app.manifest.json'));
    if (sig) this.signatures.set(m.id, sig); else this.signatures.delete(m.id);
  }

  /**
   * Registered apps whose manifest file is no longer the one they were read
   * from. The watcher misses edits: a file replaced by a rename (git checkout,
   * stash, merge; editors' atomic saves) leaves chokidar's watch on the old
   * inode, so later writes raise no event, and the registry kept an old
   * manifest (stale permissions, tools, context[]) until something happened to
   * re-read it. A stat per app is cheap enough for every reconcile tick.
   * A missing file is not reported: the watcher's unlink and the install
   * flows own removal.
   */
  changedOnDisk(): string[] {
    const out: string[] = [];
    for (const m of this.manifests.values()) {
      const now = fileSignature(join(m.appDir, 'app.manifest.json'));
      if (now !== null && now !== this.signatures.get(m.id)) out.push(m.id);
    }
    return out;
  }

  /** Old permission names already warned about, per app and scope (the watcher reloads often). */
  private readonly warnedLegacy = new Set<string>();

  /**
   * A renamed permission still declared (owner, 2026-12-23: `system.overlay`
   * is `shell.flight`): the schema already reads it as the current name; this
   * only tells the developer, once per app and scope.
   */
  private warnLegacyPermissions(raw: unknown, appId: string, scope: string): void {
    for (const old of legacyManifestPermissions(raw)) {
      const k = `${scope}|${appId}|${old}`;
      if (this.warnedLegacy.has(k)) continue;
      this.warnedLegacy.add(k);
      console.warn(`[AppRegistry] ${appId} (scope=${scope}) declares the deprecated permission '${old}': read as '${LEGACY_MANIFEST_PERMISSIONS[old]}'; rename it in app.manifest.json (the old name is accepted for one release)`);
    }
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

      this.watchers.push(watcher);
      watcher.on('add',    (path) => this.loadManifestFile(path, scope));
      watcher.on('change', (path) => this.loadManifestFile(path, scope));
      watcher.on('unlink', (path) => this.handleUnlink(path, scope));
    }
  }

  /** Stops the scope watchers (tests, shutdown). */
  async close(): Promise<void> {
    await Promise.all(this.watchers.splice(0).map((w) => w.close()));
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
      this.warnLegacyPermissions(raw, base.id, scope.id);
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
        this.remember(candidate);
        if (isNew) OsEventBus.emit('app:installed', { appId: base.id });
        else this.changeListener?.(base.id);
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
    const current = this.manifests.get(appId);
    if (!current || current.scopeId !== scope.id) return;

    // Winner was removed — try to unmask the next-best entry from lower scopes.
    this.manifests.delete(appId);
    this.signatures.delete(appId);
    const lowerScope = this.findLowerScopeEntry(appId, scope.priority);
    if (lowerScope) {
      this.manifests.set(appId, lowerScope);
      this.remember(lowerScope);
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
    // Re-scan all scope dirs for this appId and re-apply priority merge.
    const candidates: ScopedManifest[] = [];
    let unreadable = -1; // the highest priority whose manifest exists but does not parse
    for (const scope of this.scopes) {
      const manifestPath = join(scope.appsDir, appId, 'app.manifest.json');
      if (!existsSync(manifestPath)) continue;
      try {
        const raw = JSON.parse(readFileSync(manifestPath, 'utf-8'));
        const base = AppManifestSchema.parse(raw);
        candidates.push({ ...base, scopeId: scope.id, appDir: join(scope.appsDir, base.id) });
      } catch (err) {
        unreadable = Math.max(unreadable, scope.priority);
        console.error(`[AppRegistry] Invalid manifest at ${manifestPath}:`, err);
      }
    }
    // Pick the highest-priority candidate.
    const winner = candidates.sort((a, b) => this.scopePriority(b.scopeId) - this.scopePriority(a.scopeId))[0];
    if (!winner && unreadable < 0) {
      // No manifest in any scope: the app is gone (an uninstall's reloadScopedApp).
      this.manifests.delete(appId);
      this.signatures.delete(appId);
      return;
    }
    if (!winner || unreadable > this.scopePriority(winner.scopeId)) {
      // A manifest caught mid-edit (or broken) keeps the app as it was: dropping it,
      // or falling back to a lower scope's copy, would change a running app until
      // the next good read. Its signature is taken, so it is retried once it changes.
      const existing = this.manifests.get(appId);
      if (existing) this.remember(existing);
      return;
    }
    const guarded = this.guarded(winner);
    this.manifests.set(appId, guarded);
    this.remember(guarded);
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
