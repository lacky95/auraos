/**
 * The kernel-owned desired state of sidecars and mounts (D100 §13/§14;
 * ari-gap-review §5.4; master plan 8.DS). Phase 8 Stage 0: the record and its
 * ports, frozen for 8.DS (built after D7). Contract leaf (rule
 * `contract-data-only`): data, codes and ports; type-only imports.
 *
 * Where: `app-manager`, next to the lifecycle, because sidecars, mounts and
 * ports stay in app-manager as runtime capabilities (phase8-plan.md §3.2 "out of
 * scope"), `os:sidecars` is app-manager's (§3.4), and the writers of this
 * record are SidecarManager's and MountManager's policy halves. The supervisor
 * only drives the reconcile from its timer (`DesiredStateReconciler`); it owns
 * no record (its desired service state is in memory, §3.4).
 *
 * The rule of the record: **no runtime ids.** No container name or id, no PID,
 * no Docker volume name, no host path, no Docker label. Those are the
 * provider's actual state (labels stay as actual-state tags); the kernel keys
 * everything by its own ids (installation, instance, sidecar name, mount id)
 * and a spec hash, and re-resolves the runtime spec at apply time.
 *
 * dep-check:ports DesiredStateStore DesiredStateReconciler ActualStatePort
 */
import type { RuntimeOperationResult } from '../runtimes/ari.js';

/** Record version (a reader refuses an unknown major). */
export const DESIRED_STATE_VERSION = 1;

export const DESIRED_STATE_ERROR_CODES = ['desired-conflict', 'desired-unknown-version', 'desired-invalid', 'instance-not-found'] as const;
export type DesiredStateErrorCode = typeof DESIRED_STATE_ERROR_CODES[number];

/** A requested sidecar: the request as the app asked for it (SidecarSpawnRequest minus its one-shot options), never the resolved runtime spec. */
export interface DesiredSidecar {
  kind: 'sidecar';
  /** The sidecar name (`services[].name`, or `<template>-<suffix>`). */
  name: string;
  template: string;
  /** A free image (needs `sidecars.anyImage`); absent: the template's. */
  image?: string;
  env?: Record<string, string>;
  envInherit?: string[];
  command?: string[];
  mounts?: { own?: boolean; inherit?: boolean | { exclude?: string[]; mode?: 'ro' } };
  /** Runtime tool grants (names or '*'), intersected with the app's tools[] at apply. */
  tools?: string[];
  /** The hash of the resolved spec last applied (sidecar-spec.ts `specHash`): drift detection without runtime ids. */
  specHash?: string;
  /** The owning sidecar for a grandchild. */
  owner?: string;
}

/** A declared mount of a consumer (MountManager's declarations, without the bind paths). */
export interface DesiredMount {
  kind: 'mount';
  /** `<targetAppId>`, `<targetAppId>:data`, `workspace`, ... (MountManager ids). */
  id: string;
  targetAppId: string;
  mountKind: 'source' | 'data' | 'work' | 'patches' | 'workspace';
  mode: 'ro' | 'rw';
  /** When the user first asked for it (survives restores). */
  declaredAt: string;
  /** Relative to the root dataDir (kernel paths, not host paths): a `work` mount's workspace, a `patches` mount's repository. */
  workspace?: string;
  patches?: string;
  /** Mirrored from the parent instance (inheritance), not asked for. */
  inheritedFrom?: string;
}

export type DesiredWorkload = DesiredSidecar | DesiredMount;

/** The desired state of one instance, owned by app-manager. One record per instance; CAS by `generation`. */
export interface DesiredStateRecord {
  v: typeof DESIRED_STATE_VERSION;
  installationId: string;
  /** The kernel's instance id (`<appId>-<n>`), not a runtime id. */
  instanceId: string;
  appId: string;
  /** Bumped on every write; a writer passes the generation it read. */
  generation: number;
  updatedAt: string;
  workloads: DesiredWorkload[];
}

/** What the provider reports for one desired workload (actual state; runtime detail stays opaque and is never persisted). */
export interface ObservedWorkload {
  instanceId: string;
  kind: DesiredWorkload['kind'];
  /** The sidecar name or the mount id. */
  name: string;
  present: boolean;
  specHash?: string;
}

/** One reconcile outcome per workload: D100's vocabulary (ari.ts `RuntimeOperationResult`). */
export type DesiredStateResult = RuntimeOperationResult;

/** The record store (app-manager's keys; a KvPort behind it, 8.DS names the key in app-manager/keys.ts). */
export interface DesiredStateStore {
  read(instanceId: string): Promise<DesiredStateRecord | null>;
  list(): Promise<DesiredStateRecord[]>;
  /** Writes when `expectedGeneration` matches (else `desired-conflict`); returns the stored record. */
  put(record: Omit<DesiredStateRecord, 'generation' | 'updatedAt'>, expectedGeneration: number | null): Promise<DesiredStateRecord>;
  forget(instanceId: string): Promise<void>;
}

/** The provider's actual state (the runtime's `workloads` and `mounts` groups). */
export interface ActualStatePort {
  observe(instanceId: string): Promise<ObservedWorkload[]>;
}

/** Desired against actual, then apply: boot (after adoption, the boot-order golden) and once per supervisor tick. */
export interface DesiredStateReconciler {
  reconcile(instanceId?: string): Promise<DesiredStateResult[]>;
}
