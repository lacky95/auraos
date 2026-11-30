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

/** An instance's container: `aura-<id>`, sanitised to Docker's `[a-zA-Z0-9_.-]` (instance ids may hold `:`). */
export function containerName(instanceId: string): string {
  return 'aura-' + instanceId.replace(/[^a-zA-Z0-9_.-]/g, '_');
}

/** An OS-managed sidecar's container: `aura-<instanceId>--<name>` (SidecarManager). */
export function sidecarContainerName(instanceId: string, name: string): string {
  return `aura-${instanceId}--${name}`;
}
