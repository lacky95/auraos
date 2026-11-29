/**
 * The builds contract (D97, Phase 8 Stage 0; frozen for wave 1, stream D4).
 * App builds and toolchains: build, provisioning, SDK refresh, the toolchain
 * mirror, instance tools, serve state. Files that move here: appBuild.ts,
 * BaseImage.ts (its globalThis pin removed), tool-provision.ts, tool-libs.ts,
 * provisioning.ts, sidecar-tools.ts. Contract leaf (rule `contract-data-only`).
 *
 * dep-check:ports BuildService BuildPorts
 */
import type { ServeState } from '../app-manager/appBuild.js';
import type { InstanceLookupPort } from '../app-manager/lifecycle-types.js';
import type { RuntimeBuild, RuntimeOperationResult, ResourceLimits } from '../runtimes/ari.js';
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

export interface BuildPorts {
  /** The ARI `build` group (5b-2: `buildSpawnSpec`), refused without every limit (D106 `requireLimits`). */
  builder(limits?: ResourceLimits): RuntimeBuild;
  catalog: { getManifest(appId: string): AppManifest | undefined; getManifests(): AppManifest[] };
  /** refreshInstanceTools/applyInstanceTools act on the app's running instances. */
  lifecycle: InstanceLookupPort;
  /** Config: the toolchain dir and the base rootfs (constructor arguments today). */
  paths: { toolchainDir: string; baseRootfs: string; dataDir: string };
}
