/**
 * The app-manager module contract for other kernel modules (D97 A1, Phase 8 8.B): app identity and the facade accessor.
 * Named re-exports only. Not `sidecar-spec.ts`: it would close app-hosts -> app-manager -> builds -> app-hosts.
 */
export {
  APP_ID_PATTERN, classifyIdentity, isOriginId, readOriginId, rewriteAppIdentity, scanInstalledIdentities,
  suggestFreeAppId, tracksSource, type InstalledIdentity,
} from './AppIdentity.js';
export { getAppManager } from './AppManager.js';
