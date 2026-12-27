/**
 * The builds module (D97 Phase 8, sector System Management): the build and
 * toolchain region of AppManager.ts and its files, moved verbatim by stream D4
 * (BuildService.ts behind the frozen contract in types.ts). Cross-module
 * importers (app-manager, nexus, sessions, system, runtimes) come through this
 * file (rule `core-deep-import`). The module itself is not exported from the
 * core barrel (the moved files are, as before the move).
 */
export * from './types.js';
import type { BuildLifecycleSteps, BuildPorts, BuildService, StagedTreeValidation } from './types.js';

export type CreateBuildService = (ports: BuildPorts) => BuildService & StagedTreeValidation & BuildLifecycleSteps;

export { createBuildService, runtimeBuilder } from './BuildService.js';
export {
  BUILD_STAGING_DIR, appFingerprint, buildFailureReason, buildSnapshotSubpath, buildSnapshotTarget, clearBuildSnapshot,
  prepareServe, serveState, sweepBuildSnapshots, type ServeMode, type ServeState,
} from './appBuild.js';
export { BASE_IMAGE, BaseImage, checkDaemonResolver, releaseImageShare, type BaseImageState } from './BaseImage.js';
export { BASE_IMAGE_BUILD_TIMEOUT_MS } from './timeouts.js';
export {
  ALL_TOOLS_PATH, MY_TOOLS_PATH, SHARED_HOME_PATH, currentToolsMode, listToolchainBinaries, provisionAllowlist,
  readAliasMap, readSidecarMap, toolchainMirrorBin, type ToolsMode,
} from './tool-provision.js';
export { INSTANCE_LIB_DIR, readLibMap } from './tool-libs.js';
export {
  ASTRO_START_SHELL, BUILDER_CACHE_PATH, BUILDER_CACHE_SUBPATH, PROVISION_TIMEOUT_MS, ProvisionWatch, RAW_START_SHELL,
  builderProvisionEnv, builderProvisionShell, needsProvisioning, nextHealthDeadline, provisionBuilderTools,
} from './provisioning.js';
export { SIDECAR_TOOL_RE, effectiveSidecarTools } from './sidecar-tools.js';
