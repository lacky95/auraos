/**
 * The catalog module (D97 Phase 8, sector System Management). Stage 0: the
 * frozen contract and the factory signature only; stream D5 moves the
 * registry, manifest and enable-state region of AppManager.ts and
 * `app-manager/AppRegistry.ts` here. Not exported from the core barrel yet.
 */
export * from './types.js';
import type { AppCatalog, CatalogPorts, InstallationBinding } from './types.js';

export type CreateAppCatalog = (ports: CatalogPorts) => AppCatalog & InstallationBinding;
