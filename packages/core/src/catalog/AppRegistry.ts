import { readFileSync, existsSync, mkdirSync, statSync, watch as fsWatch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import chokidar from 'chokidar';
import { AppManifestSchema, LEGACY_MANIFEST_PERMISSIONS, legacyManifestPermissions, type AppManifest } from '../types/manifest.js';
import { ZOD3 } from '../types/zodCompat.js';
import { OsEventBus } from '../ipc/OsEventBus.js';
import type { ScopeDefinition, ScopedManifest } from '../scopes/types.js';
import type { ManifestHostGuard } from '../app-hosts/manifestHostGuard.js';
import { operationalBlock, type OperationalBlock } from '../contract/types.js';
import { applyManifestOverlay, canonicalPermissionName, ManifestOverlayError, readManifestOverlay, settleIdOnlyOverlays, writeManifestOverlay } from './manifestOverlay.js';
import { systemIdentityRefusal } from '../security/systemIdentity.js';

export interface AppRegistryOptions {
  /**
   * The start gate refuses an app that was loaded (D48 newer Aura contract,
   * D108 reserved setup/profiles). It stays listed (`incompatible`) and is
   * never started; the kernel audits it here, like a refused runtime module
   * (`runtime.module-refused`).
   */
  onBlocked?(block: OperationalBlock): void;
  /**
   * The settings overlay's apps dir (`/data/aura/overlay/apps`, release/paths.ts): the owner's
   * grants, applied to every manifest this registry loads, in every scope (Phase 6 O,
   * manifestOverlay.ts). Absent: manifests load as installed.
   */
  overlayAppsDir?: string;
}

export class AppRegistry {
  private manifests = new Map<string, ScopedManifest>();
  /** Scopes sorted ascending by priority (0=system, 1=global, 2=user). */
  private readonly scopes: ScopeDefinition[];
  /** Decides which manifest `hosts[]` take effect, however the app arrived. */
  private hostGuard: ManifestHostGuard | null = null;
  /** Set by init(): only a watching registry arms per-app watches (tests that scan by hand arm none). */
  private watching = false;
  private scopeWatchers: Array<{ close(): Promise<void> }> = [];
  /**
   * Per-app manifest watch of a mutable-scope app the system (re)registered explicitly
   * (`reloadFromDisk`: install, uninstall, scaffold, clone, manifest edit). The scope-wide
   * chokidar watch alone can lose one re-created app dir for good (lifecycle defect: a
   * keep-data uninstall, then `aura dev new` of the same id: no later change of that manifest
   * was ever loaded). Re-armed on every explicit reload, so it always follows the current dir.
   */
  private appWatches = new Map<string, FSWatcher>();
  /** Stat signature of each manifest file as last loaded, so a second watch never loads it twice. */
  private loadedSig = new Map<string, string>();
  /** Told when a registered app's manifest was re-read from a watcher event (the catalog rebuilds its projections). */
  private changeListener: ((appId: string) => void) | null = null;
  /** Old permission names already warned about, per app and scope (the watcher reloads often). */
  private readonly warnedLegacy = new Set<string>();

  constructor(scopes: ScopeDefinition[], private readonly opts: AppRegistryOptions = {}) {
    this.scopes = scopes.slice().sort((a, b) => a.priority - b.priority);
  }

  setHostGuard(guard: ManifestHostGuard | null): void {
    this.hostGuard = guard;
  }

  /** Called with the app id whenever the watcher re-reads an already registered app's manifest. */
  onManifestChange(listener: ((appId: string) => void) | null): void {
    this.changeListener = listener;
  }

  /**
   * Registered apps whose manifest file is no longer the one they were read
   * from. The watchers miss edits: a file replaced by a rename (git checkout,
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
      const path = join(m.appDir, 'app.manifest.json');
      const now = this.manifestSig(path);
      if (now !== null && now !== this.loadedSig.get(path)) out.push(m.id);
    }
    return out;
  }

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
    if (this.opts.overlayAppsDir) {
      settleIdOnlyOverlays(this.opts.overlayAppsDir, this.scopes);
    }

    // Initial scan of all scope dirs in priority order (lower first so higher
    // priority overwrites on conflict when calling mergeForApp).
    for (const scope of this.scopes) {
      await this.scanScope(scope);
    }

    // One chokidar watcher per scope dir.
    this.watching = true;
    for (const scope of this.scopes) {
      const watcher = chokidar.watch(`${scope.appsDir}/*/app.manifest.json`, {
        ignoreInitial: true,
        depth: 1,
      });

      watcher.on('add',    (path) => this.loadManifestFile(path, scope));
      watcher.on('change', (path) => this.loadManifestFile(path, scope));
      watcher.on('unlink', (path) => this.handleUnlink(path, scope));
      this.scopeWatchers.push(watcher);
    }
  }

  /** Stop every watch (scope-wide and per-app). */
  async close(): Promise<void> {
    this.watching = false;
    for (const id of [...this.appWatches.keys()]) this.unwatchApp(id);
    await Promise.all(this.scopeWatchers.splice(0).map((w) => w.close()));
  }

  private manifestSig(manifestPath: string): string | null {
    try { const st = statSync(manifestPath); return `${st.ino}:${st.size}:${st.mtimeMs}`; } catch { return null; }
  }

  private unwatchApp(appId: string): void {
    const w = this.appWatches.get(appId);
    if (!w) return;
    this.appWatches.delete(appId);
    try { w.close(); } catch { /* already closed */ }
  }

  /**
   * (Re)arm the per-app watch on `<appsDir>/<appId>/` of the scope the app is registered from.
   * Same handlers as the scope watch: a change loads (once per file state), a vanished manifest
   * unregisters. A dir that goes away ends its watch; the next explicit reload re-arms it.
   */
  private rearmApp(appId: string, scope: ScopeDefinition): void {
    this.unwatchApp(appId);
    if (!this.watching || scope.immutable) return;
    const dir = join(scope.appsDir, appId);
    const manifestPath = join(dir, 'app.manifest.json');
    let timer: NodeJS.Timeout | null = null;
    let w: FSWatcher;
    try {
      w = fsWatch(dir, { persistent: false }, (_event, name) => {
        if (name !== null && String(name) !== 'app.manifest.json') return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          if (this.appWatches.get(appId) !== w) return;
          if (!existsSync(manifestPath)) { this.handleUnlink(manifestPath, scope); return; }
          const sig = this.manifestSig(manifestPath);
          if (sig !== null && sig === this.loadedSig.get(manifestPath)) return;
          this.loadManifestFile(manifestPath, scope);
        }, 100);
        timer.unref?.();
      });
    } catch (err) {
      console.warn(`[AppRegistry] ${appId}: no per-app manifest watch (${(err as Error).message}); the scope watch still applies`);
      return;
    }
    w.on('error', () => { if (this.appWatches.get(appId) === w) this.unwatchApp(appId); });
    this.appWatches.set(appId, w);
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
      const sig = this.manifestSig(manifestPath); // before the read: a write in between is seen as a change
      const base = this.parseManifest(manifestPath, scope.id);
      // D117 R4 (owner 2026-12-02 §1): only the shipped system tree may declare a system identity. Any
      // other copy (a user/global install, a clone, a shadow of a system app) is refused, not loaded:
      // a lower scope's system copy stays the one that counts.
      const refused = systemIdentityRefusal(base, scope.id);
      if (refused) throw new Error(`${refused.error}: ${refused.message}`);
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
        if (sig) this.loadedSig.set(manifestPath, sig);
        if (isNew) OsEventBus.emit('app:installed', { appId: base.id });
        else this.changeListener?.(base.id);
        console.log(`[AppRegistry] Loaded: ${base.id} v${base.version} (scope=${scope.id})`);
        const blocked = operationalBlock(base);
        if (blocked) {
          console.warn(`[AppRegistry] ${base.id} is incompatible and is never started: ${blocked.message}`);
          this.opts.onBlocked?.(blocked);
        }
      }
    } catch (err) {
      console.error(`[AppRegistry] Invalid manifest at ${manifestPath}:`, err);
    }
  }

  /**
   * One manifest file, this copy's settings overlay applied (Phase 6 O), schema-checked. The
   * overlay is keyed by scope and the manifest's own id. An invalid overlay throws: the copy is refused
   * like an invalid manifest, never loaded without the owner's revokes.
   */
  private parseManifest(manifestPath: string, scopeId: ScopeDefinition['id']): AppManifest {
    // An app can make it a fifo, which would hang the shell.
    if (!statSync(manifestPath).isFile()) throw new Error('app.manifest.json is not a file');
    const raw = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>;
    const dir = this.opts.overlayAppsDir;
    const id = raw['id'];
    if (typeof id === 'string') this.warnLegacyPermissions(raw, id, scopeId);
    const overlay = dir && typeof id === 'string' ? readManifestOverlay(dir, scopeId, id) : null;
    return AppManifestSchema.parse(applyManifestOverlay(raw, overlay), ZOD3);
  }

  private handleUnlink(manifestPath: string, scope: ScopeDefinition): void {
    // Find if this scope was the winner for the appId in this path.
    const appId = this.appIdFromPath(manifestPath, scope);
    if (!appId) return;
    const current = this.manifests.get(appId);
    if (!current || current.scopeId !== scope.id) return;

    // Winner was removed — try to unmask the next-best entry from lower scopes.
    this.manifests.delete(appId);
    this.loadedSig.delete(manifestPath);
    const lowerScope = this.findLowerScopeEntry(appId, scope.priority);
    if (lowerScope) {
      this.manifests.set(appId, lowerScope);
      OsEventBus.emit('app:installed', { appId });
      console.log(`[AppRegistry] ${appId}: unmasked from scope ${lowerScope.scopeId}`);
    } else {
      this.unwatchApp(appId);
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
        const sig = this.manifestSig(manifestPath);
        const base = this.parseManifest(manifestPath, scope.id);
        if (systemIdentityRefusal(base, scope.id)) continue; // never loaded from this scope (D117 R4)
        if (sig) this.loadedSig.set(manifestPath, sig);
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
    const candidates: Array<{ m: ScopedManifest; path: string; sig: string | null; scope: ScopeDefinition }> = [];
    let unreadable = -1; // the highest priority whose manifest exists but does not parse
    let refused = -1;    // the same for an invalid settings overlay: that fails closed
    for (const scope of this.scopes) {
      const path = join(scope.appsDir, appId, 'app.manifest.json');
      if (!existsSync(path)) continue;
      const sig = this.manifestSig(path);
      try {
        const base = this.parseManifest(path, scope.id);
        // D117 R4: the same refusal as a watched load; a lower scope's copy stays the one that counts.
        const denied = systemIdentityRefusal(base, scope.id);
        if (denied) { console.error(`[AppRegistry] ${path}: ${denied.error}: ${denied.message}`); continue; }
        candidates.push({ m: { ...base, scopeId: scope.id, appDir: join(scope.appsDir, base.id) }, path, sig, scope });
      } catch (err) {
        if (err instanceof ManifestOverlayError) refused = Math.max(refused, scope.priority);
        else unreadable = Math.max(unreadable, scope.priority);
        console.error(`[AppRegistry] Invalid manifest at ${path}:`, err);
      }
    }
    // Pick the highest-priority candidate.
    const winner = candidates.sort((a, b) => b.scope.priority - a.scope.priority)[0];
    const existing = this.manifests.get(appId);
    const existingPriority = existing ? this.scopePriority(existing.scopeId) : -1;
    if (existing && unreadable === existingPriority && refused < 0 && (!winner || unreadable > winner.scope.priority)) {
      // A manifest caught mid-edit (or broken) keeps the app as it was: dropping it,
      // or falling back to a lower scope's copy, would change a running app until
      // the next good read. Its signature is taken, so it is retried once it changes.
      const path = join(existing.appDir, 'app.manifest.json');
      const sig = this.manifestSig(path);
      if (sig) this.loadedSig.set(path, sig);
      return;
    }
    this.manifests.delete(appId);
    if (existing) this.loadedSig.delete(join(existing.appDir, 'app.manifest.json'));
    // No usable manifest in any scope (gone, refused, or an invalid overlay): unregistered.
    if (!winner) { this.unwatchApp(appId); return; }
    this.manifests.set(appId, this.guarded(winner.m));
    if (winner.sig) this.loadedSig.set(winner.path, winner.sig);
    this.rearmApp(appId, winner.scope);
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

  private hasCopy(scopeId: string, appId: string): boolean {
    return this.scopes.some((s) => s.id === scopeId && existsSync(join(s.appsDir, appId, 'app.manifest.json')));
  }

  /**
   * The scope whose overlay speaks for the app: the running copy's; for an app that is not registered
   * (refused for its overlay) its highest copy's, so its broken overlay still throws. Null: no copy.
   */
  private overlayScope(id: string): ScopeDefinition['id'] | null {
    return this.getScopeId(id)
      ?? [...this.scopes].sort((a, b) => b.priority - a.priority).find((s) => this.hasCopy(s.id, id))?.id ?? null;
  }

  /**
   * D108: the permissions the owner revoked in the app's settings overlay (`permissions.remove`),
   * read now. It includes standing revokes of permissions the base does not declare (a ready
   * setup's profile adds), which the manifest alone can't show. Throws on an invalid overlay
   * (callers fail closed).
   */
  revokedPermissions(id: string): string[] {
    const dir = this.opts.overlayAppsDir;
    const scope = this.overlayScope(id);
    if (!dir || !scope) return [];
    return (readManifestOverlay(dir, scope, id)?.permissions?.remove ?? []).map(canonicalPermissionName);
  }

  /**
   * D108: an approved `app.setup.apply` that adds `permission` is the owner granting it again:
   * drop a standing revoke of it from the overlay (of the copy in `scope`, the one the approval was for; else the
   * one that speaks for the app) and reload the app's manifest. True when one was dropped.
   */
  dropPermissionRevoke(id: string, permission: string, scope: ScopeDefinition['id'] | null = this.overlayScope(id)): boolean {
    const dir = this.opts.overlayAppsDir;
    if (!dir || !scope) return false;
    const overlay = readManifestOverlay(dir, scope, id);
    const ops = overlay?.permissions;
    const wanted = canonicalPermissionName(permission);
    if (!overlay || !ops?.remove.some((p) => canonicalPermissionName(p) === wanted)) return false;
    writeManifestOverlay(dir, scope, id, { ...overlay, permissions: { add: ops.add, remove: ops.remove.filter((p) => canonicalPermissionName(p) !== wanted) } });
    return true;
  }

  /**
   * D108 (D15b): the Aura CLI capabilities the owner revoked in the overlay (`tools.remove`),
   * standing revokes of tools only a ready setup's profile adds included. Throws on an invalid
   * overlay (callers fail closed).
   */
  revokedTools(id: string): string[] {
    const dir = this.opts.overlayAppsDir;
    const scope = this.overlayScope(id);
    if (!dir || !scope) return [];
    return [...(readManifestOverlay(dir, scope, id)?.tools?.remove ?? [])];
  }

  /** D15b: an approved `app.setup.apply` that adds `tool` drops a standing revoke of it. True when one was dropped. */
  dropToolRevoke(id: string, tool: string, scope: ScopeDefinition['id'] | null = this.overlayScope(id)): boolean {
    const dir = this.opts.overlayAppsDir;
    if (!dir || !scope) return false;
    const overlay = readManifestOverlay(dir, scope, id);
    const ops = overlay?.tools;
    if (!overlay || !ops?.remove.includes(tool)) return false;
    writeManifestOverlay(dir, scope, id, { ...overlay, tools: { add: ops.add, remove: ops.remove.filter((t) => t !== tool) } });
    return true;
  }

  /**
   * Returns the system scope's appsDir for backward-compatible callers
   * (Nexus preview, installed.ts fallback ref) that predate scopes.
   */
  getAppsDir(): string {
    return this.scopes.find((s) => s.id === 'system')?.appsDir ?? this.scopes[0]!.appsDir;
  }
}
