/**
 * The identity module contract for other kernel modules (D97 A1, Phase 8 8.B). Named re-exports only.
 */
export { appIdentityProvider, sessionHostIdentityProvider } from './appIdentityProvider.js';
export { appOwnershipSpecs, applyAppOwnership, chownTreeAt, removeTree } from './appOwnership.js';
export { ownershipJournalPath } from './ownershipApply.js';
export { appAccountName, renderGroup, renderPasswd, type PasswdEntry } from './passwd.js';
export { runAsMigrationBlock } from './runAsOwnership.js';
