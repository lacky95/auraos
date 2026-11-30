/**
 * The app-manager module contract for other kernel modules (D97 A1, Phase 8 8.B): app identity, the facade
 * accessor and the sidecar templates.
 * Named re-exports only.
 */
export {
  APP_ID_PATTERN, classifyIdentity, isOriginId, readOriginId, rewriteAppIdentity, scanInstalledIdentities,
  suggestFreeAppId, tracksSource, type InstalledIdentity, type IdentityAction, type IdentityConflictKind,
} from './AppIdentity.js';
export { getAppManager } from './AppManager.js';
export { SIDECAR_NAME_RE, templateHome, templateNetwork } from './sidecar-spec.js';
