/**
 * The reserved `setup` module boundary (D108 A4; D97 Phase 8 Stage 0, frozen
 * for wave 1). The 7c setup engine (`service.ts`, `ports.ts`) already
 * implements it; this leaf names the part the decomposed modules consume, so
 * none of them depends on the engine:
 *
 *   - setup state (operational state, desired configuration, digests) is owned
 *     by `setup` alone (`app:config:*`, the installation's `setup` summary);
 *   - the start gate (lifecycle `spawnContext`, activities `startIntent`, the
 *     supervisor skip, the catalog's effective manifest) CONSULTS it and never
 *     writes it;
 *   - an app without `setup`/`profiles` never reaches it.
 *
 * Contract leaf (rule `contract-data-only`): type-only imports.
 *
 * dep-check:ports SetupBoundary SetupBoundaryLifecycle
 */
import type { SetupGate } from './ports.js';

/**
 * What lifecycle, activities, supervisor and catalog may ask of setup: a
 * structural subset of `SetupGate` (ports.ts), so `SetupEngine` satisfies it
 * unchanged. `check` (the gate at spawn), `knownBlock` (the supervisor skip,
 * startIntent's `setup-required`), `manifestView` (the effective manifest),
 * `effectiveHome` (the warm pool never warms a `private` app), `sidecarValues`
 * (P4 values for sidecar env).
 */
export type SetupBoundary = Pick<SetupGate, 'check' | 'knownBlock' | 'manifestView' | 'effectiveHome' | 'sidecarValues'>;

/** The facade's side of the boundary: the engine's recovery and subscriptions (init, shutdown). */
export type SetupBoundaryLifecycle = Pick<SetupGate, 'start' | 'stop'>;
