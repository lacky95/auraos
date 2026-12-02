import { execFileSync } from 'node:child_process';
import { labelArgs, ownedFilterArgs, termNetworkName as scopedTermNetworkName, instanceNetworkName as scopedInstanceNetworkName } from './names.js';
import { deriveScope } from './ownership.js';
import { OWNERSHIP_KEYS, classifyOwnership, ownershipMetadata, type OwnershipInput } from '../ownership.js';
import { RuntimeOwnershipError } from '../types.js';

/**
 * The private Terminal networks (D58): one internal Docker network per user,
 * `aura-<scope>-term-<userId>` (D121 O3: this installation's physical scope), shared only by that user's System Terminals and the
 * shell. A Terminal's own servers (PTY, MCP, session control) listen only on
 * its address there, so no app can connect to them; the shell dials that
 * address. The Terminal also stays on the shared app network for its
 * outgoing traffic (spawn/networkArgs.ts).
 *
 * Created lazily, on a user's first Terminal spawn; the shell joins each one
 * when it is created and again at boot (`joinExisting`), since a recreated
 * shell container starts on its compose networks only. Never removed: a
 * user's network outlives their Terminals.
 *
 * Network names stay inside the container runtime (D85 A7): nothing outside
 * it builds or reads them.
 *
 * D121 (F6, D58/D107 refined): a network is created with this installation's
 * ownership labels (kind `network`, logical `term/<userId>` or
 * `inst/<instanceId>`); `ensure` uses an existing one, and `joinExisting`
 * joins one, only when it verifies as this installation's network of that
 * logical id. A foreign or ambiguous network of the same name (another
 * installation's, a pre-D121 unlabelled one) is never used or joined: the
 * spawn fails closed with D105 `runtime-ownership-collision`. Part of the container module since 5b-2 D-T
 * (was app-manager/TermNetworks.ts): a mechanism of this runtime only, used
 * by its runner's spawn; the kernel never sees a network.
 */

/** Label on a Terminal network: the user it belongs to. */
export const TERM_NETWORK_USER_LABEL = 'aura.term.user';
/** Label on a Terminal container: the private network its servers listen on. */
export const TERM_NETWORK_CONTAINER_LABEL = 'aura.term.net';

const USER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** D121 O3: a Terminal network name of exactly this installation's scope (`ls` lists only owned ones; this pins the shape). */
const termNameRe = (scope: string): RegExp => new RegExp(`^aura-${scope}-term-[a-z0-9][a-z0-9._-]{0,63}$`);
const IPV4_CIDR_RE = /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/;

export interface TermNetwork {
  /** `aura-<scope>-term-<userId>`. */
  name: string;
  /** Its IPv4 subnet (CIDR): the Terminal listens on its address inside it. */
  subnet: string;
}

/** Runs the docker CLI: stdout, or a throw (with `stderr`) on a non-zero exit. */
export type DockerCli = (args: string[]) => string;

const dockerCli: DockerCli = (args) => execFileSync('docker', args, {
  encoding: 'utf-8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'],
});

/** The private network of `userId` in this installation's `scope` (D121 O3). Throws for an id that can't name one. */
export function termNetworkName(scope: string, userId: string): string {
  if (!USER_ID_RE.test(userId)) throw new Error(`no Terminal network for user id ${JSON.stringify(userId)}`);
  return scopedTermNetworkName(scope, userId);
}

const errText = (err: unknown): string =>
  String((err as { stderr?: string }).stderr ?? '') + String((err as Error).message ?? '');

interface Inspected { id: string; internal: boolean; user: string | undefined; subnets: string[]; labels: Record<string, string> }

/** A network's facts (id, internal, the value of `label`, its subnets, its labels); null when it doesn't exist. */
function inspectNetwork(docker: DockerCli, name: string, label: string): Inspected | null {
  let out: string;
  try {
    out = docker(['network', 'inspect', '-f',
      `{{.Internal}}\t{{index .Labels "${label}"}}\t{{range .IPAM.Config}}{{.Subnet}} {{end}}\t{{.Id}}\t{{json .Labels}}`, name]);
  } catch (err) {
    if (/no such network|not found/i.test(errText(err))) return null;
    throw new Error(`cannot inspect ${name}: ${errText(err).trim()}`);
  }
  const [internal, user, subnets, id, labels] = out.trim().split('\t');
  let parsed: Record<string, string> = {};
  try { parsed = (JSON.parse(labels ?? 'null') ?? {}) as Record<string, string>; } catch { /* none: ambiguous */ }
  return {
    id: id ?? '',
    internal: internal === 'true',
    user: user && user !== '<no value>' ? user : undefined,
    subnets: (subnets ?? '').split(' ').map((s) => s.trim()).filter(Boolean),
    labels: parsed,
  };
}

/** This installation's identity, as the runner hands it in (D121); null: unset, nothing is created, used or joined. */
export type NetworkOwner = { systemId: () => string } | null;

function ownerId(owner: NetworkOwner, name: string): string {
  if (!owner) throw new Error(`${name}: the container runtime has no ownership identity; no network is created, used or joined (D121)`);
  return owner.systemId();
}

/** `--label` args of a new network of this installation (D-11). */
function networkLabels(systemId: string, input: Omit<OwnershipInput, 'systemId' | 'kind'>): string[] {
  return labelArgs(ownershipMetadata({ systemId, kind: 'network', ...input }));
}

/** Refuses a network that is not this installation's network `logical` (D121 F6: never used or joined). */
function requireOwnedNetwork(net: Inspected, name: string, systemId: string, logical: string): void {
  const v = classifyOwnership(net.labels, systemId, { expectKind: 'network' });
  if (v.class === 'owned' && net.labels[OWNERSHIP_KEYS.logical] === logical) return;
  throw new RuntimeOwnershipError('runtime-ownership-collision', 'container',
    `${name} is held by ${v.class} network ${net.id.slice(0, 12)} (${v.class === 'owned' ? 'another logical resource' : v.reason}); refusing to use it`,
    'aura runtime ownership names it; adopt it (`aura runtime adopt`), or remove it outside Aura if it is not needed',
    { ref: `network:${net.id}`, name, kind: 'network', class: v.class, reason: v.class === 'owned' ? 'kind-mismatch' : v.reason, ...(v.systemId ? { systemId: v.systemId } : {}) });
}

/** The names `ls` lists (this installation's networks carrying `label`), each joined only when it verifies as owned. */
function listOwnedNetworks(docker: DockerCli, systemId: string, label: string, nameRe: RegExp): string[] {
  return docker(['network', 'ls', '--filter', `label=${label}`, ...ownedFilterArgs(systemId, 'network'), '--format', '{{.Name}}'])
    .split('\n').map((s) => s.trim()).filter((n) => nameRe.test(n));
}

/** `container` joins `name` unless it is on it already (`tag`: the log prefix; `alias`: its network alias there, D121 O6). */
function joinNetwork(docker: DockerCli, container: string, name: string, tag: string, who: string, alias?: string): void {
  const joined = docker(['inspect', '-f', '{{json .NetworkSettings.Networks}}', container]);
  const nets = JSON.parse(joined.trim() || '{}') as Record<string, unknown> | null;
  if (nets && Object.hasOwn(nets, name)) return;
  try {
    docker(['network', 'connect', ...(alias ? ['--alias', alias] : []), name, container]);
    console.log(`[${tag}] ${who} joined ${name}`);
  } catch (err) {
    if (!/already exists|already attached/i.test(errText(err))) throw new Error(`${who} cannot join ${name}: ${errText(err).trim()}`);
  }
}

// @security-control inv.terminal-network-private
export class TermNetworks {
  constructor(
    /** The shell's own container (id or name); null when unknown. */
    private readonly shellRef: () => string | null,
    private readonly docker: DockerCli = dockerCli,
    /** D121: this installation's identity (the runner's `ownedBy`). */
    private readonly owner: NetworkOwner = null,
  ) {}

  /**
   * The user's network, created when missing, with the shell joined. Throws
   * (the Terminal spawn then fails closed, never falling back to the shared
   * network) when it can't be made, isn't `--internal`, belongs to another
   * user, has no IPv4 subnet, or the shell can't join it.
   */
  ensure(userId: string): TermNetwork {
    const systemId = ownerId(this.owner, `Terminal network of ${userId}`);
    const name = termNetworkName(deriveScope(systemId), userId);
    const logical = `term/${userId}`;
    let net = this.inspect(name);
    if (!net) {
      try {
        this.docker(['network', 'create', '--internal', '--label', `${TERM_NETWORK_USER_LABEL}=${userId}`,
          ...networkLabels(systemId, { logical, user: userId }), name]);
        console.log(`[TermNetworks] created ${name}`);
      } catch (err) {
        // Another spawn may have created it meanwhile; the inspect below decides.
        if (!/already exists/i.test(errText(err))) throw new Error(`cannot create ${name}: ${errText(err).trim()}`);
      }
      net = this.inspect(name);
      if (!net) throw new Error(`${name} is missing after create`);
    }
    requireOwnedNetwork(net, name, systemId, logical);
    if (!net.internal) throw new Error(`${name} exists but is not an internal network; refusing to put a Terminal on it`);
    if (net.user !== userId) throw new Error(`${name} exists but is not labelled ${TERM_NETWORK_USER_LABEL}=${userId}; refusing to use it`);
    const subnet = net.subnets.find((s) => IPV4_CIDR_RE.test(s));
    if (!subnet) throw new Error(`${name} has no IPv4 subnet`);
    this.joinShell(name);
    return { name, subnet };
  }

  /**
   * At boot: the shell joins every existing Terminal network it is not on,
   * so adopted Terminals are reachable before the first health probe.
   * Best-effort per network; a failure is logged and leaves that user's
   * Terminals unreachable (closed), never exposed.
   */
  joinExisting(): void {
    let names: string[];
    let systemId: string;
    let prefix: string;
    try {
      systemId = ownerId(this.owner, 'Terminal networks');
      prefix = `aura-${deriveScope(systemId)}-term-`;
      names = listOwnedNetworks(this.docker, systemId, TERM_NETWORK_USER_LABEL, termNameRe(deriveScope(systemId)));
    } catch (err) {
      console.warn(`[TermNetworks] listing Terminal networks failed: ${errText(err).trim()}`);
      return;
    }
    for (const name of names) {
      try {
        const net = this.inspect(name);
        if (!net?.internal) { console.warn(`[TermNetworks] ${name} is not internal; not joined`); continue; }
        requireOwnedNetwork(net, name, systemId, `term/${name.slice(prefix.length)}`);
        this.joinShell(name);
      } catch (err) {
        console.warn(`[TermNetworks] joining ${name} failed: ${(err as Error).message}`);
      }
    }
  }

  private inspect(name: string): Inspected | null {
    return inspectNetwork(this.docker, name, TERM_NETWORK_USER_LABEL);
  }

  private joinShell(name: string): void {
    const shell = this.shellRef();
    if (!shell) throw new Error(`the shell's own container is unknown; cannot join ${name}`);
    joinNetwork(this.docker, shell, name, 'TermNetworks', 'the shell');
  }
}

// ─── Per-instance workload networks (D107, Phase 6 net-iso) ─────────────────

/** Label on an instance network: the instance it belongs to. */
export const INSTANCE_NETWORK_LABEL = 'aura.inst.net';
/** D121 O3: an instance network name of exactly this installation's scope. */
const instanceNameRe = (scope: string): RegExp => new RegExp(`^aura-${scope}-inst-[a-zA-Z0-9][a-zA-Z0-9_.-]{0,120}$`);

/** The workload network of `instanceId` in `scope` (`aura-<scope>-inst-<id>`, sanitised to Docker's name characters). */
export function instanceNetworkName(scope: string, instanceId: string): string {
  const name = scopedInstanceNetworkName(scope, instanceId);
  if (!instanceNameRe(scope).test(name)) throw new Error(`no instance network for instance id ${JSON.stringify(instanceId)}`);
  return name;
}

/**
 * Per-instance workload networks (D107 `network.isolation: 'instance'`): one
 * bridge network per instance, `aura-<scope>-inst-<instanceId>`, shared only by that
 * instance's own container, its isolated workloads (sidecars) and the shell.
 * The D58 pattern of the Terminal networks above, for workloads: nothing on
 * the shared app network reaches an isolated workload, its own instance does
 * (by the workload's name), and so does the shell (readiness, the OS API).
 *
 * Not `--internal`: an isolated workload has no other network, so this one
 * carries its outgoing traffic; Docker keeps separate bridge networks apart,
 * so no other app's container can connect into it.
 *
 * Created when the instance's first isolated workload is; the shell joins it
 * then and again at boot (`joinExisting`). The instance's container joins it
 * at every isolated workload's create and adopt (`attach`), so a restarted
 * instance is back on it before it calls its workloads. Never removed:
 * instance ids recycle within their app.
 */
export class InstanceNetworks {
  constructor(
    /** The shell's own container (id or name); null when unknown. */
    private readonly shellRef: () => string | null,
    private readonly docker: DockerCli = dockerCli,
    /** D121: this installation's identity (the runner's `ownedBy`). */
    private readonly owner: NetworkOwner = null,
  ) {}

  /**
   * The instance's network, created when missing, with the shell and the
   * instance's own container (`instanceContainer`) joined, at its alias (D121 O6: `instanceAlias`). Throws (the
   * workload is then not created: fail closed, never put on the shared
   * network) when it can't be made, belongs to another instance, or either
   * can't join.
   */
  ensure(instanceId: string, instanceContainer: string, instanceAlias?: string): string {
    const systemId = ownerId(this.owner, `instance network of ${instanceId}`);
    const name = instanceNetworkName(deriveScope(systemId), instanceId);
    const logical = `inst/${instanceId}`;
    let net = inspectNetwork(this.docker, name, INSTANCE_NETWORK_LABEL);
    if (!net) {
      try {
        this.docker(['network', 'create', '--label', `${INSTANCE_NETWORK_LABEL}=${instanceId}`,
          ...networkLabels(systemId, { logical, parent: instanceId }), name]);
        console.log(`[InstanceNetworks] created ${name}`);
      } catch (err) {
        if (!/already exists/i.test(errText(err))) throw new Error(`cannot create ${name}: ${errText(err).trim()}`);
      }
      net = inspectNetwork(this.docker, name, INSTANCE_NETWORK_LABEL);
      if (!net) throw new Error(`${name} is missing after create`);
    }
    requireOwnedNetwork(net, name, systemId, logical);
    if (net.user !== instanceId) throw new Error(`${name} exists but is not labelled ${INSTANCE_NETWORK_LABEL}=${instanceId}; refusing to use it`);
    const shell = this.shellRef();
    if (!shell) throw new Error(`the shell's own container is unknown; cannot join ${name}`);
    joinNetwork(this.docker, shell, name, 'InstanceNetworks', 'the shell');
    joinNetwork(this.docker, instanceContainer, name, 'InstanceNetworks', instanceContainer, instanceAlias);
    return name;
  }

  /** At boot: the shell joins every existing instance network (best effort; a failure leaves it unreachable, never exposed). */
  joinExisting(): void {
    let names: string[];
    let systemId: string;
    try {
      systemId = ownerId(this.owner, 'instance networks');
      names = listOwnedNetworks(this.docker, systemId, INSTANCE_NETWORK_LABEL, instanceNameRe(deriveScope(systemId)));
    } catch (err) {
      console.warn(`[InstanceNetworks] listing instance networks failed: ${errText(err).trim()}`);
      return;
    }
    const shell = this.shellRef();
    if (!shell) return;
    for (const name of names) {
      try {
        // D121 (F6): joined only when it verifies as this installation's network of its instance.
        const net = inspectNetwork(this.docker, name, INSTANCE_NETWORK_LABEL);
        if (!net?.user) { console.warn(`[InstanceNetworks] ${name} has no instance label; not joined`); continue; }
        requireOwnedNetwork(net, name, systemId, `inst/${net.user}`);
        joinNetwork(this.docker, shell, name, 'InstanceNetworks', 'the shell');
      } catch (err) { console.warn(`[InstanceNetworks] joining ${name} failed: ${(err as Error).message}`); }
    }
  }
}
