/**
 * The container runtime's ownership resolver (D121, PLAN §2 O1; owner
 * decisions D-3, D-5, D-7, D-8, D-11, D-12). The one place where this runtime
 * maps the ARI ownership vocabulary (`../ownership.ts`) onto Docker labels,
 * derives physical names, discovers resources, classifies them as owned,
 * foreign or ambiguous, detects scope collisions and evaluates the
 * duplicate-identity guard.
 *
 * Read-only by construction: the engine it is handed can only list and
 * inspect. Every mutating path (adopt apply, GC apply, the lifecycle
 * conversion of F1-F8) joins in the Phase 8 stream 8.O and uses this
 * resolver; nothing here creates, changes or removes a resource.
 *
 * Rules (D-3, D-5):
 *   - a name or prefix is never ownership: the `aura.system-id` label decides;
 *   - names only DISCOVER candidates (Aura-shaped, unlabelled resources are
 *     reported as ambiguous) and guess a display kind;
 *   - foreign and ambiguous resources are reported, never touched.
 *
 * The scope is OQ-3's versioned derivation (`deriveScope`, `SCOPE_ALGORITHM`);
 * a scope collision fails every create, adopt and modify closed (`assertCreatable`,
 * the adopt plan).
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import {
  OWNERSHIP_KEYS, ASSOCIATION_KEYS, RUNTIME_RESOURCE_KINDS, SYSTEM_ID_PATTERN, classifyOwnership, countByClass, runtimeOwnershipDigest, ownershipMetadata,
  GC_RETENTION_DEFAULTS, type AdoptEvidence, type AdoptPlan, type AdoptPlanItem, type AdoptPreviewRequest, type GcPlan, type GcPlanItem, type GcRequired, type OwnershipCollision,
  type InventoryRequest, type LegacyInventory, type OwnershipGuard, type OwnershipInput, type ScopeWitnessFailure, type ScopeWitnessReport, type RuntimeOwnershipReport, type OwnershipResource, type RuntimeOwnership, type RuntimeResourceKind,
} from '../ownership.js';
// D121 O6: the pre-O6 (legacy) names are today's network aliases: the claim mapping and the evidence match them.
import { instanceAlias as containerName, sidecarAlias as sidecarContainerName, sharedNetworkName, shellContainerName, scopeOfName } from './names.js';
import { RuntimeOwnershipError } from '../types.js';
import type { RespawnEntry } from '../respawn.js';
import { containerGc, type GcDockerCli } from './gc.js';
import { acceptMigration, migrationStatus } from './migration.js';

// ─── Scope and physical names (D-3) ──────────────────────────────────────────

/**
 * The physical scope (OQ-3, owner decision 2026-11-30): the first 8 lowercase hex of
 * SHA-256("aura-scope/1:" + canonical systemId). Versioned (`SCOPE_ALGORITHM`): a new
 * algorithm is a new version string, never a silent change. Deterministic test vectors in
 * runtime-ownership.test.mjs. Never an authority (the label decides); a collision with a
 * resource of another (or no verifiable) installation is detected before any create, adopt
 * or modify and fails closed. Docker-runtime only: other runtimes may use namespaces.
 */
export const SCOPE_ALGORITHM = 'aura-scope/1';

/** The physical scope of an installation: `aura-<scope>-…`. Never stored as identity; never proof. */
export function deriveScope(systemId: string): string {
  if (!SYSTEM_ID_PATTERN.test(systemId)) throw new Error(`not a canonical systemId: ${JSON.stringify(systemId)}`);
  return createHash('sha256').update(`${SCOPE_ALGORITHM}:${systemId}`).digest('hex').slice(0, 8);
}

/** Docker's object-name rule; image repositories are lower-case. */
const DOCKER_OBJECT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;
const IMAGE_REPOSITORY = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

/** Why a full physical name is not usable (Docker name rules, the DNS label limit for workloads and networks), or null. */
export function physicalNameProblem(kind: RuntimeResourceKind, name: string): string | null {
  if (kind === 'image') return IMAGE_REPOSITORY.test(name) && name.length <= 128 ? null : `${name} is not a valid image repository`;
  if (!DOCKER_OBJECT_NAME.test(name)) return `${name} is not a valid Docker object name`;
  if (kind === 'volume') return name.length <= 255 ? null : `${name} is longer than 255 characters`;
  return null;
}

/** DNS caps a label (a container's hostname, a network alias) at 63 characters. */
export const HOSTNAME_MAX = 63;
const DOCKER_NAME = /[^a-zA-Z0-9_.-]/g;

/** A name that fits a DNS label: unchanged when short enough, else a readable head plus a stable hash. */
export function hostnameOf(name: string): string {
  const clean = name.replace(DOCKER_NAME, '_');
  if (clean.length <= HOSTNAME_MAX) return clean;
  const hash = createHash('sha256').update(clean).digest('hex').slice(0, 10);
  return `${clean.slice(0, HOSTNAME_MAX - hash.length - 1).replace(/[-_.]+$/, '')}-${hash}`;
}

/** The logical part of a physical name, per kind (D-3: logical names stay as they are inside Aura). */
function logicalSegment(kind: RuntimeResourceKind, logical: string): string {
  switch (kind) {
    case 'shell': return 'shell';
    case 'session-broker': return 'session-broker';
    case 'instance': return logical.replace(DOCKER_NAME, '_');
    case 'network': {
      // `net` (the installation network), `term/<userId>` (D58), `inst/<instanceId>` (D107).
      const [k, id] = logical.split('/', 2);
      return id === undefined ? (k ?? '') : `${k}-${id.replace(DOCKER_NAME, '_')}`;
    }
    default: return logical.replace(DOCKER_NAME, '_');
  }
}

/** The scoped physical name of a resource: `aura-<scope>-<logical>` (D-3). Images: the repository part. */
export function physicalName(kind: RuntimeResourceKind, logical: string, scope: string): string {
  if (!/^[0-9a-f]{8}$/.test(scope)) throw new Error(`not a physical scope: ${JSON.stringify(scope)}`);
  const name = kind === 'image' ? `aura-${scope}-${logical.toLowerCase().replace(/[^a-z0-9_.-]/g, '-')}` : `aura-${scope}-${logicalSegment(kind, logical)}`;
  const problem = physicalNameProblem(kind, name);
  if (problem) throw new Error(problem);
  return name;
}

/** The Compose project of a scoped installation. */
export const composeProject = (scope: string): string => `aura-${scope}`;

/**
 * Today's (legacy, unscoped) physical name of a resource, for the claim
 * mapping (D-4) and for evidence: what the pre-D121 code named it.
 */
export function legacyName(kind: RuntimeResourceKind, logical: string): string | null {
  switch (kind) {
    case 'shell': return 'aura-shell';
    case 'session-broker': return 'aura-session-broker';
    case 'instance': return containerName(logical);
    case 'sidecar': { const i = logical.indexOf('--'); return i > 0 ? sidecarContainerName(logical.slice(0, i), logical.slice(i + 2)) : null; }
    case 'network': {
      if (logical === 'net') return 'aura-net';
      const [k, id] = logical.split('/', 2);
      return id === undefined ? null : `aura-${k}-${id}`;
    }
    default: return null;
  }
}

/** What a resource would carry and be called (D-11 metadata plus the scoped name). */
export function physical(input: OwnershipInput, scope: string): { name: string; hostname: string; labels: Record<string, string> } {
  const name = physicalName(input.kind, input.logical, scope);
  return { name, hostname: hostnameOf(name), labels: ownershipMetadata(input) };
}

// ─── The engine (read-only) ──────────────────────────────────────────────────

export type EngineType = 'container' | 'network' | 'volume' | 'image';

/** A Docker object as the resolver reads it. `id`: the exact engine id (volumes: their name). */
export interface EngineResource {
  type: EngineType;
  id: string;
  name: string;
  labels: Record<string, string>;
  /** Containers: Docker's state (`running`, `exited`, …). */
  state?: string;
  /** Containers: when it last exited (epoch ms; absent: never, or unknown). GC retention ages from it. */
  finishedAt?: number;
  /** Containers: the volumes it mounts. */
  mounts?: Array<{ name: string; destination: string }>;
  /** Containers: the networks it joined. Networks: the container ids on it. */
  networks?: string[];
  members?: string[];
  /** Images: repository tags. */
  tags?: string[];
}

/** List and inspect only: there is no mutating member, by design. */
export interface OwnershipEngine {
  list(type: EngineType): EngineResource[];
  inspect(type: EngineType, id: string): EngineResource | null;
}

/** Runs the docker CLI (stdout; throws on non-zero). Same shape as networks.ts `DockerCli`. */
export type OwnershipDockerCli = (args: string[]) => string;

const readOnlyDocker: OwnershipDockerCli = (args) => execFileSync('docker', args, {
  encoding: 'utf-8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
});

/** The only docker verbs the resolver may run (the conformance kit checks recorded calls against it). */
export const READ_ONLY_DOCKER_VERBS: ReadonlyArray<readonly string[]> = Object.freeze([
  ['ps'], ['inspect'], ['network', 'ls'], ['network', 'inspect'], ['volume', 'ls'], ['volume', 'inspect'], ['image', 'ls'], ['image', 'inspect'],
]);

type Inspect = Record<string, unknown> & { Id?: string; Name?: string; Labels?: Record<string, string> | null; Config?: { Labels?: Record<string, string> | null };
  State?: { Status?: string; FinishedAt?: string }; Mounts?: Array<{ Type?: string; Name?: string; Destination?: string }>;
  NetworkSettings?: { Networks?: Record<string, unknown> }; Containers?: Record<string, unknown> | null; RepoTags?: string[] | null };

function fromInspect(type: EngineType, o: Inspect): EngineResource {
  const labels = { ...((type === 'container' || type === 'image' ? o.Config?.Labels : o.Labels) ?? {}) };
  const id = type === 'volume' ? String(o.Name ?? '') : String(o.Id ?? '');
  const name = type === 'image' ? String(o.RepoTags?.[0] ?? id) : String(o.Name ?? '').replace(/^\//, '');
  const r: EngineResource = { type, id, name, labels };
  if (type === 'container') {
    r.state = o.State?.Status ?? 'unknown';
    const fin = Date.parse(String(o.State?.FinishedAt ?? ''));
    // Docker writes 0001-01-01T00:00:00Z for a container that never exited.
    if (Number.isFinite(fin) && fin > 0) r.finishedAt = fin;
    r.mounts = (o.Mounts ?? []).filter((m) => m.Type === 'volume' && m.Name).map((m) => ({ name: String(m.Name), destination: String(m.Destination ?? '') }));
    r.networks = Object.keys(o.NetworkSettings?.Networks ?? {});
  }
  if (type === 'network') r.members = Object.keys(o.Containers ?? {});
  if (type === 'image') r.tags = [...(o.RepoTags ?? [])];
  return r;
}

/** One `docker inspect` object as the resolver reads it (the O4 guard's async candidates use it too). */
export const fromInspectJson = (type: EngineType, o: unknown): EngineResource => fromInspect(type, o as Inspect);

/** The engine over the docker CLI: `ls` for ids, then batched `inspect` for full labels (values may hold commas). */
export function dockerOwnershipEngine(docker: OwnershipDockerCli = readOnlyDocker): OwnershipEngine {
  const lsArgs: Record<EngineType, string[]> = {
    container: ['ps', '-aq', '--no-trunc'],
    network: ['network', 'ls', '-q', '--no-trunc'],
    volume: ['volume', 'ls', '-q'],
    // Images: only labelled ones (installation images carry aura.system-id); shared base images are no resource of an installation.
    image: ['image', 'ls', '-q', '--no-trunc', '--filter', `label=${OWNERSHIP_KEYS.systemId}`],
  };
  const inspectArgs = (type: EngineType, ids: string[]): string[] =>
    type === 'container' ? ['inspect', '--type', 'container', ...ids]
      : type === 'image' ? ['image', 'inspect', ...ids] : [type, 'inspect', ...ids];
  const inspectMany = (type: EngineType, ids: string[]): EngineResource[] => {
    const out: EngineResource[] = [];
    for (let i = 0; i < ids.length; i += 50) {
      const parsed = JSON.parse(docker(inspectArgs(type, ids.slice(i, i + 50)))) as Inspect[];
      for (const o of parsed) out.push(fromInspect(type, o));
    }
    return out;
  };
  return {
    list(type) {
      const ids = [...new Set(docker(lsArgs[type]).split('\n').map((s) => s.trim()).filter(Boolean))];
      return ids.length ? inspectMany(type, ids) : [];
    },
    inspect(type, id) {
      try { return inspectMany(type, [id])[0] ?? null; } catch { return null; }
    },
  };
}

/** This process's own container id, from its mountinfo (as SelfUpdater does); null outside a container. */
export function selfContainerId(mountinfo: () => string = () => readFileSync('/proc/self/mountinfo', 'utf-8')): string | null {
  try { return mountinfo().match(/\/containers\/([0-9a-f]{64})\//)?.[1] ?? null; } catch { return null; }
}

// ─── Discovery and classification (D-5) ──────────────────────────────────────

const AURA_NAME = /(^|_)aura[-_]/;
const hasAuraLabel = (labels: Record<string, string>) => Object.keys(labels).some((k) => k.startsWith('aura.'));

/** Discovery only: a candidate worth classifying. Never ownership. */
export function isAuraShaped(r: EngineResource): boolean {
  if (r.labels[OWNERSHIP_KEYS.systemId] !== undefined) return true;
  if (r.type === 'image') return false;
  return hasAuraLabel(r.labels) || AURA_NAME.test(r.name);
}

/** A display kind for an unlabelled resource, from its type, name and legacy labels. Never used for a decision about ownership. */
export function guessKind(r: EngineResource): RuntimeResourceKind {
  if (r.type !== 'container') return r.type === 'network' ? 'network' : r.type === 'volume' ? 'volume' : 'image';
  if (r.name === 'aura-shell') return 'shell';
  if (r.name === 'aura-session-broker' || r.labels['aura.helper'] !== undefined) return 'session-broker';
  if (r.labels['aura.port'] === '1') return 'forwarder';
  if (r.labels['aura.mount'] === '1') return 'helper';
  if (r.labels['aura.role'] === 'check' || /^aura-(release-builder|check|build)/.test(r.name)) return 'builder';
  if (/^aura-(updater|release-ctl)/.test(r.name)) return 'updater';
  if (r.labels['aura.managed'] === 'os' || r.name.includes('--')) return 'sidecar';
  return 'instance';
}

const engineRef = (r: Pick<EngineResource, 'type' | 'id'>): string => `${r.type}:${r.id}`;
const parseRef = (ref: string): { type: EngineType; id: string } | null => {
  const m = /^(container|network|volume|image):(.+)$/.exec(ref);
  return m ? { type: m[1] as EngineType, id: m[2] ?? '' } : null;
};

export interface ContainerResolverDeps {
  systemId: string;
  engine: OwnershipEngine;
  /** This installation's own shell container id; null when unknown (the guard reports it). */
  self?: string | null;
  /** Exact engine refs from the owner-approved claim record (D-4). */
  claims?: ReadonlySet<string>;
  /**
   * What `self` is: `shell` (default; the kernel's own container) or `tool` (a one-off
   * container that mounts this installation's data volume at `/data`, e.g. the new release's
   * ctl container for the D-4 inventory, O11). A tool is never this installation's shell: the
   * own shell is then the container that mounts the same data volume at `/data`.
   */
  selfRole?: 'shell' | 'tool';
  /** This installation's data volume, when `self` cannot tell (a tool without a known container id). */
  dataVolume?: string | null;
  /**
   * R-4 B (I3): the deployment's declarations the guard checks against the derived scope. Absent: no scope
   * witness at all (tests, tools: unchanged behaviour). The kernel's composition always hands them in; see
   * `ScopeWitnessInput`. Only a `shell` resolver evaluates them (a tool is not the deployment's shell).
   */
  witnesses?: ScopeWitnessInput;
}

/**
 * R-4 B (section 3.4): what the deployment declares, as the kernel's environment carries it. `network`:
 * `AURA_DOCKER_NETWORK` (W1); `dataVolume`: `AURA_APP_DATA_VOLUME` (W3 ii). Unset values are no witness.
 * W2 (own shell name and label) and W3 i (own `/data` volume label) come from the engine, when self is known.
 */
export interface ScopeWitnessInput { network?: string | null; dataVolume?: string | null }

/** The witnesses from an environment (the kernel's `process.env`): empty values are no witness. */
export function scopeWitnessesFromEnv(env: Record<string, string | undefined>): ScopeWitnessInput {
  const v = (k: string): string | null => { const x = env[k]?.trim(); return x ? x : null; };
  return { network: v('AURA_DOCKER_NETWORK'), dataVolume: v('AURA_APP_DATA_VOLUME') };
}

export interface ContainerResolver {
  readonly systemId: string;
  readonly scope: string;
  physical(input: Omit<OwnershipInput, 'systemId'>): { name: string; hostname: string; labels: Record<string, string> };
  classify(r: EngineResource): OwnershipResource;
  /** Every Aura-shaped resource on the engine, classified (one engine read per call). */
  discover(): Array<OwnershipResource & { engine: EngineResource }>;
  listOwned(kind?: RuntimeResourceKind): Array<OwnershipResource & { engine: EngineResource }>;
  /** Re-inspects one resource and returns it only when it is (still) owned: the check before any removal (D-5). */
  inspectOwned(ref: string): (OwnershipResource & { engine: EngineResource }) | null;
  collisions(found?: ReadonlyArray<OwnershipResource & { engine: EngineResource }>): OwnershipCollision[];
  /**
   * The name, hostname and labels for a new resource, after the collision check (OQ-3): throws
   * `runtime-ownership-collision` when the name is held by a resource that is not this installation's
   * same logical resource, or when another installation derives the same scope. Every create uses it.
   */
  assertCreatable(input: Omit<OwnershipInput, 'systemId'>, found?: ReadonlyArray<OwnershipResource & { engine: EngineResource }>): { name: string; hostname: string; labels: Record<string, string> };
  guard(found?: ReadonlyArray<OwnershipResource & { engine: EngineResource }>): OwnershipGuard;
  report(): RuntimeOwnershipReport;
  adoptPreview(req: AdoptPreviewRequest, found?: ReadonlyArray<OwnershipResource & { engine: EngineResource }>): AdoptPlan;
  gcPlan(required: GcRequired, found?: ReadonlyArray<OwnershipResource & { engine: EngineResource }>, opts?: GcPlanOptions): GcPlan;
  /** The owned running sidecars whose instance is neither required nor running (orphan candidates; refs). */
  orphanSidecars(required: GcRequired, found?: ReadonlyArray<OwnershipResource & { engine: EngineResource }>): string[];
  /** The D-4 claim inventory: classification, legacy claim, unreferenced ambiguous, GC dry run, from ONE discovery. */
  inventory(req: InventoryRequest): LegacyInventory;
}

/** The volume a container mounts at `/data` (the installation's data volume for a shell or a tool). */
const dataVolumeOf = (e?: EngineResource): string | undefined => e?.mounts?.find((m) => m.destination === '/data')?.name;

/** The runtime-side state of a GC plan: the consecutive reconcile misses per orphan candidate, and the clock. */
export interface GcPlanOptions { misses?: ReadonlyMap<string, number>; now?: number }

const WORKLOADS: ReadonlySet<RuntimeResourceKind> = new Set(['shell', 'instance', 'sidecar', 'forwarder', 'helper', 'session-broker', 'builder', 'updater']);
const strip = <T extends { engine: EngineResource }>(r: T): Omit<T, 'engine'> => { const { engine: _e, ...rest } = r; return rest; };

export function createContainerResolver(deps: ContainerResolverDeps): ContainerResolver {
  const { systemId, engine } = deps;
  if (!SYSTEM_ID_PATTERN.test(systemId)) throw new Error('the container resolver needs this installation\'s canonical systemId');
  const scope = deriveScope(systemId);
  const claims = deps.claims ?? new Set<string>();
  const self = deps.self ?? null;
  const selfRole = deps.selfRole ?? 'shell';
  const isContainer = (r: { engine: EngineResource }) => r.engine.type === 'container';
  const selfOf = (found: ReadonlyArray<OwnershipResource & { engine: EngineResource }>) => (self ? found.find((r) => isContainer(r) && r.engine.id === self) : undefined);
  /** This installation's data volume: the one `self` mounts at /data, or the one handed in. */
  let selfInspected: EngineResource | null | undefined;
  const ownDataVolume = (found: ReadonlyArray<OwnershipResource & { engine: EngineResource }>): string | undefined => {
    // A tool need not look Aura-shaped (an unnamed `docker run`): then it is inspected by its id.
    if (self && selfInspected === undefined && !selfOf(found)) selfInspected = engine.inspect('container', self);
    return dataVolumeOf(selfOf(found)?.engine ?? selfInspected ?? undefined) ?? deps.dataVolume ?? undefined;
  };
  /**
   * This installation's shell container(s): `self` for a shell; for a tool, every other shell-kind
   * container that mounts the same data volume at /data (one expected; more is a duplicate).
   */
  const ownShells = (found: ReadonlyArray<OwnershipResource & { engine: EngineResource }>) => {
    if (selfRole === 'shell') { const s = selfOf(found); return s ? [s] : []; }
    const vol = ownDataVolume(found);
    return vol ? found.filter((r) => isContainer(r) && r.engine.id !== self && r.kind === 'shell' && dataVolumeOf(r.engine) === vol) : [];
  };

  /**
   * R-4 B (I3, section 3.4): the deployment witnesses against the derived scope. Null: no witness failed (or
   * none applies: no witnesses handed in, a tool). Self unknown (no id, or not inspectable): W1 only (F5).
   */
  const scopeWitnesses = (found: ReadonlyArray<OwnershipResource & { engine: EngineResource }>): ScopeWitnessReport | null => {
    const w = deps.witnesses;
    if (!w || selfRole !== 'shell') return null;
    const failures: ScopeWitnessFailure[] = [];
    const declared: string[] = [];
    const net = sharedNetworkName(scope);
    if (w.network && w.network !== net) {
      failures.push({ witness: 'W1', detail: `AURA_DOCKER_NETWORK is ${w.network}, the derived shared network is ${net}` });
      const d = scopeOfName(w.network); if (d) declared.push(d);
    }
    if (self && selfInspected === undefined && !selfOf(found)) selfInspected = engine.inspect('container', self);
    const me = selfOf(found)?.engine ?? selfInspected ?? undefined;
    if (me) {
      const shell = shellContainerName(scope);
      if (me.name !== shell) {
        failures.push({ witness: 'W2', detail: `this shell container is ${me.name}, the derived name is ${shell}` });
        const d = scopeOfName(me.name); if (d) declared.push(d);
      }
      const label = me.labels[OWNERSHIP_KEYS.systemId];
      if (label !== systemId) {
        failures.push({ witness: 'W2', detail: label === undefined ? `this shell container carries no ${OWNERSHIP_KEYS.systemId} label` : `this shell container is labelled ${OWNERSHIP_KEYS.systemId}=${label}, not this installation's systemId` });
      }
      const vol = dataVolumeOf(me);
      if (vol) {
        const v = found.find((r) => r.engine.type === 'volume' && r.engine.id === vol)?.engine ?? engine.inspect('volume', vol);
        const vl = v?.labels[OWNERSHIP_KEYS.systemId];
        if (vl !== undefined && vl !== systemId) failures.push({ witness: 'W3', detail: `the /data volume ${vol} is labelled ${OWNERSHIP_KEYS.systemId}=${vl}, not this installation's systemId` });
        if (w.dataVolume && w.dataVolume !== vol) failures.push({ witness: 'W3', detail: `AURA_APP_DATA_VOLUME is ${w.dataVolume}, but this shell mounts ${vol} at /data` });
      }
    }
    if (!failures.length) return null;
    return { expected: scope, declared: declared.find((d) => d !== scope) ?? null, failures };
  };

  const classify = (r: EngineResource): OwnershipResource => {
    const ref = engineRef(r);
    const v = classifyOwnership(r.labels, systemId, { claimed: claims.has(ref) });
    const labelledKind = r.labels[OWNERSHIP_KEYS.kind];
    const known = v.class !== 'ambiguous' && (RUNTIME_RESOURCE_KINDS as readonly string[]).includes(labelledKind ?? '');
    const kind = (known ? labelledKind : guessKind(r)) as RuntimeResourceKind;
    const logical = r.labels[OWNERSHIP_KEYS.logical];
    const parent = r.labels[ASSOCIATION_KEYS.parent];
    return {
      ref, kind, kindKnown: known, name: r.name, class: v.class, reason: v.reason,
      ...(v.systemId ? { systemId: v.systemId } : {}),
      ...(logical ? { logical } : {}),
      ...(parent ? { parent } : {}),
      ...(r.state ? { state: r.state } : {}),
    };
  };

  const discover = () => {
    const out: Array<OwnershipResource & { engine: EngineResource }> = [];
    for (const type of ['container', 'network', 'volume', 'image'] as const) {
      for (const r of engine.list(type)) if (isAuraShaped(r) || claims.has(engineRef(r))) out.push({ ...classify(r), engine: r });
    }
    return out.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.ref.localeCompare(b.ref));
  };

  const ownPrefix = `aura-${scope}-`;
  const collisions = (found = discover()): OwnershipCollision[] => {
    const out: OwnershipCollision[] = [];
    for (const r of found) {
      if (r.class === 'owned') continue;
      if (r.name.startsWith(ownPrefix) || r.name === composeProject(scope)) {
        out.push({ resource: strip(r), detail: `${r.name} uses this installation's physical scope ${scope} but is ${r.class} (${r.reason})` });
      } else if (r.class === 'foreign' && r.systemId && deriveScope(r.systemId) === scope) {
        out.push({ resource: strip(r), detail: `installation ${r.systemId} derives the same physical scope ${scope}` });
      }
    }
    return out;
  };

  const assertCreatable = (input: Omit<OwnershipInput, 'systemId'>, found = discover()) => {
    const p = physical({ ...input, systemId } as OwnershipInput, scope);
    const engineType: EngineType = input.kind === 'network' ? 'network' : input.kind === 'volume' ? 'volume' : input.kind === 'image' ? 'image' : 'container';
    const holder = found.find((r) => r.engine.type === engineType && (r.name === p.name || (engineType === 'image' && (r.engine.tags ?? []).some((t) => t.split(':')[0] === p.name))));
    const scopeTwin = found.find((r) => r.class === 'foreign' && r.systemId && deriveScope(r.systemId) === scope);
    const blocker = holder && !(holder.class === 'owned' && holder.logical === input.logical && holder.kind === input.kind) ? holder : scopeTwin;
    if (blocker) {
      throw new RuntimeOwnershipError('runtime-ownership-collision', 'container',
        blocker === scopeTwin
          ? `installation ${blocker.systemId} derives the same physical scope ${scope}: nothing is created under it`
          : `the name ${p.name} is held by ${blocker.class} ${blocker.kind} ${blocker.name} (${blocker.reason})`,
        'aura runtime ownership names it; remove or adopt the holder, or reidentify one of the installations',
        { ref: blocker.ref, name: blocker.name, kind: blocker.kind, class: blocker.class, reason: blocker.reason, ...(blocker.systemId ? { systemId: blocker.systemId } : {}) });
    }
    return p;
  };

  // R-4 B: the daemon-level verdict first (unchanged); the scope witnesses decide only when it is ok, and are
  // reported with any verdict. Precedence: duplicate-identity, conflicting-installation, then scope-mismatch.
  const guard = (found = discover()): OwnershipGuard => {
    const g = daemonGuard(found);
    const sc = scopeWitnesses(found);
    if (!sc) return g;
    return g.state === 'ok' ? { ...g, state: 'scope-mismatch', scope: sc } : { ...g, scope: sc };
  };

  const daemonGuard = (found: ReadonlyArray<OwnershipResource & { engine: EngineResource }>): OwnershipGuard => {
    const running = (r: OwnershipResource) => r.state === 'running';
    if (selfRole === 'tool' && ownDataVolume(found)) {
      // A tool on this installation's data volume: every running shell of this systemId, and every
      // running unlabelled shell on the same data volume, is this installation's; more than one is a
      // duplicate. A running unlabelled shell on another volume is another Aura (conflicting).
      const vol = ownDataVolume(found);
      const shells = found.filter((r) => isContainer(r) && r.engine.id !== self && r.kind === 'shell' && running(r));
      const ours = shells.filter((r) => r.class === 'owned' || (r.class === 'ambiguous' && dataVolumeOf(r.engine) === vol));
      if (ours.length > 1) return { state: 'duplicate-identity', conflicts: ours.map(strip) };
      const conflicting = shells.filter((r) => r.class === 'ambiguous' && dataVolumeOf(r.engine) !== vol);
      if (conflicting.length) return { state: 'conflicting-installation', conflicts: conflicting.map(strip) };
      return { state: 'ok', conflicts: [] };
    }
    const ownShells = found.filter((r) => r.engine.type === 'container' && r.class === 'owned' && r.kind === 'shell' && running(r));
    const others = self ? ownShells.filter((r) => r.engine.id !== self) : ownShells.slice(1);
    if (others.length) return { state: 'duplicate-identity', conflicts: others.map(strip), ...(self ? {} : { selfUnknown: true }) };
    const legacyShells = found.filter((r) => r.engine.type === 'container' && r.class === 'ambiguous' && r.kind === 'shell' && running(r)
      && (!self || r.engine.id !== self));
    // Without a known self, a single unlabelled shell is most likely this one (legacy, pre-D121): reported, not a conflict.
    const conflicting = self ? legacyShells : (ownShells.length ? legacyShells : legacyShells.slice(1));
    if (conflicting.length) return { state: 'conflicting-installation', conflicts: conflicting.map(strip), ...(self ? {} : { selfUnknown: true }) };
    return { state: 'ok', conflicts: [], ...(self ? {} : { selfUnknown: true }) };
  };

  const report = (): RuntimeOwnershipReport => {
    const found = discover();
    return {
      runtime: 'container', systemId, scope,
      counts: countByClass(found), resources: found.map(strip),
      collisions: collisions(found), guard: guard(found), basis: 'labels',
    };
  };

  const adoptPreview = (req: AdoptPreviewRequest, found = discover()): AdoptPlan => {
    const g = guard(found);
    const byRef = new Map(found.map((r) => [r.ref, r]));
    const instanceIds = new Set(req.evidence?.instanceIds ?? []);
    const sourcesOf = (id: string): string[] => req.evidence?.instanceSources?.[id] ?? ['instance-record'];
    // C18 P2 (A): the exact name of each declared per-app sidecar volume -> its `<appId>/<volume>` evidence.
    const perAppVolumeOf = new Map<string, string[]>();
    for (const pv of req.evidence?.perAppVolumes ?? []) {
      const i = pv.indexOf('/');
      if (i <= 0) continue;
      const name = `aura-${pv.slice(0, i)}-${pv.slice(i + 1)}`;
      perAppVolumeOf.set(name, [...(perAppVolumeOf.get(name) ?? []), pv]);
    }
    const userIds = new Set(req.evidence?.userIds ?? []);
    const shells = ownShells(found);
    const shellIds = new Set(shells.map((r) => r.engine.id));
    const dataVolume = ownDataVolume(found);
    const selfVolumes = new Set(shells.flatMap((r) => (r.engine.mounts ?? []).map((m) => m.name)));
    const selfNetworks = new Set(shells.flatMap((r) => r.engine.networks ?? []));
    const activeForeignShell = (sid: string) => found.some((r) => r.engine.type === 'container' && r.class === 'foreign' && r.systemId === sid
      && r.kind === 'shell' && r.state === 'running');

    const evidenceOf = (r: OwnershipResource & { engine: EngineResource }): string[] => {
      const ev: string[] = [];
      const e = r.engine;
      if (e.type === 'container') {
        if (shellIds.has(e.id)) ev.push('own-shell');
        else if (dataVolume && (e.mounts ?? []).some((m) => m.name === dataVolume)) ev.push(`mounts-own-data-volume:${dataVolume}`);
        for (const id of instanceIds) {
          if (e.name === containerName(id)) for (const s of sourcesOf(id)) ev.push(`${s}:${id}`);
          if (e.name.startsWith(`${containerName(id)}--`) || e.name.startsWith(`aura-${id}--`)) ev.push(`sidecar-of-instance:${id}`);
        }
        const parent = e.labels[ASSOCIATION_KEYS.parent];
        if (parent && instanceIds.has(parent)) ev.push(`parent-instance:${parent}`);
      }
      if (e.type === 'network') {
        for (const u of userIds) if (e.name === `aura-term-${u}`) ev.push(`terminal-network:${u}`);
        if (selfNetworks.has(e.name)) ev.push('joined-by-own-shell');
      }
      if (e.type === 'volume' && selfVolumes.has(e.name)) ev.push('mounted-by-own-shell');
      // An SDK-era per-app sidecar volume an installed app declares (C18 P2 option A): the D121 migration then claims
      // it and copies it, labelled, to `aura-<scope>-aura-<appId>-<vol>`. Never for another installation's volume.
      if (e.type === 'volume' && r.class !== 'foreign') for (const pv of perAppVolumeOf.get(e.name) ?? []) ev.push(`per-app-volume-of:${pv}`);
      return [...new Set(ev)];
    };
    const dependenciesOf = (r: OwnershipResource & { engine: EngineResource }): string[] => {
      const deps: string[] = [];
      const parent = r.engine.labels[ASSOCIATION_KEYS.parent];
      if (parent) {
        // The parent under its legacy name (pre-O6 evidence) or its scoped physical name (O6).
        let scoped: string | null = null;
        try { scoped = physicalName('instance', parent, scope); } catch { /* a label value that names no instance */ }
        const p = found.find((x) => x.engine.type === 'container' && (x.engine.name === containerName(parent) || x.engine.name === scoped));
        if (p) deps.push(p.ref);
      }
      for (const m of r.engine.mounts ?? []) { const v = found.find((x) => x.engine.type === 'volume' && x.engine.id === m.name); if (v) deps.push(v.ref); }
      return deps;
    };

    const scopeCollisions = collisions(found);
    // A tool (the ctl container that runs the inventory) is never a claim target: it is gone after the run.
    const isSelfTool = (r: { engine: EngineResource }) => selfRole === 'tool' && self !== null && isContainer(r) && r.engine.id === self;
    const targets = req.legacy
      ? found.filter((r) => r.class === 'ambiguous' && !isSelfTool(r))
      : (req.refs ?? []).map((ref) => byRef.get(ref)).filter((r): r is NonNullable<typeof r> => Boolean(r));
    const notFound = req.legacy ? [] : (req.refs ?? []).filter((ref) => !byRef.has(ref));

    const items: AdoptPlanItem[] = targets.map((r) => {
      const evidence = evidenceOf(r);
      const change = r.class === 'owned' ? 'none' : r.engine.type === 'volume' ? 'record' : r.engine.type === 'image' ? 'relabel' : 'recreate';
      let refusal: AdoptPlanItem['refusal'];
      if (g.state !== 'ok') {
        refusal = { code: g.state === 'duplicate-identity' ? 'runtime-duplicate-identity' : g.state === 'scope-mismatch' ? 'runtime-scope-mismatch' : 'runtime-ownership-ambiguous',
          message: `the runtime is in ${g.state}: no ownership changes until it is resolved` };
      } else if (scopeCollisions.length && r.class !== 'owned') {
        refusal = { code: 'runtime-ownership-collision', message: `the physical scope ${scope} collides (${scopeCollisions.map((c) => c.resource.name).join(', ')}): no adoption until it is resolved` };
      } else if (r.class === 'owned') {
        refusal = { code: 'already-owned', message: 'already owned by this installation' };
      } else if (r.class === 'foreign') {
        refusal = r.systemId && activeForeignShell(r.systemId)
          ? { code: 'runtime-adopt-active-owner', message: `installation ${r.systemId} is active on this runtime` }
          : { code: 'needs-release', message: `owned by installation ${r.systemId}: release or verified decommissioning comes first` };
      } else if (!evidence.length) {
        refusal = { code: 'no-evidence', message: 'no persisted state of this installation references it' };
      }
      return {
        ref: r.ref, name: r.name, kind: r.kind,
        current: { class: r.class, reason: r.reason, ...(r.systemId ? { systemId: r.systemId } : {}) },
        evidence, dependencies: dependenciesOf(r), change, ...(refusal ? { refusal } : {}),
      };
    });
    const identity = items.map((i) => ({ ref: i.ref, change: i.change, refusal: i.refusal?.code ?? null, current: i.current, evidence: i.evidence,
      state: byRef.get(i.ref)?.state ?? null, labels: runtimeOwnershipDigest(byRef.get(i.ref)?.engine.labels ?? {}) }));
    return {
      planId: runtimeOwnershipDigest({ runtime: 'container', systemId, guard: g.state, identity, notFound }),
      runtime: 'container', systemId, guard: g.state, items, notFound,
      adoptable: items.filter((i) => !i.refusal).length,
    };
  };

  const orphanSidecars = (required: GcRequired, found = discover()): string[] => {
    const reqInstances = new Set(required.instanceIds ?? []);
    const runningInstances = new Set(found.filter((r) => isContainer(r) && r.class === 'owned' && r.kind === 'instance' && r.state === 'running' && r.logical)
      .map((r) => r.logical as string));
    return found.filter((r) => isContainer(r) && r.class === 'owned' && r.kind === 'sidecar' && r.state === 'running'
      && r.parent && !reqInstances.has(r.parent) && !runningInstances.has(r.parent)).map((r) => r.ref);
  };

  const gcPlan = (required: GcRequired, found = discover(), opts: GcPlanOptions = {}): GcPlan => {
    const g = guard(found);
    const retention = required.retention ?? GC_RETENTION_DEFAULTS;
    const now = opts.now ?? Date.now();
    const reqInstances = new Set(required.instanceIds ?? []);
    const reqRefs = new Set(required.refs ?? []);
    const orphans = new Set(orphanSidecars(required, found));
    const items: GcPlanItem[] = [];
    const kept: GcPlanItem[] = [];
    const entry = (r: OwnershipResource, reason: string): GcPlanItem => ({ ref: r.ref, name: r.name, kind: r.kind, ...(r.logical ? { logical: r.logical } : {}), reason });
    const runningMembers = new Set(found.filter((r) => r.engine.type === 'container' && r.state === 'running').map((r) => r.engine.id));
    /** Old enough (retention); an unknown exit time is old enough only when the retention is 0 (fail safe). */
    const aged = (e: EngineResource, ms: number) => (ms <= 0 ? true : e.finishedAt !== undefined && now - e.finishedAt >= ms);
    for (const r of found) {
      if (r.class !== 'owned') continue;
      if (reqRefs.has(r.ref)) { kept.push(entry(r, 'required')); continue; }
      if (r.kind === 'volume') { kept.push(entry(r, 'persistent-data')); continue; }
      if (r.kind === 'image') { kept.push(entry(r, 'release-records')); continue; }
      if (r.kind === 'shell' || r.kind === 'session-broker' || r.kind === 'updater') { kept.push(entry(r, 'infrastructure')); continue; }
      if (WORKLOADS.has(r.kind)) {
        const instance = r.kind === 'instance' ? r.logical : r.parent;
        if (r.state === 'running' || r.state === 'restarting' || r.state === 'paused') {
          if (!orphans.has(r.ref)) kept.push(entry(r, 'active'));
          else if ((opts.misses?.get(r.ref) ?? 0) >= retention.orphanSidecarMisses) items.push(entry(r, 'orphan-sidecar'));
          else kept.push(entry(r, 'orphan-grace'));
        } else if (instance && reqInstances.has(instance)) kept.push(entry(r, 'required-instance'));
        else if (r.kind === 'builder') {
          if (aged(r.engine, retention.failedBuildTempHours * 3_600_000)) items.push(entry(r, 'failed-build-temp'));
          else kept.push(entry(r, 'retention'));
        } else if (aged(r.engine, retention.exitedWorkloadMinutes * 60_000)) items.push(entry(r, 'exited-unreferenced'));
        else kept.push(entry(r, 'retention'));
        continue;
      }
      if (r.kind === 'network') {
        const [k, id] = (r.logical ?? '').split('/', 2);
        if (k !== 'inst' || !id) kept.push(entry(r, k === 'term' ? 'user-network' : 'infrastructure'));
        else if (reqInstances.has(id)) kept.push(entry(r, 'required-instance'));
        else if ((r.engine.members ?? []).some((m) => runningMembers.has(m))) kept.push(entry(r, 'active'));
        else if (!retention.unusedNetworks) kept.push(entry(r, 'retention'));
        else items.push(entry(r, 'unused-network'));
      }
    }
    const skipped = { foreign: found.filter((r) => r.class === 'foreign').length, ambiguous: found.filter((r) => r.class === 'ambiguous').length };
    // A non-ok guard collects nothing (D-7); the plan still shows what would be.
    const apply = g.state === 'ok' ? items : [];
    return {
      planId: runtimeOwnershipDigest({ runtime: 'container', systemId, guard: g.state, items: apply.map((i) => [i.ref, i.reason]), kept: kept.map((i) => [i.ref, i.reason]) }),
      runtime: 'container', systemId, guard: g.state, items: apply, protected: kept, skipped,
    };
  };

  const inventory = (req: InventoryRequest): LegacyInventory => {
    const found = discover();
    const claim = adoptPreview({ legacy: true, evidence: req.evidence }, found);
    const gc = gcPlan(req.required, found);
    const g = guard(found);
    const byRef = new Map(found.map((r) => [r.ref, r]));
    const unreferenced = claim.items.filter((i) => i.refusal?.code === 'no-evidence').map((i) => {
      const r = byRef.get(i.ref);
      return { ref: i.ref, name: i.name, kind: i.kind, reason: i.current.reason, ...(r?.state ? { state: r.state } : {}),
        why: 'no persisted state of this installation references it: never touched; the owner decides (adopt or manual removal)' };
    });
    const foreign = found.filter((r) => r.class === 'foreign')
      .map((r) => ({ ref: r.ref, name: r.name, kind: r.kind, ...(r.systemId ? { systemId: r.systemId } : {}), ...(r.state ? { state: r.state } : {}) }));
    const sources: Record<string, number> = {};
    for (const id of req.evidence.instanceIds ?? []) for (const s of req.evidence.instanceSources?.[id] ?? ['instance-record']) sources[s] = (sources[s] ?? 0) + 1;
    const owned = found.filter((r) => r.class === 'owned')
      .map((r) => ({ ref: r.ref, name: r.name, kind: r.kind, ...(r.logical ? { logical: r.logical } : {}), ...(r.state ? { state: r.state } : {}) }));
    const counts = countByClass(found);
    return {
      v: 1, inventoryId: runtimeOwnershipDigest({ runtime: 'container', systemId, claim: claim.planId, gc: gc.planId, guard: g.state, counts }),
      runtime: 'container', systemId, scope, basis: req.basis, guard: g, counts, claim, unreferenced, owned, collisions: collisions(found), foreign, gc,
      evidence: { instances: (req.evidence.instanceIds ?? []).length, users: (req.evidence.userIds ?? []).length, sources },
    };
  };

  const inspectOwned = (ref: string) => {
    const p = parseRef(ref);
    if (!p) return null;
    const r = engine.inspect(p.type, p.id);
    if (!r) return null;
    const c = classify(r);
    return c.class === 'owned' ? { ...c, engine: r } : null;
  };

  return {
    systemId, scope,
    physical: (input) => physical({ ...input, systemId } as OwnershipInput, scope),
    classify, discover,
    listOwned: (kind) => discover().filter((r) => r.class === 'owned' && (!kind || r.kind === kind)),
    inspectOwned, collisions, assertCreatable, guard, report, adoptPreview, gcPlan, orphanSidecars, inventory,
  };
}

// ─── The ARI group ───────────────────────────────────────────────────────────

export interface ContainerOwnershipDeps {
  /** This installation's systemId, read lazily (D47 `localSystemId`). */
  systemId: () => string;
  engine?: OwnershipEngine;
  self?: () => string | null;
  claims?: () => ReadonlySet<string>;
  /** `tool`: the caller is a one-off container on this installation's data volume (the D-4 inventory from the ctl container). */
  selfRole?: 'shell' | 'tool';
  /** R-4 B: the deployment's scope witnesses (absent: none; see `ContainerResolverDeps.witnesses`). */
  witnesses?: () => ScopeWitnessInput;
  /** The data dir whose persisted state is D-4 evidence (default `$AURA_DATA_DIR`, else `/data`). */
  dataDir?: () => string;
  /** GC's mutating docker (default: the docker CLI; `rm`, `network rm` only). */
  gcDocker?: GcDockerCli;
  now?: () => number;
}

/** The container module's `ownership` group: every call resolves afresh (no cached ownership). */
export function containerOwnership(deps: ContainerOwnershipDeps): RuntimeOwnership {
  const engine = () => deps.engine ?? dockerOwnershipEngine();
  const resolver = () => createContainerResolver({
    systemId: deps.systemId(), engine: engine(),
    self: deps.self ? deps.self() : selfContainerId(), claims: deps.claims?.() ?? new Set(),
    ...(deps.selfRole ? { selfRole: deps.selfRole } : {}),
    ...(deps.witnesses ? { witnesses: deps.witnesses() } : {}),
  });
  // D-10: GC is this runtime's own member of the group (one instance per module: the orphan miss counts).
  const dataDir = () => deps.dataDir?.() ?? process.env['AURA_DATA_DIR'] ?? '/data';
  const collector = containerGc({ resolver, engine, ...(deps.gcDocker ? { docker: deps.gcDocker } : {}), ...(deps.now ? { now: deps.now } : {}) });
  return {
    gc: collector.gc,
    report: async () => resolver().report(),
    adoptPreview: async (req) => resolver().adoptPreview(req),
    // The dry run sees the same miss counts and clock as a run: its plan id is the one a run applies.
    gcPlan: async (required) => resolver().gcPlan(required, undefined, { misses: collector.misses(), now: deps.now ? deps.now() : Date.now() }),
    // The kernel's live records plus the persisted ones: legacy survivors are not adopted (F1), so the
    // kernel's instance list alone never names them.
    inventory: async (req) => {
      const persisted = persistedEvidence(dataDir());
      return resolver().inventory({ ...req, evidence: mergeEvidence(req.evidence, persisted) });
    },
    // O11: the switch job's journal mirror + acceptance report on this data volume; the owner's acceptance.
    migrations: async () => migrationStatus(dataDir()),
    acceptMigration: async (req) => acceptMigration(dataDir(), req, { guard: resolver().guard().state, ...(deps.now ? { now: deps.now } : {}) }),
  };
}

// ─── Reidentify preview and refusal (D-8, PLAN O8) ───────────────────────────

/**
 * The record next to `system.json` that binds a `/data` to the shell
 * container that owns its runtime resources (written at install and first
 * boot; O3/O8). It tells an original from a copy on the same daemon.
 */
export interface RuntimeOwnerRecord { v: 1; systemId: string; shellContainerId: string; dataVolume?: string }

export const runtimeOwnerRecordPath = (dataDir: string): string => `${dataDir.replace(/\/+$/, '')}/aura/runtime/owner.json`;

export function readRuntimeOwnerRecord(dataDir: string, read: (f: string) => string = (f) => readFileSync(f, 'utf-8')): RuntimeOwnerRecord | null {
  try {
    const o = JSON.parse(read(runtimeOwnerRecordPath(dataDir))) as Partial<RuntimeOwnerRecord>;
    if (o.v !== 1 || typeof o.systemId !== 'string' || !SYSTEM_ID_PATTERN.test(o.systemId) || typeof o.shellContainerId !== 'string'
      || !/^[0-9a-f]{12,64}$/.test(o.shellContainerId)) return null;
    return { v: 1, systemId: o.systemId, shellContainerId: o.shellContainerId, ...(typeof o.dataVolume === 'string' ? { dataVolume: o.dataVolume } : {}) };
  } catch { return null; }
}

/**
 * `no-resources`: nothing of this systemId on the daemon. `copy`: they belong to
 * the original (its recorded shell exists and is not this one, or mounts another
 * data volume). `original`: they are this installation's. `indistinguishable`:
 * no usable record (fail closed). `runtime-unreachable`: no runtime can be read
 * from here; an unreachable daemon is no evidence that nothing is owned, so it
 * fails closed like `indistinguishable` (owner decision 2026-11-30). The
 * authorized offline reidentify of an isolated copy before its first start is
 * a separate, explicit mechanism (proposal OFFLINE-REIDENTIFY.md, not built).
 */
export type ReidentifyVerdict = 'no-resources' | 'copy' | 'original' | 'indistinguishable' | 'runtime-unreachable';

export interface ReidentifyPreview {
  systemId: string;
  verdict: ReidentifyVerdict;
  /** Every resource labelled with the current systemId on this daemon (running and stopped workloads, networks, volumes). */
  resources: OwnershipResource[];
  /** Aura-shaped resources without ownership metadata (legacy): listed, never counted as this installation's. */
  unlabelled: number;
  planId: string;
  detail: string;
}

export function reidentifyPreview(deps: { systemId: string; engine: OwnershipEngine; self: string | null; record: RuntimeOwnerRecord | null }): ReidentifyPreview {
  const resolver = createContainerResolver({ systemId: deps.systemId, engine: deps.engine, self: deps.self });
  const found = resolver.discover();
  const owned = found.filter((r) => r.class === 'owned');
  const unlabelled = found.filter((r) => r.class === 'ambiguous' && r.reason === 'unlabelled').length;
  let verdict: ReidentifyVerdict;
  let detail: string;
  const rec = deps.record && deps.record.systemId === deps.systemId ? deps.record : null;
  if (!owned.length) {
    verdict = 'no-resources'; detail = 'no runtime resource carries the current systemId on this daemon';
  } else if (!rec) {
    verdict = 'indistinguishable'; detail = 'no runtime owner record for this systemId: original and copy cannot be told apart';
  } else {
    const recorded = found.find((r) => r.engine.type === 'container' && (r.engine.id === rec.shellContainerId || r.engine.id.startsWith(rec.shellContainerId)));
    const selfRes = deps.self ? found.find((r) => r.engine.type === 'container' && r.engine.id === deps.self) : undefined;
    const dataOf = (e?: EngineResource) => e?.mounts?.find((m) => m.destination === '/data')?.name;
    if (!recorded) {
      verdict = 'indistinguishable'; detail = 'the recorded shell container is not on this daemon';
    } else if (deps.self && recorded.engine.id === deps.self) {
      verdict = 'original'; detail = 'this is the recorded shell: the resources are this installation\'s';
    } else if (!deps.self || !selfRes) {
      verdict = 'indistinguishable'; detail = 'this process is not in a container it can identify';
    } else if (dataOf(selfRes.engine) && dataOf(selfRes.engine) === dataOf(recorded.engine)) {
      verdict = 'original'; detail = `this /data is the volume the recorded shell ${recorded.name} mounts: the resources are this installation's`;
    } else {
      verdict = 'copy'; detail = `the resources belong to the original (shell ${recorded.name}); this /data is a copy`;
    }
  }
  const resources = owned.map(strip);
  return {
    systemId: deps.systemId, verdict, resources, unlabelled, detail,
    planId: runtimeOwnershipDigest({ systemId: deps.systemId, verdict, resources: resources.map((r) => [r.ref, r.state ?? null]) }),
  };
}

export interface ReidentifyDecision { allowed: boolean; code?: 'runtime-reidentify-would-orphan'; message: string; hint?: string }

/**
 * D-8: refuse when reidentify would orphan this installation's resources,
 * unless `--orphan-runtime` names this exact plan and the owner authenticated
 * freshly. A copy is never blocked by the original's resources.
 */
export function reidentifyDecision(p: ReidentifyPreview, opts: { orphanRuntime?: boolean; approvedPlanId?: string; freshAuth?: boolean } = {}): ReidentifyDecision {
  if (p.verdict === 'no-resources' || p.verdict === 'copy') return { allowed: true, message: p.detail };
  const n = p.resources.length;
  if (opts.orphanRuntime && opts.freshAuth && opts.approvedPlanId === p.planId) {
    return { allowed: true, message: `${n} runtime resource(s) of ${p.systemId} are orphaned on purpose (plan ${p.planId}); they keep their metadata and are never relabelled` };
  }
  return {
    allowed: false, code: 'runtime-reidentify-would-orphan',
    message: p.verdict === 'runtime-unreachable'
      ? `reidentify of systemId ${p.systemId} refused: ${p.detail} (fail closed)`
      : `reidentify would orphan ${n} runtime resource(s) of systemId ${p.systemId} on this daemon (${p.detail})`,
    hint: opts.orphanRuntime
      ? `--orphan-runtime needs fresh owner authentication bound to plan ${p.planId}`
      : `aura system reidentify --preview lists them; reidentify the copy instead, or pass --orphan-runtime --plan ${p.planId} with owner authentication`,
  };
}

/**
 * The host-side check `aura system reidentify` runs before it touches `/data`
 * (D-8): the current systemId from `system.json`, the owner record, and the
 * daemon as this process sees it. A daemon that cannot be read is
 * `runtime-unreachable`: refused (fail closed), never taken as "nothing owned".
 */
export function reidentifyRuntimeCheck(dataDir: string, deps: { engine?: OwnershipEngine; self?: string | null; read?: (f: string) => string } = {}): ReidentifyPreview | null {
  const read = deps.read ?? ((f: string) => readFileSync(f, 'utf-8'));
  let systemId: string | null = null;
  try {
    const o = JSON.parse(read(`${dataDir.replace(/\/+$/, '')}/aura/system.json`)) as { systemId?: unknown };
    if (typeof o.systemId === 'string' && SYSTEM_ID_PATTERN.test(o.systemId)) systemId = o.systemId;
  } catch { /* no identity yet */ }
  if (!systemId) return null;
  const record = readRuntimeOwnerRecord(dataDir, read);
  try {
    return reidentifyPreview({ systemId, engine: deps.engine ?? dockerOwnershipEngine(), self: deps.self === undefined ? selfContainerId() : deps.self, record });
  } catch {
    return {
      systemId, verdict: 'runtime-unreachable', resources: [], unlabelled: 0,
      detail: record && record.systemId === systemId
        ? 'this /data names an owning shell, but no container runtime is reachable from here to tell the original from a copy'
        : 'no container runtime is reachable from here, so the resources of this systemId cannot be checked; an unreachable runtime is no evidence that none exist',
      planId: runtimeOwnershipDigest({ systemId, verdict: 'runtime-unreachable' }),
    };
  }
}

// ─── The D-4 claim inventory, offline (O9/O11 stage 1) ───────────────────────

/** Instance-shaped ids (as `containerName` takes them); anything else under aura/runtime is not an instance dir. */
const PERSISTED_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
/** App ids and volume names as the manifest allows them (directory names; checked again against the manifest's id). */
const PERSISTED_APP = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
// The app id form of app-manager/AppIdentity.ts APP_ID_PATTERN (no '-'), kept local so the runtime layer does not
// import the manifest layer: `aura-<appId>-<vol>` then parses one way only.
const APP_ID = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
/** Directories under aura/runtime that belong to the system, not to an instance. */
const SYSTEM_RUNTIME_DIRS = new Set(['session-broker', 'migration-d121']);

export interface PersistedEvidenceFs {
  readdir(dir: string): string[];
  read(file: string): string;
}

const nodeFs = (): PersistedEvidenceFs => ({
  readdir: (d) => { try { return readdirSync(d); } catch { return []; } },
  read: (f) => readFileSync(f, 'utf-8'),
});

/**
 * The D-4 evidence from this installation's persisted state under `/data`, read-only (no kernel,
 * no Valkey): per-instance runtime dirs (`aura/runtime/<instanceId>/`, the tool allowlist and session
 * secret every container instance and sidecar gets), the warm-pool records (`aura/warm-pool.json`,
 * `aura/warm-pool-homes.json`), the respawn record (`aura/runtime-respawn.json`), the users with a
 * home (`aura/home/<userId>`; their Terminal networks) and the per-app sidecar volumes the installed
 * apps' manifests declare (`scopes/global/apps/<id>/app.manifest.json`,
 * `scopes/users/<u>/apps/<id>/app.manifest.json`: `services[].volumes[].name`; system apps ship in the
 * image, not on the data volume, so theirs are not evidenced). Never names on the daemon: these are the
 * records the claim is matched against.
 */
export function persistedEvidence(dataDir: string, fs: PersistedEvidenceFs = nodeFs()): AdoptEvidence & { instanceIds: string[]; userIds: string[]; instanceSources: Record<string, string[]>; perAppVolumes: string[] } {
  const root = dataDir.replace(/\/+$/, '');
  const sources = new Map<string, Set<string>>();
  const add = (id: unknown, source: string) => {
    if (typeof id !== 'string' || !PERSISTED_ID.test(id) || SYSTEM_RUNTIME_DIRS.has(id)) return;
    let s = sources.get(id);
    if (!s) sources.set(id, s = new Set());
    s.add(source);
  };
  const json = (f: string): unknown => { try { return JSON.parse(fs.read(`${root}/${f}`)); } catch { return null; } };
  for (const d of fs.readdir(`${root}/aura/runtime`)) add(d, 'runtime-dir');
  const pool = json('aura/warm-pool.json');
  if (Array.isArray(pool)) for (const id of pool) add(id, 'warm-pool');
  const poolHomes = json('aura/warm-pool-homes.json');
  if (poolHomes && typeof poolHomes === 'object' && !Array.isArray(poolHomes)) for (const id of Object.keys(poolHomes)) add(id, 'warm-pool');
  // The kernel's restart record (runtimes/respawn.ts RespawnEntry) names the instance `formerInstanceId`.
  const respawn = json('aura/runtime-respawn.json') as { entries?: Array<Partial<Record<keyof RespawnEntry, unknown>>> } | null;
  for (const e of Array.isArray(respawn?.entries) ? respawn.entries : []) add(e?.formerInstanceId, 'respawn-record');
  const userIds = fs.readdir(`${root}/aura/home`).filter((u) => PERSISTED_ID.test(u)).sort();
  const instanceIds = [...sources.keys()].sort();
  // C18 P2 (A): the installed apps' declared per-app sidecar volumes (a template volume with `volume`/`subpath`
  // is not one: the OS path refuses those).
  const perApp = new Set<string>();
  const appsDirs = ['scopes/global/apps', ...fs.readdir(`${root}/scopes/users`).filter((u) => PERSISTED_ID.test(u)).map((u) => `scopes/users/${u}/apps`)];
  for (const dir of appsDirs) for (const appId of fs.readdir(`${root}/${dir}`)) {
    if (!APP_ID.test(appId)) continue;
    const m = json(`${dir}/${appId}/app.manifest.json`) as { id?: unknown; services?: unknown } | null;
    if (!m || m.id !== appId || !Array.isArray(m.services)) continue;
    for (const s of m.services as Array<{ volumes?: unknown } | null>) {
      for (const v of Array.isArray(s?.volumes) ? s.volumes as Array<Record<string, unknown> | null> : []) {
        if (typeof v?.name === 'string' && PERSISTED_APP.test(v.name) && v.volume === undefined && v.subpath === undefined) perApp.add(`${appId}/${v.name}`);
      }
    }
  }
  return { instanceIds, userIds, instanceSources: Object.fromEntries(instanceIds.map((id) => [id, [...sources.get(id)!].sort()])), perAppVolumes: [...perApp].sort() };
}

/** Two evidence sets as one (ids and users unioned, sources per id unioned). */
export function mergeEvidence(a: AdoptEvidence, b: AdoptEvidence): AdoptEvidence {
  const src = new Map<string, Set<string>>();
  for (const e of [a, b]) for (const id of e.instanceIds ?? []) {
    let s = src.get(id);
    if (!s) src.set(id, s = new Set());
    for (const x of e.instanceSources?.[id] ?? ['instance-record']) s.add(x);
  }
  const instanceIds = [...src.keys()].sort();
  const perAppVolumes = [...new Set([...(a.perAppVolumes ?? []), ...(b.perAppVolumes ?? [])])].sort();
  return {
    instanceIds, userIds: [...new Set([...(a.userIds ?? []), ...(b.userIds ?? [])])].sort(),
    instanceSources: Object.fromEntries(instanceIds.map((id) => [id, [...src.get(id)!].sort()])),
    ...(perAppVolumes.length ? { perAppVolumes } : {}),
  };
}

/**
 * `aura runtime adopt --legacy --preview --offline`: the D-4 inventory from a one-off container on
 * this installation's data volume (the new release's ctl container, `/data` read-only, Docker read):
 * the systemId from `system.json`, the evidence from persisted state, the resolver as a `tool` (the
 * own shell is the container on the same data volume). Read-only: the engine lists and inspects.
 * Throws when there is no identity (nothing to claim for) or the runtime cannot be read.
 */
export function offlineInventory(dataDir: string, deps: { engine?: OwnershipEngine; self?: string | null; dataVolume?: string | null; read?: (f: string) => string; fs?: PersistedEvidenceFs } = {}): LegacyInventory {
  const read = deps.read ?? ((f: string) => readFileSync(f, 'utf-8'));
  let systemId: string | null = null;
  try {
    const o = JSON.parse(read(`${dataDir.replace(/\/+$/, '')}/aura/system.json`)) as { systemId?: unknown };
    if (typeof o.systemId === 'string' && SYSTEM_ID_PATTERN.test(o.systemId)) systemId = o.systemId;
  } catch { /* below */ }
  if (!systemId) throw new RuntimeOwnershipError('runtime-ownership-ambiguous', 'container', `no system identity in ${dataDir}/aura/system.json: nothing can be claimed for it`, 'run the inventory on the installation\'s data volume (mounted at /data)');
  const evidence = persistedEvidence(dataDir, deps.fs ?? { ...nodeFs(), read });
  const resolver = createContainerResolver({
    systemId, engine: deps.engine ?? dockerOwnershipEngine(), self: deps.self === undefined ? selfContainerId() : deps.self, selfRole: 'tool',
    ...(deps.dataVolume ? { dataVolume: deps.dataVolume } : {}),
  });
  // GC protects every instance a record names: offline, nothing tells a stale record from a live one.
  return resolver.inventory({ evidence, required: { instanceIds: evidence.instanceIds }, basis: 'offline' });
}
