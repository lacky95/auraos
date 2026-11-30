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
