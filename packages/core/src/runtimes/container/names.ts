/**
 * The container runtime's Docker names, in one place (5b CR, dup #10). A
 * name is the container module's own detail (D85 A7): the kernel addresses
 * an instance by its id and asks `endpoint()` where to dial it. 5b G moves
 * the remaining re-derivations (MountManager, PortManager, SidecarManager,
 * the shell) onto these; 5b-2's boundary test forbids new ones.
 *
 * A leaf: imports only the ownership contract leaf, so the runner and the
 * managers share it without a module cycle.
 */
import { OWNERSHIP_KEYS, OWNERSHIP_READ_KEYS, OWNERSHIP_MANAGER } from '../ownership.js';

/**
 * D121: `docker ps --format` columns with a container's ownership metadata (`OWNERSHIP_READ_KEYS` order), appended
 * after a list's own columns and read back with `ownershipFromFields`: every listed row is classified (D-5).
 */
export const OWNERSHIP_PS_COLUMNS = OWNERSHIP_READ_KEYS.map((k) => `{{.Label "${k}"}}`).join('\t');

/** D121: the `docker ps` filters of this installation's resources of one kind (the server side of the owned filter; rows are still classified). */
export function ownedFilterArgs(systemId: string, kind: string): string[] {
  return ['--filter', `label=${OWNERSHIP_KEYS.systemId}=${systemId}`, '--filter', `label=${OWNERSHIP_KEYS.managedBy}=${OWNERSHIP_MANAGER}`,
    '--filter', `label=${OWNERSHIP_KEYS.kind}=${kind}`];
}

/** `--label k=v` for each entry of a resource's ownership metadata (`ownershipMetadata`). */
export function labelArgs(labels: Readonly<Record<string, string>>): string[] {
  return Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
}

const DOCKER_NAME = /[^a-zA-Z0-9_.-]/g;
const SCOPE = /^[0-9a-f]{8}$/;

function scoped(scope: string, logical: string): string {
  if (!SCOPE.test(scope)) throw new Error(`not a physical scope: ${JSON.stringify(scope)}`);
  return `aura-${scope}-${logical.replace(DOCKER_NAME, '_')}`;
}

/**
 * D121 O6 (D-3): an instance's container, `aura-<scope>-<id>` (the scope: `deriveScope` of this installation's
 * systemId; ids sanitised to Docker's `[a-zA-Z0-9_.-]`, instance ids may hold `:`). Equal to the ownership
 * resolver's `physicalName('instance', id, scope)`. A docker handle only: the instance is dialled at its alias.
 */
export function containerName(scope: string, instanceId: string): string {
  return scoped(scope, instanceId);
}

/** D121 O6: an OS-managed sidecar's container, `aura-<scope>-<instanceId>--<name>` (= `physicalName('sidecar', …)`). */
export function sidecarContainerName(scope: string, instanceId: string, name: string): string {
  return scoped(scope, `${instanceId}--${name}`);
}

/**
 * D121 O6: an instance's network alias, `aura-<id>` (its pre-O6 container name): the DNS name the shell, its
 * sidecars and its forwarders reach it at (`--network-alias`, on every network it joins). Never a docker handle.
 */
export function instanceAlias(instanceId: string): string {
  return 'aura-' + instanceId.replace(DOCKER_NAME, '_');
}

/** D121 O6: an OS sidecar's network alias, `aura-<instanceId>--<name>`: where its instance reaches it (the view's `host`). */
export function sidecarAlias(instanceId: string, name: string): string {
  return `aura-${instanceId}--${name}`;
}

// ─── Installation-scoped names of the bootstrap and shared resources (D121 O3, D-3/D-9) ─────────────────────
// The one place for them (O11's rename step, install.sh/compose, release-ctl, the updater use the same rule):
// each equals the ownership resolver's `physicalName(kind, logical, scope)` (tested). Names are handles, never
// proof of ownership: every use still verifies the D-11 labels.

/** The installation network every workload and the shell join, `aura-<scope>-net` (= `physicalName('network', 'net', …)`). */
export const sharedNetworkName = (scope: string): string => scoped(scope, 'net');

/** A user's private Terminal network (D58), `aura-<scope>-term-<userId>` (logical `term/<userId>`). */
export const termNetworkName = (scope: string, userId: string): string => scoped(scope, `term-${userId}`);

/** An instance's workload network (D107), `aura-<scope>-inst-<instanceId>` (logical `inst/<instanceId>`). */
export const instanceNetworkName = (scope: string, instanceId: string): string => scoped(scope, `inst-${instanceId}`);

/** The master (shell) container, `aura-<scope>-shell`. A handle for host tools after `resolveMasterTarget` verified it. */
export const shellContainerName = (scope: string): string => scoped(scope, 'shell');

/** The session broker container (C9), `aura-<scope>-session-broker`. */
export const sessionBrokerName = (scope: string): string => scoped(scope, 'session-broker');

/** An installation-owned volume, `aura-<scope>-<logical>` (`app-data`, `node-modules`). */
export const volumeName = (scope: string, logical: string): string => scoped(scope, logical);

/** The Compose project of the installation, `aura-<scope>` (= ownership.ts `composeProject`). */
export const composeProjectName = (scope: string): string => {
  if (!SCOPE.test(scope)) throw new Error(`not a physical scope: ${JSON.stringify(scope)}`);
  return `aura-${scope}`;
};

/** An installation-specific image repository, `aura-<scope>-<logical>` (lower-case; `shell`, `app-<appId>`). Shared base images stay unscoped (D-10). */
export const imageRepository = (scope: string, logical: string): string => {
  if (!SCOPE.test(scope)) throw new Error(`not a physical scope: ${JSON.stringify(scope)}`);
  return `aura-${scope}-${logical.toLowerCase().replace(/[^a-z0-9_.-]/g, '-')}`;
};

// ─── Logical names others use, and the unscoped compatibility names (D9 R: one definition, here) ─────────────

/**
 * The shell's DNS alias on the installation network (compose `aliases: [aura-shell]`, D121 O6): where workloads,
 * helpers and the updater's health probe dial it, and the name people know it by. Never a docker handle.
 */
export const SHELL_ALIAS = 'aura-shell';

/** The pre-D121 (unscoped) shell container name: a docker handle only on an installation before the D121 migration. */
export const LEGACY_SHELL_NAME = 'aura-shell';

/** The shell's own hostname: its alias, or its scoped container hostname `aura-<scope>-shell` (compose `hostname:`). */
export function isShellHostname(hostname: string): boolean {
  if (hostname === SHELL_ALIAS) return true;
  const scope = scopeOfName(hostname);
  return scope !== null && hostname === shellContainerName(scope);
}

/**
 * A throwaway builder container (C10): `aura-<scope>-build-<app>`, `aura-<scope>-provision-<app>` (D121 O6); without a
 * scope (no ownership identity: argv only, the runner refuses to run it) the unscoped `aura-build-<app>`.
 */
export function builderContainerName(kind: 'build' | 'provision', appId: string, scope: string | null): string {
  return scope ? containerName(scope, `${kind}-${appId}`) : `aura-${kind}-${appId.replace(DOCKER_NAME, '_')}`;
}

/**
 * The self-updater's container of one job, `aura-updater-<jobId>` (C11). Unscoped on purpose: a job launched by the
 * previous release is still looked up under this name by the next one (`reapIfAbandoned`); its ownership is its
 * D-11 labels (`updaterLabelArgs`), never this name.
 */
export const updaterContainerName = (jobId: string): string => `aura-updater-${jobId}`;

/**
 * A pre-OS-sidecar per-app volume the app SDK created, `aura-<appId>-<volume>` (V3): a template that ran under the
 * SDK keeps its data there. Compatibility only (D121 F7: legacy sidecar volumes move to the claim mapping).
 */
export const legacySidecarVolumeName = (appId: string, volume: string): string => `aura-${appId}-${volume}`;

/** The physical scope a name of this installation starts with (`aura-<scope>-…`), or null. Parsing only, never proof. */
export function scopeOfName(name: string): string | null {
  const m = /^aura-([0-9a-f]{8})-/.exec(name);
  return m ? m[1]! : null;
}
