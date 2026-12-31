/**
 * The @aura/core barrel (D97 A6, Phase 8 8.B). What it exports:
 *  - Foundation (types, ipc, errors, logger, system identity/apps/types) and every module's contract
 *    (`<module>/index.ts`, `types.ts`, the declared contract leaves) with `export *`;
 *  - from an implementation file only the names the shell, the CLI, the SDK, apps and os/ use, by name.
 *    Never `export *` of an implementation file; runners, managers and test-only helpers stay out
 *    (core tests import them from their dist subpath, e.g. `../dist/app-manager/ProotRunner.js`).
 * Declared leaf subpaths (package.json `exports`, loadable without the kernel): `./theme`, `./keymap`,
 * `./setup-tickets`, `./system-identity`, `./logger`, `./host-rules`, `./relay-claim`, `./aura-channel`,
 * `./system-apps`, `./workload-env`, `./scaffold-config`, and the workers `./workers/ownership-apply`, `./workers/home-seed`.
 * A new subpath is a leaf file (no runtime import of a kernel module) added to that list first.
 */
export * from './types/index.js';
export * from './ipc/OsEventBus.js';
export * from './ipc/topicMatcher.js';
export * from './ipc/kvChanged.js';
export { AppManager, getAppManager, initAppManager } from './app-manager/AppManager.js';
export type { DeveloperSurvivorReport, ModeSwitchScope, ModeSwitchScopeEntry, SwitchBuildRefusal } from './app-manager/lifecycle-types.js';
export { prodCapability, buildFailureReason, serveState, serveLabel } from './builds/appBuild.js';
export * from './capabilities/tool-allowlist.js';
export {
  readSidecarMap, setSidecars, readAliasMap, setAliases, detectSidecars, SHARED_HOME_PATH, toolchainMirrorBin,
  listToolchainBinaries, currentToolsMode, toolAllowlistProblem,
} from './builds/tool-provision.js';
export {
  INSTANCE_LIB_DIR, toolchainMirrorLib, toolchainLibFor, type LibDep, type Linkage, readLinkage, readLibMap, setLibs, stageLibs,
  stageIntoRootfs, restoreLibsFromStore, orphanedLibs, conflictingLibs,
} from './builds/tool-libs.js';
export { setPackage, packageEntry, stagePackage, removePackage } from './builds/tool-packages.js';
export {
  type MountMode, type AuraMount, type AddMountSpec, MOUNT_ROOT_PATH, PATCHES_DIR_NAME, SYSTEM_WORK_TARGET, WORK_DIR_NAME,
} from './app-manager/MountManager.js';
export { InstanceTokens } from './app-manager/InstanceTokens.js';
export { type ExecRequest } from './app-manager/SidecarManager.js';
export {
  ExecBridgeError, type RunRequest, type LogsRequest, parseSessionOpen, parseSince, parseTail, sessionCallerOf, execAudit,
} from './sessions/ExecBridge.js';
export { ROOT_AUDIT_ACTIONS, AURA_ROOT_OPTION, RootGrants } from './sessions/rootTabs.js';
export { BASE_IMAGE, type BaseImageState, BaseImage } from './builds/BaseImage.js';
export { BASE_IMAGE_BUILD_TIMEOUT_MS, INSTALL_CEILING_MS } from './builds/timeouts.js';
export { parseSpawnRequest } from './app-manager/sidecar-spec.js';
export { IntentError } from './activities/IntentResolver.js';
export {
  APP_ID_PATTERN, newOriginId, isOriginId, setOriginIdInFile, type ManifestPatch, rewriteAppIdentity, scanInstalledIdentities,
} from './app-manager/AppIdentity.js';
// D115: the Terminal filesystem API contract (a leaf: data, types, pure functions).
export * from './sessions/fsContracts.js';
export * from './permissions/index.js';
export * from './content/index.js';
export * from './interfaces/index.js';
export * from './app-hosts/index.js';
export type * from './errors/contracts.js';
export { AuraError, auraErrorOf, sourceClosedBody } from './errors/auraError.js';
export * from './theme/index.js';
export { type LayoutStrategyMeta, layoutRegistry } from './layout/LayoutStrategyRegistry.js';
export * from './keymap/index.js';
// Window flight (presentation contract, D2): the signals the Web Shell's flight service raises.
export { emitFlightSignal, type FlightSignal } from './flight/index.js';
export * from './nexus/index.js';
export * from './logger.js';
export * from './scopes/index.js';
// AF1: what a scaffold payload may contain, and the unprivileged install of a new app.
export { refusedScaffoldFiles, scaffoldFileMode, SCAFFOLD_INSTALL_ARGS, type ScaffoldPayloadFile } from './scopes/scaffoldPayload.js';
// Decision A (2026-12-23): the one app scaffold `aura dev new` and the launcher's wizard share.
export * from './scopes/scaffoldConfig.js';
export { buildScaffoldFiles, renderScaffoldManifest } from './scopes/scaffold.js';
export { installAppDepsUnprivileged } from './app-manager/unprivilegedInstall.js';
export * from './context/index.js';
export {
  contractStatus, type ContractDeclarations, contractDeclarations, type ContractFinding, contractFindings, AURA_CONTRACT,
  CONTRACT_AUDIT_ACTIONS, operationalBlock, operationalBlockOf, setupEngineMissing, type ContractStatus, type OperationalBlock,
} from './contract/appContract.js';
export { type DataDirAppInput, type DataDirAppReport, dataDirReport, liveDataDirDeps } from './contract/dataDirReport.js';
export { type ContractSourceFinding, scanContractSources } from './contract/sourceScan.js';
export { UPDATE_JOB_ID_RE, UPDATE_BRANCH_RE, SelfUpdater, toNormalSource } from './updater/SelfUpdater.js';
export { shownRemote } from './updater/releaseSource.js';
export * from './notifications/index.js';
export * from './auth/index.js';
export * from './approvals/index.js';
export * from './security/options.js';
// D117.9: the deploy.* entries' probes (plain data in, values out).
export { parseEnvFile, bindClass, deploymentProbeValues, type DeploymentFacts } from './security/deployment.js';
export {
  SECURITY_POLICY_KEY, SECURITY_POLICY_EXT_KEY, SECURITY_POLICY_MAIN_IDS, SECURITY_AUDIT_ACTIONS, SecurityOptionError, type SecurityOptionChangeResult, type SecurityPolicyResetResult, type SecurityPolicyResetChange, SecurityPolicyStore,
  LIFECYCLE_STRICT_OPTION, type LifecycleStrictDecision,
  // D117.5 (R3): the fail-closed policy state the shell shows and recovers.
  type SecurityPolicyState, type SecurityPolicyRead, isPolicyFailedClosed, failClosedPolicy,
  // reconfirm-quarantine-hint: a quarantined record's values, shown as untrusted hints only.
  type UntrustedPolicyHint, untrustedPolicyHints,
} from './security/SecurityPolicyStore.js';
export * from './capabilities/index.js';
export * from './system/systemIdentity.js';
export { isSystemName, pickSystemName, releaseSystemName, setSystemName, systemName, systemNameFile } from './system/systemName.js';
export * from './system/systemApps.js';
export {
  type ProfileFieldName, type UserProfile, profileGrantPermission, type ProfileAudience, filterProfile, parseProfilePatch,
} from './users/profileRegistry.js';
export {
  isUserPrefKey, userPrefsNamespace, appStorageNamespace, legacyAppNamespace, readUserPref, readUserPrefValue, writeUserPref,
} from './users/userData.js';
export * from './patches/index.js';
export * from './release/index.js';
export * from './runtimes/types.js';
export * from './runtimes/ari.js';
export { ANI_VERSION, ANI_FEATURE_IDS } from './runtimes/ani.js';
// D141: ASI, the Aura System Interface (contract, default provider, the fail-closed service).
export * from './asi/index.js';
export { refuseUnknownMajor, type ContractKind, type MajorRefusal } from './contract/types.js';
export * from './runtimes/ownership.js';
export * from './runtimes/requirements.js';
export { RuntimeRegistry } from './runtimes/registry.js';
export { settingsDefaults } from './runtimes/settingsSchema.js';
// D108: the one field model and the setup module's surface (contracts first; packages add named exports in setup/index.ts).
export * from './config/schema.js';
export * from './setup/index.js';
export { RUNTIME_AUDIT_ACTIONS, RuntimeChangeError, checkOverride, RuntimeSettingsStore, type RuntimePolicyState, isRuntimePolicyFailedClosed } from './runtimes/settingsStore.js';
export { type MigrationApp, migrateLegacyRuntimes, decideMigration, resolutionOf, migrationReport } from './runtimes/migrateLegacy.js';
export * from './runtimes/container/index.js';
export { hostShellCommand, hostShellLogs, sidecarAlias as sidecarWorkloadName } from './runtimes/container/names.js';
export {
  reidentifyPreview, reidentifyDecision, reidentifyRuntimeCheck, readRuntimeOwnerRecord, dockerOwnershipEngine, selfContainerId as ownershipSelfContainerId,
  offlineInventory,
  type ReidentifyPreview, type ReidentifyDecision, type ReidentifyVerdict, type RuntimeOwnerRecord,
} from './runtimes/container/ownership.js';
export * from './runtimes/proot/index.js';
export { type ArgvRunner, CHROOT_DEVICES, isChrootDevice, ensureChrootDevices } from './runtimes/proot/chrootDevices.js';
export { prootOwnerActions, PROOT_SOURCE, PROOT_REF, PROOT_LOCAL_BIN, type ProotActionHost } from './runtimes/proot/actions.js';
export { APT_VERIFY_ARGS, aptUpdateArgv, aptInstallArgv, UNVERIFIED_RE, UNVERIFIED_HINT } from './capabilities/apt.js';
export * from './runtimes/builtins/index.js';
export * from './homes/types.js';
export {
  AppHomeAdminError, importIntoAppHome, installationHomesDir, resetAppHome, deleteInstallationHomes, HOME_AUDIT_ACTIONS,
} from './homes/appHomeAdmin.js';
export * from './identity/types.js';
export { type IdentityRegistryCheck } from './identity/LinuxIdentityStore.js';
export { type OwnershipRowSpec, type OwnershipReport, buildOwnershipReport } from './identity/ownershipReport.js';
export { SOURCE_TREE_EXCLUDE, appOwnershipSpecs, chownTree } from './identity/appOwnership.js';
export { removeTree } from './system/privateDir.js';
export {
  type OwnershipApplyResult, OwnershipApplyError, selectApplyRows, restoreJournalEntries, ownershipJournalPath,
  revertOwnershipJournal, newOwnershipJournal, runOwnershipApply,
} from './identity/ownershipApply.js';
export { RUN_AS_MIGRATION_AUDIT_ACTIONS, runAsMigrationBlock, runAsOwnershipPaths, runAsOwnershipPlan } from './identity/runAsOwnership.js';
export type { RunAsOwnershipApply, RunAsOwnershipInput, RunAsOwnershipPlan, RunAsTarget } from './identity/runAsOwnership.js';
export {
  manifestPrivilegeNeeds, type InstanceHomeNow, type PrivilegeReviewInput, type PrivilegeReview, buildPrivilegeReview, RUN_AS_AUDIT_ACTIONS,
} from './identity/privilegeReview.js';
// D116 Q1-Q3: the one username policy (a contract leaf).
export {
  LINUX_USERNAME_PATTERN, LEGACY_USERNAME_PATTERN, RESERVED_USERNAMES, RESERVED_USERNAME_PREFIXES, LEGACY_ACCOUNT_PATTERN,
  LinuxAccountError, linuxAccountName, normalizeUsername, usernameReservation, validateNewUsername,
} from './identity/usernamePolicy.js';
export type { LinuxAccount, UsernameCheck, UsernameRefusal } from './identity/usernamePolicy.js';
export {
  APP_ROOT_EXECUTION_OPTION, EXECUTION_AUDIT_ACTIONS, RootExecutionError, executionApproved, executionBinding, executionConfigOf,
  executionDecision, executionDigest,
} from './identity/execution.js';
export type {
  AppRootExecutionPolicy, ExecutionApproval, ExecutionApprovedVia, ExecutionBinding, ExecutionConfig, ExecutionDecision, ExecutionRequest,
} from './identity/execution.js';
export { personalLinuxAccount } from './runtimes/spawn/identityArgs.js';
// Phase 6 L: the release this process serves (Normal layout), and whether a path lies in a release tree (D80).
export { runningRelease, inReleaseTree, developerLayoutMounts, type DeveloperMount } from './runtimes/spawn/systemTreeArgs.js';
export { type ImportReportInstallation, type ImportReport, buildImportReport } from './homes/importReport.js';
export { HomeImportMarkersError, loadHomeImportMarkers } from './homes/importMarkers.js';
export { type HomePlanInstance, type HomePlanReport, homePlan } from './homes/plan.js';
// Phase 6 K: the composition root. Loading the barrel hands every factory and collaborator in.
export { bootSystem, getSystem, restartKernel, shutdownSystem, announceShutdown, compositionFromEnv, reidentifyData, SHUTDOWN_BUDGET_MS, SHUTDOWN_HOOKS_MS } from './system/bootstrap.js';
export type * from './system/types.js';
import { composeKernel } from './system/compose.js';
// D117 R4 (owner: runAs sealing): the one execution seal port, for the run-as recovery route.
export { installationSealPort } from './system/compose.js';
/** D107-a: the start path's effective home environment, for the read-only home plan (shell identityReports). */
export { privateHomeForSpawn } from './system/compose.js';
/** D107-a: the same rule without the setup gate, for the read-only privilege review (shell identityReports). */
export { homeEnvironmentPort } from './system/compose.js';
export { ExecutionSealError, EXECUTION_SEAL_AUDIT_ACTIONS, type ExecutionMigrationRow, systemIdentityRefusal, declaresSystemIdentity } from './security/index.js';
export { userIdMigrationDeps } from './system/compose.js';
export { readBootStatus } from './system/status.js';
composeKernel();
// Phase 6 Stage 1b (6B.0, D108 A3): the frozen maintenance-start / updateInstance contract (stream M implements it).
export { MAINTENANCE_REASONS } from './app-manager/maintenance.js';
export type * from './app-manager/maintenance.js';
// Phase 6 Stage 1b (6B.0): the frozen release contracts (streams B, L, O, U, S, I; Phase 7), the one
// release path list (twin of os/release/layout.mjs) and the D94 infrastructure contracts (IC-5 fills propagate).
export * from './release/types.js';
export * as releasePaths from './release/paths.js';
// Phase 6 U: the activation reads (lock holder, writes held, the snapshot of a switch).
export { latestSnapshotInto, type WritesHeldMarker } from './release/activate.js';
export * from './infra/types.js';
export { infraExecEnv } from './infra/propagate.js';
// D94 IC-5..IC-7: the doctor and the D64 view.
export { runInfraDoctor } from './infra/doctor.js';
export { infraDownloadUrl, readInfraPolicy } from './infra/policy.js';
export { LINES_RUN_PREFIX, releaseBuildInfra } from './infra/build.js';
export {
  applyInfra, removeInfraCredential, setInfraCredential, showInfra, validateInfra, type InfraApplyResult, type InfraSubmission,
  type InfraValidation,
} from './infra/admin.js';
export type { InfraCredentialInput } from './infra/credentials.js';
// Phase 6 O: the settings overlay (the owner's grants beside the installed tree), the effective
// capability registry (release + the owner's sealed entries) and the one-shot migration of local edits.
export { applyManifestOverlay, editManifestOverlay, landOverlay, readManifestOverlay, writeManifestOverlay } from './catalog/manifestOverlay.js';
export type { ManifestOverlay, OverlayEdit } from './catalog/manifestOverlay.js';
export { writeCapabilityRegistryOverlay } from './capabilities/registryOverlay.js';
export { OverlayMigrationError, applyOverlayMigration, overlayMigrationReport } from './release/overlayMigration.js';
export type { OverlayMigrationOptions, OverlayMigrationResult } from './release/overlayMigration.js';
// The Shell Overlay API contract (owner, 2026-12-23): schema, types and limits, data only.
export * from './presentation/overlays.js';
