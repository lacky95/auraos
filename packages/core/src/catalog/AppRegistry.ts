import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import chokidar from 'chokidar';
import { AppManifestSchema, type AppManifest } from '../types/manifest.js';
import { ZOD3 } from '../types/zodCompat.js';
import { OsEventBus } from '../ipc/OsEventBus.js';
import type { ScopeDefinition, ScopedManifest } from '../scopes/types.js';
import type { ManifestHostGuard } from '../app-hosts/manifestHostGuard.js';
import { operationalBlock, type OperationalBlock } from '../contract/types.js';
import { applyManifestOverlay, readManifestOverlay, writeManifestOverlay } from './manifestOverlay.js';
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

  constructor(scopes: ScopeDefinition[], private readonly opts: AppRegistryOptions = {}) {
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
      const base = this.parseManifest(manifestPath);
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
        if (isNew) OsEventBus.emit('app:installed', { appId: base.id });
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
   * One manifest file, the app's settings overlay applied (Phase 6 O), schema-checked. The
   * overlay is keyed by the manifest's own id. An invalid overlay throws: the app is refused
   * like an invalid manifest, never loaded without the owner's revokes.
   */
  private parseManifest(manifestPath: string): AppManifest {
    const raw = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>;
    const dir = this.opts.overlayAppsDir;
    const id = raw['id'];
    const overlay = dir && typeof id === 'string' ? readManifestOverlay(dir, id) : null;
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
        const base = this.parseManifest(manifestPath);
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
    this.manifests.delete(appId);
    const candidates: ScopedManifest[] = [];
    for (const scope of this.scopes) {
      const manifestPath = join(scope.appsDir, appId, 'app.manifest.json');
      if (!existsSync(manifestPath)) continue;
      try {
        const base = this.parseManifest(manifestPath);
        candidates.push({ ...base, scopeId: scope.id, appDir: join(scope.appsDir, base.id) });
      } catch { /* skip */ }
    }
    if (candidates.length === 0) return;
    // Pick the highest-priority candidate.
    const winner = candidates.sort((a, b) => this.scopePriority(b.scopeId) - this.scopePriority(a.scopeId))[0]!;
    this.manifests.set(appId, this.guarded(winner));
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
   * D108: the permissions the owner revoked in the app's settings overlay (`permissions.remove`),
   * read now. It includes standing revokes of permissions the base does not declare (a ready
   * setup's profile adds), which the manifest alone can't show. Throws on an invalid overlay
   * (callers fail closed).
   */
  revokedPermissions(id: string): string[] {
    const dir = this.opts.overlayAppsDir;
    if (!dir) return [];
    return [...(readManifestOverlay(dir, id)?.permissions?.remove ?? [])];
  }

  /**
   * D108: an approved `app.setup.apply` that adds `permission` is the owner granting it again:
   * drop a standing revoke of it from the overlay and reload the app's manifest. True when one was dropped.
   */
  dropPermissionRevoke(id: string, permission: string): boolean {
    const dir = this.opts.overlayAppsDir;
    if (!dir) return false;
    const overlay = readManifestOverlay(dir, id);
    const ops = overlay?.permissions;
    if (!overlay || !ops?.remove.includes(permission)) return false;
    writeManifestOverlay(dir, id, { ...overlay, permissions: { add: ops.add, remove: ops.remove.filter((p) => p !== permission) } });
    return true;
  }

  /**
   * D108 (D15b): the Aura CLI capabilities the owner revoked in the overlay (`tools.remove`),
   * standing revokes of tools only a ready setup's profile adds included. Throws on an invalid
   * overlay (callers fail closed).
   */
  revokedTools(id: string): string[] {
    const dir = this.opts.overlayAppsDir;
    if (!dir) return [];
    return [...(readManifestOverlay(dir, id)?.tools?.remove ?? [])];
  }

  /** D15b: an approved `app.setup.apply` that adds `tool` drops a standing revoke of it. True when one was dropped. */
  dropToolRevoke(id: string, tool: string): boolean {
    const dir = this.opts.overlayAppsDir;
    if (!dir) return false;
    const overlay = readManifestOverlay(dir, id);
    const ops = overlay?.tools;
    if (!overlay || !ops?.remove.includes(tool)) return false;
    writeManifestOverlay(dir, id, { ...overlay, tools: { add: ops.add, remove: ops.remove.filter((t) => t !== tool) } });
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
