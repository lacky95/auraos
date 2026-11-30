/**
 * The handles the AppManager facade stores (D97 §3.3; `system/COMPOSITION.md` step 11). `bootSystem()`
 * builds them in today's construction order (`system/compose.ts` `composeAppManager`, golden in `test/bootstrap.test.mjs`); the facade's constructor only
 * stores them. Type-only: no runtime code.
 */
import type { AppCatalogService } from '../catalog/index.js';
import type { BuildLifecycleSteps, BuildService, StagedTreeValidation } from '../builds/index.js';
import type { ExecBridge, ExecutionContexts, RootGrants, RunAsOwnership } from '../sessions/index.js';
import type { ActivityModule } from '../activities/index.js';
import type { FlightRules, FlightTracker } from '../flight/index.js';
import type { PreviewService } from '../previews/index.js';
import type { ServiceSupervisor } from '../supervisor/index.js';
import type { InterfaceCatalog, InterfaceRegistryWriter } from '../interfaces/types.js';
import type { CustomInterfaceStore } from '../interfaces/custom.js';
import type { SetupEngine } from '../setup/ports.js';
import type { ScopeRegistry } from '../scopes/ScopeRegistry.js';
import type { AppHostServices } from '../app-hosts/services.js';
import type { AppManifest } from '../types/manifest.js';
import type { ContextMigrationDeps } from '../context/migratePhase5.js';
import type { LifecycleEngine, KernelAuthServices } from './LifecycleEngine.js';

export interface AppManagerModules {
  /** The root data dir (`/data`). */
  dataDir: string;
  /** The identity, user, grant and audit services (the composition root's accessor). */
  auth: () => KernelAuthServices;
  /** The App Host services (the catalog's installation-group defaults). */
  appHosts: () => AppHostServices;
  /** Stream C: the Context migration's app-source scanner (null: the migration waits). */
  contractScan: ((appDir: string, manifest: AppManifest, keys: readonly string[]) => ReturnType<ContextMigrationDeps['scan']>) | null;
  scopeRegistry: ScopeRegistry;
  /** catalog (D5). */
  catalog: AppCatalogService;
  /** the Interface Registry (R1): the catalog view and its writer; the custom store (null: refused). */
  interfaces: InterfaceCatalog & InterfaceRegistryWriter;
  customInterfaces: CustomInterfaceStore | null;
  /** builds (D4). */
  builds: BuildService & StagedTreeValidation & BuildLifecycleSteps;
  /** the lifecycle engine (D7). */
  lifecycle: LifecycleEngine;
  /** the setup engine (D108); null without one. */
  setup: SetupEngine | null;
  /** sessions (D6), the exec bridge and the root-tab grants. */
  sessions: ExecutionContexts & RunAsOwnership;
  execBridge: ExecBridge;
  rootGrants: RootGrants;
  /** activities (D1). */
  activities: ActivityModule;
  /** window flight (D2): the tracker in `desktop`, else every member answers `presentation-unavailable`. */
  flight: FlightTracker & FlightRules;
  /** previews (D3). */
  previews: PreviewService;
  /** the supervisor (D3). */
  supervisor: ServiceSupervisor;
}
