/**
 * The security module contract for other kernel modules (D97 A1, Phase 8 8.B). Named re-exports only.
 */
export { initMarker, SealedPolicyRecord } from './SealedPolicyRecord.js';
export { isPolicyFailedClosed } from './SecurityPolicyStore.js';
// D117 R4 (runAs sealing): the installation execution seal, its port and its D105 refusal.
export {
  createExecutionSealPort, rekeyExecutionSeal, ExecutionSealError, migrateExecutionSeals, type ExecutionMigrationRow, type ExecutionSealRecords, EXECUTION_SEAL_AUDIT_ACTIONS, inventoryExecution, executionSealRefusal,
  type ExecutionSealPort, type ExecutionSealCheck, type ExecutionSealProblem, type ExecutionInventoryRow,
  type InstallationExecutionSeal, type SealableInstallation,
} from './installationSeal.js';
// D117 R4 (owner 2026-12-02 §1): the system-only execution identity declaration of built-in system apps.
export {
  systemIdentityRefusal, declaredSystemIdentity, declaresSystemIdentity, systemIdentityAt, isSystemIdentityDeclaration, isVerifiedSystemInstallation, SYSTEM_IDENTITY_FIELD,
  type SystemIdentityRunAs, type SystemIdentityManifest, type SystemIdentityInstallation,
} from './systemIdentity.js';
