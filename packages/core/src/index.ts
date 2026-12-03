export * from './types/index.js';
export * from './ipc/OsEventBus.js';
export * from './ipc/topicMatcher.js';
export * from './app-manager/AppManager.js';
export * from './app-manager/appBuild.js';
export * from './app-manager/AppRegistry.js';
export * from './capabilities/tool-allowlist.js';
export * from './app-manager/tool-provision.js';
export * from './app-manager/tool-libs.js';
export * from './app-manager/tool-packages.js';
export * from './app-manager/LifecycleStateMachine.js';
export * from './app-manager/PortAllocator.js';
export * from './app-manager/ProotRunner.js';
export * from './app-manager/lifecycleGate.js';
export * from './app-manager/MountManager.js';
export * from './app-manager/PortManager.js';
export * from './app-manager/InstanceTokens.js';
export * from './app-manager/SidecarManager.js';
export * from './app-manager/DockerApi.js';
export * from './app-manager/ExecBridge.js';
export * from './app-manager/rootTabs.js';
export * from './app-manager/outputLog.js';
export * from './app-manager/BaseImage.js';
export * from './app-manager/sidecar-spec.js';
export * from './app-manager/IntentResolver.js';
export * from './app-manager/AppIdentity.js';
export * from './app-manager/instanceOwner.js';
export * from './app-manager/preview.js';
export * from './permissions/index.js';
export * from './content/index.js';
export * from './interfaces/index.js';
export * from './app-hosts/appHosts.js';
export * from './app-hosts/auraChannel.js';
export { RELAY_CLAIM_HEADER, RELAY_CLAIM_TTL_S, relayKey, verifyRelayClaim, type RelayClaim } from './app-hosts/relayClaim.js';
export type * from './app-hosts/contracts.js';
export type * from './errors/contracts.js';
export * from './app-hosts/AppHostRegistry.js';
export * from './app-hosts/lifecycle.js';
export * from './app-hosts/manifestHostGuard.js';
export * from './app-hosts/services.js';
export * from './theme/index.js';
export * from './layout/LayoutStrategyRegistry.js';
export * from './keymap/index.js';
export * from './nexus/index.js';
export * from './logger.js';
export * from './scopes/index.js';
// AF1: what a scaffold payload may contain, and the unprivileged install of a new app.
export { refusedScaffoldFiles, scaffoldFileMode, SCAFFOLD_INSTALL_ARGS, type ScaffoldFileRefusal, type ScaffoldPayloadFile } from './scopes/scaffoldPayload.js';
export { installAppDepsUnprivileged, unprivilegedInstallEnv, unprivilegedInstallPaths, INSTALL_UID, INSTALL_GID, type InstallStep } from './app-manager/unprivilegedInstall.js';
export * from './context/index.js';
export * from './contract/appContract.js';
export * from './contract/dataDirReport.js';
export * from './contract/sourceScan.js';
export * from './updater/SelfUpdater.js';
export * from './notifications/index.js';
export * from './auth/index.js';
export * from './approvals/index.js';
export * from './security/options.js';
export * from './security/SecurityPolicyStore.js';
export * from './capabilities/index.js';
export * from './system/systemIdentity.js';
export * from './system/systemApps.js';
export * from './users/profileRegistry.js';
export * from './users/userData.js';
export * from './patches/series.js';
export * from './runtimes/types.js';
export * from './runtimes/ari.js';
export * from './runtimes/requirements.js';
export * from './runtimes/registry.js';
export * from './runtimes/settingsSchema.js';
export * from './runtimes/settingsStore.js';
export * from './runtimes/migrateLegacy.js';
export * from './runtimes/container/index.js';
export { containerName, sidecarContainerName as sidecarWorkloadName } from './runtimes/container/names.js';
export * from './runtimes/proot/index.js';
// The remote provider wire (a leaf: data shapes and constants); the hub is reached through AppManager.remoteRuntimes.
export * from './runtimes/remote/protocol.js';
// Its catalog whitelist (pure): what a provider-published entry may say, and the manifest it becomes.
export * from './runtimes/remote/catalog.js';
export * from './runtimes/proot/chrootDevices.js';
export { prootOwnerActions, PROOT_SOURCE, PROOT_REF, PROOT_LOCAL_BIN, type ProotActionHost } from './runtimes/proot/actions.js';
export * from './runtimes/hostTools.js';
export * from './runtimes/respawn.js';
export * from './capabilities/apt.js';
export * from './runtimes/builtins/index.js';
export * from './security/SealedPolicyRecord.js';
export * from './homes/types.js';
export * from './homes/HomeResolver.js';
export * from './homes/appHomeAdmin.js';
export * from './identity/types.js';
export * from './identity/LinuxIdentityStore.js';
export * from './identity/passwd.js';
export * from './identity/ownershipReport.js';
export * from './identity/appOwnership.js';
export * from './identity/ownershipApply.js';
export { RUN_AS_MIGRATION_AUDIT_ACTIONS, runAsMigrationBlock, runAsOwnershipPaths, runAsOwnershipPlan } from './identity/runAsOwnership.js';
export type { RunAsOwnershipApply, RunAsOwnershipInput, RunAsOwnershipPlan, RunAsTarget } from './identity/runAsOwnership.js';
export * from './identity/privilegeReview.js';
export * from './identity/appIdentityProvider.js';
export {
  APP_ROOT_EXECUTION_OPTION, EXECUTION_AUDIT_ACTIONS, RootExecutionError, executionApproved, executionBinding, executionConfigOf,
  executionDecision, executionDigest,
} from './identity/execution.js';
export type {
  AppRootExecutionPolicy, ExecutionApproval, ExecutionApprovedVia, ExecutionBinding, ExecutionConfig, ExecutionDecision, ExecutionRequest,
} from './identity/execution.js';
export {
  HOST_ACCOUNT_AUDIT_ACTIONS, HostAccountError, hostAccountApproved, hostAccountConfigOf, hostAccountDecision, hostAccountDigest, isHostAccountApproval,
} from './identity/hostAccount.js';
export type {
  HostAccountApproval, HostAccountApprovedVia, HostAccountConfig, HostAccountDecision, HostAccountRefusal, HostAccountRequest,
} from './identity/hostAccount.js';
export { renderIdentityFiles, identityFilesSubpath, isNonRootIdentity } from './app-manager/spawn/identityArgs.js';
export * from './homes/importReport.js';
export * from './homes/importMarkers.js';
export * from './homes/plan.js';
