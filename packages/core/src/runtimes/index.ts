/**
 * The runtimes module contract for other kernel modules (D97 A1, Phase 8 8.B): the registry and settings, respawn,
 * the legacy migration and the spawn helpers the runners (app-manager), sessions, builds and the updater share. Named
 * re-exports only: importing this file loads exactly these files.
 */
export {
  IDMAP_HELPER_PATH, type ContainerMountBackend, type ContainerPortBackend, type ContainerSidecarBackend,
  type FacilityProbe, type SidecarRuntimeFacts,
} from './container/backends.js';
export { containerHolderShellOps, launchHolderContainer } from './container/holderOps.js';
export { containerImageOps, type ContainerImageOps } from './container/imageOps.js';
export {
  SESSION_BROKER_LABEL, SESSION_BROKER_LABEL_VALUE, brokerRunArgs, containerBrokerOps, type BrokerContainerOps, type BrokerRunSpec,
} from './container/sessionBroker.js';
export { envFileLines, withEnvFile, withEnvFileSync } from './container/envFile.js';
export { DEFAULT_BUILD_LIMITS, limitArgs } from './container/limits.js';
export {
  OWNERSHIP_PS_COLUMNS, containerName, instanceAlias, ownedFilterArgs, sessionBrokerName, sharedNetworkName,
  shellContainerName, sidecarAlias, sidecarContainerName,
} from './container/names.js';
export { InstanceNetworks, TERM_NETWORK_CONTAINER_LABEL, TermNetworks, type TermNetwork } from './container/networks.js';
export {
  migrateLegacyRuntimes, migrationReport, processLegacyEnv, type MigrationApp, type MigrationReport,
} from './migrateLegacy.js';
export { prootUnavailable } from './proot/host.js';
export { RuntimeRegistry, type ResolvedRuntime, type RuntimeModule } from './registry.js';
export { RESPAWN_FREEZE_MS, readRespawnRecord, respawnEntries, type RespawnEntry, writeRespawnRecord } from './respawn.js';
export { RUNTIME_AUDIT_ACTIONS, RuntimeSettingsStore, isRuntimePolicyFailedClosed, runtimeSettingsRevision } from './settingsStore.js';
export { containerContextMounts, prootContextBinds } from './spawn/contextArgs.js';
export { containerHomeEnv, containerHomeMount, prootHomeBind } from './spawn/homeArgs.js';
export {
  BASE_GROUP, BASE_PASSWD, SidecarHomeError, containerIdentityArgs, identityAccountName, inheritHomeUser,
  isNonRootIdentity, isRootInstallation, isSessionIdentity, prootIdentityLaunch, requireProotIdentity,
  writeIdentityFiles,
} from './spawn/identityArgs.js';
export { containerInfraArgs, containerDnsArgs, containerInfraMount, infraEnvFor, withNoProxy, InfraNetworkRefusedError, networkShare, prootInfraBinds, sidecarInfraEnv } from './spawn/infraArgs.js';
export {
  containerNetworkArgs, containerNetworkEnv, containerShellBase, rawSocketArgs, terminalNetworkUser,
} from './spawn/networkArgs.js';
export {
  SESSION_IDENTITY_LABEL, readKernelSessionSecret, sessionHostUser, sessionServerOwner, terminalSessionArgs,
  terminalSessionCommand, writeSessionSecret,
} from './spawn/sessionArgs.js';
export { DOCKER_SOCKET_PATH } from './spawn/socketArgs.js';
export {
  WORKSPACE_ROOT_FILES, inReleaseTree, resolveSystemTree, runningRelease, systemTreeHostPath, systemTreeMount, systemTreeNodeModules,
  systemTreeRel, systemTreeSlice, developerLayoutMounts, type SystemTree, type DeveloperMount, type InspectedMount,
} from './spawn/systemTreeArgs.js';
export { buildSpawnSpec, runnerContextOf } from './spawnSpec.js';
