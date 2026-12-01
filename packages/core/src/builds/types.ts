/**
 * The builds contract (D97, Phase 8 Stage 0; frozen for wave 1, stream D4).
 * App builds and toolchains: build, provisioning, SDK refresh, the toolchain
 * mirror, instance tools, serve state. Files that move here: appBuild.ts,
 * BaseImage.ts (its globalThis pin removed), tool-provision.ts, tool-libs.ts,
 * provisioning.ts, sidecar-tools.ts. Contract leaf (rule `contract-data-only`).
 *
 * D4 (2026-11-30): what the moved code needs beyond the Stage 0 contract, in
 * the D6 style: `StagedTreeValidation` (the facade member `prepareStagedTree`,
 * assigned to builds by the region map), `BuildLifecycleSteps` (the private
 * members the lifecycle calls: `ensureProductionBuild` and `provisionInBuilder`
 * at spawn, `healToolchainShims` at init), `BuildLifecyclePort` and
 * `BuildCatalogPort` (the ports widened to what the region reads: the effective
 * manifest, the runtime `tools` group, the sidecars' tools, the adoption
 * state; manifests as `ScopedManifest`, which carries `appDir`). The module
 * imports app-manager only for types, so app-manager -> builds is no module cycle.
 *
 * dep-check:ports BuildService BuildPorts StagedTreeValidation BuildLifecycleSteps BuildLifecyclePort BuildCatalogPort
 */
import type { ServeState } from './appBuild.js';
import type { InstanceLookupPort } from '../app-manager/lifecycle-types.js';
import type { RuntimeBuild, RuntimeOperationResult, RuntimeTools, ResourceLimits } from '../runtimes/ari.js';
import type { ScopedManifest } from '../scopes/types.js';
import type { GcCause } from '../runtimes/ownership.js';
import type { AppManifest } from '../types/manifest.js';

export const BUILD_ERROR_CODES = ['app-not-found', 'capability-missing', 'build-failed', 'provisioning-failed', 'production-build-missing'] as const;
export type BuildErrorCode = typeof BUILD_ERROR_CODES[number];

/** Events only builds emit. */
export type BuildEvent = 'app:build';

/** `buildApp()`'s answer. */
export interface BuildResult {
  appId: string;
  ok: boolean;
  built: boolean;
  skipped?: string;
  output?: string;
  ms: number;
  state: ServeState | null;
}

/** `provisionApp()`'s answer. */
export interface ProvisionResult { ok: boolean; ran: boolean; output: string }

/** Owns the build fingerprints (`dist/.aura-build`), the toolchain mirror dir and the base-image state. */
export interface BuildService {
  buildApp(appId: string, opts?: { force?: boolean }): Promise<BuildResult>;
  /** `onLine` streams the provisioning output (a port callback, as today). */
  provisionApp(appId: string, opts?: { appDir?: string; onLine?: (line: string) => void }): Promise<ProvisionResult>;
  refreshSdk(appId: string): Promise<{ changed: boolean; warning?: string }>;
  syncToolchainMirror(): number;
  refreshInstanceTools(appId: string): string[];
  applyInstanceTools(appId: string): RuntimeOperationResult[];
  refreshWildcardApps(): string[];
  serveStateOf(appId: string): ServeState | null;
}

/** `prepareStagedTree()`: a staged tree validated before it is installed (Phase 7a, Q23). */
export interface StagedTreeValidation {
  prepareStagedTree(appId: string, dir: string, manifest: AppManifest, opts?: { onLine?: (line: string) => void }): Promise<{
    ok: boolean; step?: 'provision' | 'build'; output: string; provisioned: boolean; built: boolean;
    lockfileHash: string | null; builderImage: string | null;
  }>;
}

/** What the lifecycle calls (spawn, init); not facade members. */
export interface BuildLifecycleSteps {
  /** Stream T: build now when the build is missing or stale; throws when it is still not current. */
  ensureProductionBuild(appId: string, manifest: AppManifest & { appDir: string }): Promise<void>;
  /** P5-3: the dependencies of an app that must not install them itself, by the throwaway builder; throws on failure. */
  provisionInBuilder(appId: string, manifest: AppManifest, appDir: string): Promise<void>;
  /** Boot: the toolchain shims, the base-rootfs mount points, the master home, then `syncToolchainMirror`. */
  healToolchainShims(): void;
}

/** The lifecycle as the builds region reads it. */
export interface BuildLifecyclePort extends InstanceLookupPort {
  /** The instance's runtime `tools` group (throws when its runtime is unknown, as `moduleOf`). */
  toolsOf(instanceId: string): RuntimeTools | undefined;
  /** OS sidecars with tools of their own follow the app's grant. */
  refreshSidecarTools(instanceId: string): void;
  /** The boot adoption scan is pending: survivors of the last shell are unknown. */
  adoptionPending(): boolean;
  /** D121 O10 (OQ-2): the runtime GC at a lifecycle boundary (here: after a failed build). Never throws. */
  collectGarbage(cause: GcCause): Promise<void>;
}

/** The catalog as the builds region reads it (registry manifests carry `appDir`). */
export interface BuildCatalogPort {
  getManifest(appId: string): ScopedManifest | undefined;
  getManifests(): ScopedManifest[];
  /** D108: the effective view (a ready setup's approved tools count like declared ones). */
  effectiveManifest(appId: string): ScopedManifest | undefined;
}

export interface BuildPorts {
  /** The ARI `build` group (5b-2: `buildSpawnSpec`), refused without every limit (D106 `requireLimits`; `runtimeBuilder`). */
  builder(limits?: ResourceLimits): RuntimeBuild;
  catalog: BuildCatalogPort;
  /** refreshInstanceTools/applyInstanceTools act on the app's running instances. */
  lifecycle: BuildLifecyclePort;
  /** Config: the toolchain dir and the base rootfs (constructor arguments today). */
  paths: { toolchainDir: string; baseRootfs: string; dataDir: string };
}
