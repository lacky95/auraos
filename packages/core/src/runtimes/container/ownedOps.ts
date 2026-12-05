/**
 * The container runtime's ownership-checked Docker list and remove operations (D121 F1-F4, C10; D-5, D-12): the
 * container runner (`app-manager/ContainerRunner.ts`) keeps its policy (what a stop or an uninstall sweeps, when a
 * name must be free, which builder timed out) and asks this module for the Docker side. Every list here is this
 * installation's (server-side owned filter, then each row classified on its own labels); every removal is by the
 * exact container id of a resource that verified as owned (re-inspected right before when the id is not from a
 * list this call made). Foreign and ambiguous containers are reported, never removed.
 *
 * `pnpm arch` rule `runtime-ownership-boundary`: Docker ps/rm outside `runtimes/container/**` fails, so new
 * callers come here.
 */
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import {
  ASSOCIATION_KEYS, OWNERSHIP_KEYS, classifyOwnership, ownershipFromFields, type OwnershipInput, type RuntimeResourceKind,
} from '../ownership.js';
import { RuntimeOwnershipError } from '../types.js';
import { OWNERSHIP_PS_COLUMNS, ownedFilterArgs } from './names.js';

const execFileAsync = promisify(execFile);

// ─── Owned sweeps (F3: a stop by `aura.parent`, an uninstall by `aura.app`) ──────────────────────────────────

/** The sidecar label naming a container's service (`aura.service`): restart parking keeps by it. */
const SERVICE_LABEL = 'aura.service';

/** `docker ps --format` of an owned sweep: id, name, the keep label, the service, then the ownership columns. */
export const sweepPsFormat = (keepLabel: string): string =>
  `{{.ID}}\t{{.Names}}\t{{.Label "${keepLabel}"}}\t{{.Label "${SERVICE_LABEL}"}}\t${OWNERSHIP_PS_COLUMNS}`;

/** Restart parking (a restart stop): `kept(keepLabel, service)` true leaves that container running. */
export type SweepKeep = (keepLabel: string | undefined, service: string | undefined) => boolean;

/**
 * D121 (F3): the rows of an owned sweep (`sweepPsFormat`) that may be removed: classified owned on their own
 * labels, of one of `kinds`, matching the sweep's label (`match`); with `keep`, the opted-in ones are kept. Every
 * other row (foreign, ambiguous, another kind) is reported in `skipped` and never removed.
 */
export function ownedSweepTargets(stdout: string, systemId: string, opts: { kinds: readonly RuntimeResourceKind[]; match: (labels: Record<string, string>) => boolean; keep?: SweepKeep }): {
  remove: Array<{ id: string; name: string }>; kept: string[]; skipped: string[];
} {
  const out = { remove: [] as Array<{ id: string; name: string }>, kept: [] as string[], skipped: [] as string[] };
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const [id, name, keepLabel, service, ...own] = line.trim().split('\t');
    if (!id) continue;
    const labels = ownershipFromFields(own);
    const v = classifyOwnership(labels, systemId);
    const kind = labels[OWNERSHIP_KEYS.kind] as RuntimeResourceKind | undefined;
    if (v.class !== 'owned' || !kind || !opts.kinds.includes(kind) || !opts.match(labels)) {
      out.skipped.push(`${name ?? id} (${v.class === 'owned' ? `kind ${kind}` : `${v.class}, ${v.reason}`})`);
      continue;
    }
    if (opts.keep?.(keepLabel, service)) { out.kept.push(name ?? id); continue; }
    out.remove.push({ id, name: name ?? id });
  }
  return out;
}

export interface OwnedSweepRequest {
  /** The association the sweep selects by: `parent` (a stop: an instance's children) or `app` (an uninstall). */
  by: 'parent' | 'app';
  value: string;
  systemId: string;
  kinds: readonly RuntimeResourceKind[];
  /** Restart parking: the opt-in label read per row; with `kept`, the opted-in rows are left running (a restart stop). */
  keepLabel: string;
  kept?: SweepKeep;
}

/**
 * D121 (F3): list this installation's containers whose association `by` is `value`, classify each row, remove the
 * owned ones of `kinds` (not kept) by their container id. Throws when the list fails (nothing removed); a single
 * removal that fails (already gone) is skipped.
 */
export function ownedSweep(req: OwnedSweepRequest): { kept: string[]; removed: Array<{ id: string; name: string }>; skipped: string[] } {
  const assoc = ASSOCIATION_KEYS[req.by];
  const out = execFileSync('docker', ['ps', '-a', '--filter', `label=${assoc}=${req.value}`,
    '--filter', `label=${OWNERSHIP_KEYS.systemId}=${req.systemId}`, '--format', sweepPsFormat(req.keepLabel)], {
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, encoding: 'utf-8',
  });
  const targets = ownedSweepTargets(out, req.systemId, {
    kinds: req.kinds,
    match: (labels) => labels[assoc] === req.value,
    ...(req.kept ? { keep: req.kept } : {}),
  });
  const removed: Array<{ id: string; name: string }> = [];
  for (const t of targets.remove) {
    try { execFileSync('docker', ['rm', '-f', t.id], { stdio: 'ignore', timeout: 10_000 }); removed.push(t); } catch { /* already gone */ }
  }
  return { kept: targets.kept, removed, skipped: targets.skipped };
}

// ─── Owned lists ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * D121 (F2): this installation's containers of one kind (`docker ps -a`, the owned filter), each row classified on
 * its own labels (`expectKind`); returns the `format` fields (tab-separated, `columns` of them) of the owned rows.
 * Throws when the list fails.
 */
export async function listOwnedRows(systemId: string, kind: RuntimeResourceKind, format: string, columns: number): Promise<string[][]> {
  const { stdout } = await execFileAsync('docker', ['ps', '-a', ...ownedFilterArgs(systemId, kind), '--format', `${format}\t${OWNERSHIP_PS_COLUMNS}`],
    { timeout: 10_000, encoding: 'utf-8' });
  const rows: string[][] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const fields = line.split('\t');
    if (classifyOwnership(ownershipFromFields(fields.slice(columns)), systemId, { expectKind: kind }).class !== 'owned') continue;
    rows.push(fields.slice(0, columns));
  }
  return rows;
}

/**
 * D121 (F1): the names of this installation's running containers labelled with its systemId and `kind` (the
 * adoption scan's candidates). Names only: `{{json .}}` makes the daemon compute every container's size. A
 * candidate, never ownership: the caller classifies what it inspects. Throws when the list fails.
 */
export async function ownedCandidateNames(systemId: string, kind: RuntimeResourceKind): Promise<string[]> {
  const { stdout } = await execFileAsync('docker', ['ps',
    '--filter', `label=${OWNERSHIP_KEYS.systemId}=${systemId}`, '--filter', `label=${OWNERSHIP_KEYS.kind}=${kind}`,
    '--format', '{{.Names}}'], { encoding: 'utf-8', timeout: 15_000 });
  return stdout.split('\n').map((l) => l.trim()).filter(Boolean);
}

// ─── Removal by id, re-verified (D-5) ────────────────────────────────────────────────────────────────────────

/** A container's id and labels (`docker inspect`), or null when there is none of that id or name. */
function inspectLabels(ref: string): { id: string; labels: Record<string, string> } | null {
  let out: string;
  try {
    out = execFileSync('docker', ['inspect', '--type', 'container', '--format', '{{.Id}}\t{{json .Config.Labels}}', ref],
      { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, encoding: 'utf-8' }).trim();
  } catch { return null; }
  const tab = out.indexOf('\t');
  const id = tab < 0 ? out : out.slice(0, tab);
  let labels: Record<string, string> = {};
  try { labels = (JSON.parse(tab < 0 ? 'null' : out.slice(tab + 1)) ?? {}) as Record<string, string>; } catch { /* unreadable: unlabelled */ }
  return id ? { id, labels } : null;
}

/**
 * Remove the container `ref` (an id or a name) only when it verifies, right now, as this installation's `kind`
 * (and, given, that `logical` id); by its exact id. Returns `removed`, `gone` (no such container) or `not-owned`
 * (foreign, ambiguous, another kind or logical: left as it is).
 */
export function removeOwnedContainer(ref: string, owner: { systemId: string; kind: RuntimeResourceKind; logical?: string }): 'removed' | 'gone' | 'not-owned' {
  const c = inspectLabels(ref);
  if (!c) return 'gone';
  if (classifyOwnership(c.labels, owner.systemId, { expectKind: owner.kind }).class !== 'owned'
    || (owner.logical !== undefined && c.labels[OWNERSHIP_KEYS.logical] !== owner.logical)) return 'not-owned';
  try { execFileSync('docker', ['rm', '-f', c.id], { stdio: 'ignore', timeout: 20_000 }); return 'removed'; } catch { return 'gone'; }
}

// ─── A free name before `docker run --name` (F4) ─────────────────────────────────────────────────────────────

/** What `docker inspect` says about a container name; null when no such container. */
export interface ContainerNameState { id: string; status: string; labels?: Record<string, string> }

export interface ClearContainerNameDeps {
  inspect: (name: string) => Promise<ContainerNameState | null>;
  /** Removes the holder by its exact id (default: `docker rm -f <id>`). Only called for an owned holder when `owner` is given. */
  remove?: (id: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  /** True when `id` is the container a live instance is using right now. */
  isLive: (id: string) => boolean;
  /** True while the survivors of a shell restart are unknown (the adoption scan failed): a running container is kept. */
  survivorsUnknown?: () => boolean;
  /**
   * D121 F4: the holder must be this installation's own resource of that logical id (its ownership labels verify
   * for this systemId, kind and logical); a foreign or ambiguous holder is never removed: the spawn fails with the
   * D105 `runtime-ownership-collision` naming it. Absent: unverified callers (tests of the wait loop only).
   */
  owner?: { systemId: string; kind: OwnershipInput['kind']; logical: string };
  timeoutMs?: number;
  pollMs?: number;
}

const removeById = async (id: string): Promise<void> => { await execFileAsync('docker', ['rm', '-f', id], { timeout: 10_000 }); };

/**
 * Make sure no container holds `name` before `docker run --name <name>`.
 *
 * App containers run with `--rm`, so after `docker stop` returns the daemon
 * removes the container asynchronously. A `docker rm -f` in that window fails
 * with "removal … already in progress" and returns at once, and an immediate
 * `docker run` then hits "Conflict. The container name … is already in use".
 * So: wait while the container is `removing`, force-remove any other leftover
 * (exited, created, dead, or an untracked orphan), and re-check until the name
 * is free. A container a live instance is still using is never removed, nor
 * is a running one while the survivors of a shell restart are still unknown
 * (`survivorsUnknown`: the adoption scan failed): it may be a survivor the
 * owner is working in (M6), and the spawn fails instead.
 */
export async function clearContainerName(name: string, deps: ClearContainerNameDeps): Promise<void> {
  const timeoutMs = deps.timeoutMs ?? 20_000;
  const pollMs = deps.pollMs ?? 200;
  const remove = deps.remove ?? removeById;
  const deadline = Date.now() + timeoutMs;
  let last = 'unknown';
  for (;;) {
    const st = await deps.inspect(name);
    if (!st) return;
    last = st.status;
    if (deps.isLive(st.id)) {
      throw new Error(`container name ${name} is in use by live container ${st.id.slice(0, 12)} (${st.status})`);
    }
    if (deps.owner) {
      const v = classifyOwnership(st.labels ?? {}, deps.owner.systemId, { expectKind: deps.owner.kind });
      const sameLogical = (st.labels ?? {})[OWNERSHIP_KEYS.logical] === deps.owner.logical;
      if (v.class !== 'owned' || !sameLogical) {
        throw new RuntimeOwnershipError('runtime-ownership-collision', 'container',
          `container name ${name} is held by ${v.class} container ${st.id.slice(0, 12)} (${v.class === 'owned' ? 'another logical resource' : v.reason}); it is not removed`,
          'aura runtime ownership names it; stop or adopt it (`aura runtime adopt`), or remove it outside Aura if it is not needed',
          { ref: `container:${st.id}`, name, kind: (st.labels ?? {})[OWNERSHIP_KEYS.kind] ?? deps.owner.kind, class: v.class, reason: v.class === 'owned' ? 'kind-mismatch' : v.reason,
            ...(v.systemId ? { systemId: v.systemId } : {}) });
      }
    }
    if (st.status === 'running' && deps.survivorsUnknown?.()) {
      throw new Error(`container name ${name} is held by running container ${st.id.slice(0, 12)}, which may survive from before the shell restart; not removed until adoption succeeds`);
    }
    if (st.status !== 'removing') {
      try { await remove(st.id); } catch { /* removal may already be under way; re-check below */ }
    }
    if (Date.now() >= deadline) break;
    await deps.sleep(pollMs);
  }
  throw new Error(`container name ${name} still taken after ${timeoutMs} ms (state=${last})`);
}
