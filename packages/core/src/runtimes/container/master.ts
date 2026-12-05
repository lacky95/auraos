/**
 * The master (this installation's shell container) as a target (D121 OQ-7, owner decision 2026-11-30): the ONE
 * resolver every caller uses instead of the fixed name `aura-shell`: the D116 session broker's `master` target
 * inside the kernel, `aura exec master` on the host, the updater, Makefile, install.sh and os/release.
 *
 * Resolved by the full canonical systemId and verified D-11 ownership labels through the container ownership
 * resolver (`classify`, then `inspectOwned` right before it is returned); a name is never proof. Exactly one running,
 * owned `shell` must match: none → `runtime-master-unresolved`, two or more → `runtime-duplicate-identity` (D-7),
 * several installations and no systemId given → `runtime-ownership-ambiguous`. Read-only (ps/inspect only), no
 * kernel state: usable before the kernel is ready and from the host.
 *
 * `legacy: true` (host tools only, never the kernel): while NO container on the daemon carries `aura.kind=shell`
 * (an installation before the D121 migration, O11), the pre-D121 container `aura-shell` is returned with
 * `via: 'legacy'` so operators can still reach it; any labelled shell disables that path. Removed after the
 * migration's legacy cleanup (A4).
 */
import { execFileSync } from 'node:child_process';
import { OWNERSHIP_KEYS, OWNERSHIP_MANAGER, SYSTEM_ID_PATTERN } from '../ownership.js';
import { RuntimeOwnershipError } from '../types.js';
import { LEGACY_SHELL_NAME, SHELL_ALIAS, isShellHostname } from './names.js';
import { createContainerResolver, dockerOwnershipEngine, type EngineResource, type OwnershipDockerCli, type OwnershipEngine } from './ownership.js';

/** The shell's logical name and hostname test for host tools and the CLI (`@aura/core/runtime-master`; names.ts). */
export { SHELL_ALIAS, isShellHostname };

export interface MasterTarget {
  /** The exact engine id (64 hex). Every later docker call uses it, never a name. */
  containerId: string;
  /** The container's init pid on the host (`State.Pid`); 0 when the engine does not report one. */
  pid: number;
  /** The full canonical systemId it verified for (empty for `via: 'legacy'`). */
  systemId: string;
  /** Display only. */
  name: string;
  via: 'label' | 'legacy';
}

export interface ResolveMasterOptions {
  /** The installation; default `$AURA_SYSTEM_ID`; without either: the only installation with a verified master. */
  systemId?: string;
  /** Host tools only: the pre-D121 `aura-shell` while no shell on the daemon is labelled (see the header). */
  legacy?: boolean;
  /** Read-only docker CLI (tests inject one). */
  docker?: OwnershipDockerCli;
}

/** The pre-D121 master's fixed name (legacy path only). */
export const LEGACY_MASTER_NAME = LEGACY_SHELL_NAME;

/**
 * Bash for host scripts that replace the master (the self-updater's Developer ↔ Normal switch, C11):
 * `remove_master <handle> <systemId>` removes the master container only when it verifies, at that moment, as the
 * shell of installation `<systemId>` (D-11: system-id, managed-by, kind `shell`), by its exact id. Anything else
 * (foreign, unlabelled, another kind, no systemId given) is left as it is and the function fails (exit 1, the reason
 * on stderr); no such container is success (nothing to remove). The script never decides ownership by a name.
 */
export function masterRemoveScript(): string {
  const fmt = `{{.Id}}|{{index .Config.Labels "${OWNERSHIP_KEYS.systemId}"}}|{{index .Config.Labels "${OWNERSHIP_KEYS.managedBy}"}}|{{index .Config.Labels "${OWNERSHIP_KEYS.kind}"}}`;
  return `remove_master() {
  local ref="$1" sid="$2" row id rsid mgr kind
  row=$(docker inspect --type container --format '${fmt}' "$ref" 2>/dev/null) || return 0
  IFS='|' read -r id rsid mgr kind <<<"$row"
  if [ -z "$sid" ] || [ -z "$id" ] || [ "$rsid" != "$sid" ] || [ "$mgr" != "${OWNERSHIP_MANAGER}" ] || [ "$kind" != shell ]; then
    echo "remove_master: $ref is not this installation's shell (system-id '$rsid', kind '$kind'); not removed" >&2
    return 1
  fi
  docker rm -f "$id" >/dev/null 2>&1 || true
}`;
}

const readOnlyDocker: OwnershipDockerCli = (args) => execFileSync('docker', args, {
  encoding: 'utf-8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
});

const unresolved = (message: string, hint: string) => new RuntimeOwnershipError('runtime-master-unresolved', 'container', message, hint);

/** An engine whose container list is pre-filtered server side to `aura.kind=shell` (classification still decides). */
function shellEngine(docker: OwnershipDockerCli): OwnershipEngine {
  return dockerOwnershipEngine((args) => docker(args[0] === 'ps' ? [...args, '--filter', `label=${OWNERSHIP_KEYS.kind}=shell`] : args));
}

/** The master of one installation (see the header). Throws `RuntimeOwnershipError` (D105) when it is not exactly one. */
export function resolveMasterTarget(opts: ResolveMasterOptions = {}): MasterTarget {
  const docker = opts.docker ?? readOnlyDocker;
  const wanted = opts.systemId ?? (process.env['AURA_SYSTEM_ID'] || undefined);
  if (wanted !== undefined && !SYSTEM_ID_PATTERN.test(wanted)) {
    throw unresolved(`not a canonical systemId: ${JSON.stringify(wanted)}`, 'Pass the full systemId (`aura system id`).');
  }
  const engine = shellEngine(docker);
  const shells = engine.list('container');
  const labelled = shells.filter((r) => r.labels[OWNERSHIP_KEYS.kind] === 'shell');
  const candidates = wanted ? [wanted]
    : [...new Set(labelled.map((r) => r.labels[OWNERSHIP_KEYS.systemId] ?? '').filter((s) => SYSTEM_ID_PATTERN.test(s)))];

  const verified: Array<{ systemId: string; r: EngineResource; resolver: ReturnType<typeof createContainerResolver> }> = [];
  for (const systemId of candidates) {
    const resolver = createContainerResolver({ systemId, engine });
    for (const r of labelled) {
      const c = resolver.classify(r);
      if (c.class === 'owned' && c.kind === 'shell' && r.state === 'running') verified.push({ systemId, r, resolver });
    }
  }
  const installations = new Set(verified.map((v) => v.systemId));
  if (!wanted && installations.size > 1) {
    throw new RuntimeOwnershipError('runtime-ownership-ambiguous', 'container',
      `several Aura installations run on this daemon (${verified.map((v) => `${v.r.name} ${v.systemId}`).join(', ')})`,
      'Name the installation: --system-id <id> (or AURA_SYSTEM_ID).');
  }
  if (verified.length > 1) {
    throw new RuntimeOwnershipError('runtime-duplicate-identity', 'container',
      `${verified.length} running masters carry systemId ${verified[0]!.systemId} (${verified.map((v) => v.r.name).join(', ')})`,
      'On the COPY: `aura system reidentify`, then restart it.');
  }
  const one = verified[0];
  if (one) {
    // Re-verified right before it is handed out (D-5): the exact id, still owned, still a running shell.
    const again = one.resolver.inspectOwned(`container:${one.r.id}`);
    if (!again || again.kind !== 'shell' || again.engine.state !== 'running') {
      throw unresolved(`the master ${one.r.name} changed while it was resolved`, 'Retry; if it persists, `aura runtime ownership`.');
    }
    return { containerId: one.r.id, pid: pidOf(docker, one.r.id), systemId: one.systemId, name: one.r.name, via: 'label' };
  }
  if (opts.legacy && labelled.length === 0) {
    const legacy = engine.inspect('container', LEGACY_MASTER_NAME);
    if (legacy && legacy.state === 'running' && /^[0-9a-f]{64}$/.test(legacy.id) && !legacy.labels[OWNERSHIP_KEYS.systemId]) {
      return { containerId: legacy.id, pid: pidOf(docker, legacy.id), systemId: '', name: LEGACY_MASTER_NAME, via: 'legacy' };
    }
  }
  throw unresolved(
    wanted ? `no running master verifies for systemId ${wanted} on this daemon${labelled.length ? ` (labelled shells: ${labelled.map((r) => r.name).join(', ')})` : ''}`
      : labelled.length ? `the labelled shells on this daemon do not verify (${labelled.map((r) => r.name).join(', ')}): nothing is entered`
        : 'no running master on this daemon',
    'Is the installation running? `aura runtime ownership` lists what verifies; pass --system-id <id> on a daemon with several installations.');
}

function pidOf(docker: OwnershipDockerCli, id: string): number {
  try { const n = Number.parseInt(docker(['inspect', '--type', 'container', '--format', '{{.State.Pid}}', id]).trim(), 10); return Number.isFinite(n) && n > 0 ? n : 0; } catch { return 0; }
}
