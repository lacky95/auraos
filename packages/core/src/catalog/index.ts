/**
 * The catalog module (D97 Phase 8, sector System Management; stream D5): the
 * registry, manifest, enable-state and installation-binding region of
 * AppManager.ts lives in `AppCatalog.ts`, the registry in `AppRegistry.ts`,
 * the settings overlay in `manifestOverlay.ts`. Not exported from the core
 * barrel yet (the barrel still names `AppRegistry.ts` and `manifestOverlay.ts`
 * directly).
 */
export * from './types.js';
export { CATALOG_KV_PREFIXES, ENABLED_KEY } from './keys.js';
export { AppRegistry, type AppRegistryOptions } from './AppRegistry.js';
export { AppCatalogService, type CatalogOptions, type InstallRecoveryOutcome } from './AppCatalog.js';
export { appDisabledError } from './errors.js';
export {
  MANIFEST_OVERLAY_VERSION, ManifestOverlayError, applyManifestOverlay, dropManifestOverlay, editManifestOverlay, endOverlayGrants, landOverlay, manifestOverlayPath,
  mergeManifestOverlays, normalizeManifestOverlay, overlayFromDiff, parseManifestOverlay, readManifestOverlay, settleIdOnlyOverlays, writeManifestOverlay,
  type ManifestOverlay, type OverlayEdit, type OverlayListOps,
} from './manifestOverlay.js';
import type { AppCatalog, CatalogPorts, InstallationBinding } from './types.js';

export type CreateAppCatalog = (ports: CatalogPorts) => AppCatalog & InstallationBinding;
