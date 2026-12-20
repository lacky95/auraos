/**
 * The built-in runtimes (ARI §4.1), listed once like `SECURITY_OPTIONS`.
 * AppManager registers exactly these; `opts.runtimes` adds test-only ones.
 * Installable runtimes are designed, not built (D64 `runtime-install`,
 * reserved; ARI-2). Each module lives in `runtimes/<id>/` (5b CR, PR).
 */
import type { SandboxRunner } from '../../app-manager/SandboxRunner.js';
import type { RuntimeModule } from '../ari.js';
import { containerRuntime, type ContainerRunnerSurface } from '../container/index.js';
import type { HostToolStore, ToolsMode } from '../hostTools.js';
import type { GuardAudit } from '../container/guard.js';
import { scopeWitnessesFromEnv, type ScopeWitnessInput } from '../container/ownership.js';

/** R-4 B: the scope witnesses from the kernel's environment, for the composition point (the container runtime's guard). */
export { scopeWitnessesFromEnv };
import { prootRuntime } from '../proot/index.js';

/** What the built-ins are made from, handed in by the composition point (today's runners). */
export interface BuiltinRuntimeDeps {
  container: ContainerRunnerSurface;
  proot: SandboxRunner;
  baseRootfs: string;
  env?: Record<string, string | undefined>;
  /** The host's tools mode (tool-provision `currentToolsMode`). */
  toolsMode?: () => ToolsMode;
  /** The toolchain store the allowlist dirs are provisioned from (`tools.status`). */
  toolStore?: () => HostToolStore;
  /** The image app containers run (BaseImage `BASE_IMAGE`). */
  baseImage?: string;
  /** D121: the data dir whose D47 identity is this installation's. */
  dataDir?: string;
  /** D121 O4: the audit port for runtime ownership-guard transitions. */
  audit?: GuardAudit;
  /** R-4 B: the deployment's scope witnesses for the container runtime's guard (absent: no scope check). */
  scopeWitnesses?: () => ScopeWitnessInput;
}

export const BUILTIN_RUNTIMES: ReadonlyArray<{ id: string; create(deps: BuiltinRuntimeDeps): RuntimeModule }> = Object.freeze([
  { id: 'container', create: (d: BuiltinRuntimeDeps) => containerRuntime(d.container, {
    ...(d.toolsMode ? { toolsMode: d.toolsMode } : {}), ...(d.toolStore ? { toolStore: d.toolStore } : {}),
    ...(d.baseImage ? { baseImage: d.baseImage } : {}), ...(d.env ? { env: d.env } : {}),
    ...(d.dataDir ? { dataDir: d.dataDir } : {}), ...(d.audit ? { audit: d.audit } : {}),
    ...(d.scopeWitnesses ? { scopeWitnesses: d.scopeWitnesses } : {}),
  }) },
  { id: 'proot', create: (d: BuiltinRuntimeDeps) => prootRuntime(d.proot, {
    baseRootfs: d.baseRootfs, ...(d.env ? { env: d.env } : {}), ...(d.toolsMode ? { toolsMode: d.toolsMode } : {}),
    ...(d.toolStore ? { toolStore: d.toolStore } : {}),
  }) },
]);
