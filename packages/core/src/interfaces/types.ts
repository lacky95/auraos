/**
 * The Interface Registry contract (R1, D98/D99; Phase 8 Stage 0, frozen for
 * stream R1). Contract leaf (rule `contract-data-only`): type-only imports.
 *
 *   InterfaceCatalog         the read-only contract every consumer gets
 *                            (`AppManager.interfaces` is typed to it after R1)
 *   InterfaceRegistryWriter  internal: handed by `bootSystem()` only to the
 *                            lifecycle (spawn/stop), the custom-interface
 *                            store and the facade's coordination
 *
 * The built-in `InterfaceRegistry` class implements both. Rule
 * `interface-registry-readonly`: outside `core/src/interfaces/`, the
 * composition root and the facade, no file imports the class or uses the
 * custom layer's key literal.
 *
 * Stage 0 re-exports the view types from InterfaceRegistry.ts (type-only);
 * R1 moves their declarations here and the class imports them.
 *
 * dep-check:ports InterfaceCatalog InterfaceRegistryWriter
 */
import type { ConsumerView, InterfaceFilter, InterfaceRef, InterfaceView } from './InterfaceRegistry.js';
import type { AppInstance } from '../types/instance.js';
import type { AppManifest, CustomInterface, ProvidedInterface } from '../types/manifest.js';

export type { ConsumerView, InterfaceFilter, InterfaceRef, InterfaceSource, InterfaceStatus, InterfaceView } from './InterfaceRegistry.js';

/** `register()`'s answer (today an unexported type of the class). */
export type InterfaceRegisterResult = { ok: true } | { ok: false; error: string; status: 404 | 409 };

/** A snapshot: what the discovery endpoint and the Settings panel read. */
export interface InterfaceSnapshot { interfaces: InterfaceView[]; consumers: ConsumerView[] }

/** The read contract. Deterministic order (R7: the tie-break `id` then `instanceId`, never overriding trust). */
export interface InterfaceCatalog {
  list(filter?: InterfaceFilter): InterfaceView[];
  resolve(ref: string | InterfaceRef): InterfaceView | null;
  consumers(filter?: { appId?: string }): ConsumerView[];
  snapshot(): InterfaceSnapshot;
}

/** The internal writer. Not exported from the core barrel; never handed to the shell. */
export interface InterfaceRegistryWriter {
  /** The catalog layer from the installed manifests (a catalog projection). */
  reload(manifests: readonly AppManifest[]): void;
  /** The custom layer, hydrated by `bootSystem()` and written by its one store (`interfaces/custom.ts`). */
  setCustom(entries: readonly CustomInterface[]): void;
  registerInstance(instance: AppInstance, manifest: AppManifest | undefined): void;
  unregisterInstance(instance: AppInstance): void;
  register(instanceId: string, iface: ProvidedInterface): InterfaceRegisterResult;
  unregister(instanceId: string, name: string): boolean;
  /** The heartbeat reconcile with the instance table (a Map today; R1 may switch it to a record list). */
  reconcile(live: ReadonlyMap<string, { instance: AppInstance; manifest: AppManifest | undefined }>): { dropped: number; restored: number };
}
