/**
 * The app catalog contract (D97, Phase 8 Stage 0; frozen for wave 1, stream D5).
 * Installed apps: the registry (`AppRegistry.ts` moves here), manifests and
 * their derived projections, enable state (`os:app-enabled`), the trusted
 * system copy, source mode and install origin, the scope definitions.
 * Contract leaf (rule `contract-data-only`).
 *
 * Setup's operational state is NOT here (A4): it is the `setup` module's;
 * `effectiveManifest` asks the setup boundary.
 *
 * dep-check:ports AppCatalog InstallationBinding CatalogPorts
 */
import type { AppGrantBinding } from '../auth/types.js';
import type { AppInstallation } from '../app-hosts/contracts.js';
import type { AppHostServices } from '../app-hosts/services.js';
import type { InstallOrigin } from '../nexus/RegistryAuth.js';
import type { SourceModeInfo } from '../nexus/AppSource.js';
import type { PullCredential } from '../nexus/types.js';
import type { ScopeRegistry } from '../scopes/ScopeRegistry.js';
import type { ScopeDefinition, ScopeId, ScopedManifest } from '../scopes/types.js';
import type { SetupBoundary } from '../setup/boundary.js';
import type { AppManifest } from '../types/manifest.js';
import type { KvPort } from '../types/kvPort.js';

export const CATALOG_ERROR_CODES = ['app-not-found', 'app-critical', 'enable-state-unpersisted'] as const;
export type CatalogErrorCode = typeof CATALOG_ERROR_CODES[number];

/** Events only the catalog emits. */
export type CatalogEvent = 'app:installed' | 'app:removed' | 'app:enabledChanged';

/** The persisted enable state (`os:app-enabled`): `{ appId -> enabled }`. */
export type EnabledState = Record<string, boolean>;

/** Owns the manifest cache, the scope registry handle and `os:app-enabled`. */
export interface AppCatalog {
  getManifests(): AppManifest[];
  getManifest(appId: string): AppManifest | undefined;
  /** D108: the gate-validated effective manifest of a declaring, ready app; else the manifest (through CatalogPorts.setup). */
  effectiveManifest(appId: string): ScopedManifest | undefined;
  reloadManifest(appId: string): void;
  /** Re-reads the app and emits `app:installed` / `app:removed`; mounts of it are re-bound by their owner on that event. */
  reloadScopedApp(appId: string): void;
  isEnabled(appId: string): boolean;
  getEnabledState(): EnabledState;
  setEnabledState(state: EnabledState): void;
  forgetEnabledState(appId: string): Promise<void>;
  /** Persists, emits `app:enabledChanged`; stopping the app's instances on disable is the facade's coordination. */
  setEnabled(appId: string, enabled: boolean): Promise<{ persisted: boolean }>;
  isTrustedSystemCopy(appId: string): boolean;
  sourceModeOf(appId: string): SourceModeInfo | null;
  installOriginOf(appId: string): InstallOrigin | null;
  getScopeDefinitions(): ScopeDefinition[];
  getScopeRegistry(): ScopeRegistry;
}

/**
 * PROPOSED (unassigned in the region map; the lead decides): the installation
 * binding of installed apps. If the lead assigns it to app-manager instead,
 * this interface moves to `app-manager/lifecycle-types.ts` unchanged. The
 * optional `hosts`/`lifecycle` parameters are today's test seams, kept so the
 * facade's arity is unchanged.
 */
export interface InstallationBinding {
  syncAppHost(appId: string, scope?: ScopeId, lifecycle?: Pick<AppHostServices['lifecycle'], 'syncDiscovered'>): Promise<string | null>;
  ensureInstallation(appId: string, hosts?: Pick<AppHostServices, 'registry' | 'lifecycle'>): Promise<{ installation: AppInstallation } | { installation: null; error: string }>;
  installationIdOf(appId: string, scope?: string): Promise<string | null>;
  appGrantBinding(appId: string, scope?: string): Promise<AppGrantBinding>;
  getAppsDir(): string;
  pullCredentialFor(appId: string, image: string): Promise<PullCredential | null>;
}

export interface CatalogPorts {
  /** A4: the effective manifest view (`SetupBoundary.manifestView`). */
  setup: SetupBoundary | null;
  /** The App Host registry and lifecycle (the installation binding). */
  appHosts: () => AppHostServices;
  /**
   * The manifest-derived projections outside the catalog, rebuilt in this order on every reload (today
   * `refreshManifestDerived`): intents (activities), the interface catalog (R1 writer `reload`), and in the
   * `desktop` composition the keymap hook (D2; removes the kernel-presentation baseline entry).
   */
  projections: ReadonlyArray<{ name: string; reload(all: readonly ScopedManifest[]): void }>;
  /** The storage port for the keys the catalog owns (`os:app-enabled`, keys.ts; A3 part 2, Phase 8 8.B). */
  kv: KvPort;
}
