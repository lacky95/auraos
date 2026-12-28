/**
 * Self-update: rebuild and recreate the master container from inside AuraOS.
 *
 * The awkward part is that the thing being replaced is the thing running the
 * update. `docker compose up -d --build aura-os` recreates aura-shell, so a
 * shell process that ran it would be SIGKILLed somewhere in the middle —
 * usually right after the build, leaving the fleet half-updated with nobody
 * left to health-check or roll back.
 *
 * So the shell doesn't do the update. It launches a DETACHED SIBLING
 * container that does, and then gets out of the way:
 *
 *     shell ──spawns──▶ updater (own container, own lifetime)
 *       │                  │ git fetch + ff-only merge (Developer Mode)
 *       ✝ killed by ◀──────┤ docker compose up -d --build aura-os
 *         the recreate     │ poll the new shell until it answers
 *       ▲ new shell        │ roll back to the previous rev if it never does
 *       └──reads job file──┘ write final status
 *
 * The updater runs from the SAME image as the shell, so there is nothing to
 * pull and it already has git, node and the docker CLI. It writes progress to
 * a job file on the app-data volume, which is exactly how the NEW shell (a
 * different process, minutes later) reports what happened: the UI polls the
 * job, not the process.
 *
 * Everything machine-specific is discovered at runtime from the shell's own
 * container — image, compose project, compose file, app-data volume — so this
 * works on any host without configuration.
 *
 * Safety rules, in order of how much they matter:
 *   • Never discard the user's work. A dirty worktree, local commits or a
 *     non-fast-forward upstream abort the update instead of replaying or
 *     resetting over it (Developer Mode: the owner manages git, D4/5.2).
 *   • Never leave the OS down. If the new revision doesn't answer, the
 *     updater restores the previous one and rebuilds it.
 *   • Never lie about what happened. Every step appends to the job log,
 *     including the failure paths.
 *
 * Normal mode (Phase 6 stream U): the same updater activates a built release
 * (mode `release`) or goes back to the previous one (mode `rollback`). Its
 * file work is os/release/activate.mjs, run from the RUNNING release's own
 * tree (`/data/releases/<current>`, the trusted side), step by step: the
 * activation lock for the whole job, re-verification, kernel stop, the data
 * snapshot, the atomic pointer switch with writes held, start, health, the
 * "accepting writes" point, and the automatic rollback (release AND data)
 * only before writes were accepted (Q35). Building a release is the release
 * builder's (os/release/builder.mjs, `startBuild`) in the same kind of
 * detached container.
 */
import { artifactUrl } from '../infra/index.js';
import { holdInfraRun, InfraPropagationError, loadedOsInfra, loadOsInfra, readInfraManifest, renderDigest, renderedSubpath, resolveInfraNetwork, watchHeldInfraRuns } from '../infra/index.js';
import type { InfraSpawnView } from '../infra/types.js';
import { baseImageDaemonOps, containerBuildShellOps, containerHolderShellOps, containerInfraArgs, holderContainerGone, launchHolderContainer } from '../runtimes/index.js';
import { ownershipMetadata, type OwnershipInput } from '../runtimes/ownership.js';
import { localSystemId } from '../system/systemIdentity.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { layout, LINE_NAME_RE, RELEASE_ID_RE } from '../release/paths.js';
import { masterHomeDir } from '../scopes/index.js';
import { afterWritesRestoreSnapshot, latestSnapshotInto, systemLockHolder } from '../release/index.js';
import { BASE_IMAGE_BUILD_TIMEOUT_MS } from '../builds/index.js';
import { anonymousFetchUrl, checkoutRemote, releaseSourceUrl, unreachable } from './releaseSource.js';
import { buildsWithoutInfra, developerBuildInfra, infraConfigured, type DeveloperBuildInfra } from './developerBuild.js';

/**
 * Docker Compose plugin version the updater installs when running from an
 * image that predates it. Mirrors the Dockerfile's COMPOSE_VERSION ARG —
 * bump both together.
 */
const COMPOSE_PLUGIN_VERSION = '2.40.3';
/** The compose plugin's public download, without the architecture suffix the script appends. */
const COMPOSE_PLUGIN_URL = `https://github.com/docker/compose/releases/download/v${COMPOSE_PLUGIN_VERSION}/docker-compose-linux-`;

export type UpdatePhase =
  | 'queued' | 'checking' | 'pulling' | 'building' | 'verifying'
  | 'rolling-back' | 'done' | 'failed' | 'rolled-back';

/**
 * What a run actually does. All share the same machinery — detached
 * container, job file, checklist, transcript — because all destroy the
 * shell that would otherwise be supervising them.
 *
 *   update   Developer Mode: fetch + fast-forward + rebuild + recreate + verify
 *            (with rollback). Local commits refuse: the owner manages git.
 *   rebuild  rebuild the image from the checkout AS IS, recreate, verify.
 *            No git: for picking up local edits, or retrying a failed build.
 *   restart  recreate nothing, just restart the master container and verify.
 *   release  Normal mode: activate a built release (snapshot, switch, writes
 *            held, health, accept writes; automatic rollback before that).
 *   rollback Normal mode: back to the previous release; its data only when
 *            the owner chose to restore the snapshot (Q35).
 *   to-normal Developer → Normal: the clean HEAD built as the first release,
 *            then the recreate into the Normal layout (back to Developer, with
 *            the data, if it is not healthy before accepting writes).
 */
export type UpdateMode = 'update' | 'rebuild' | 'restart' | 'release' | 'rollback' | 'to-normal';
export const RELEASE_MODES: ReadonlySet<UpdateMode> = new Set(['release', 'rollback', 'to-normal']);

export type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

/**
 * One line of the update checklist. The point is to answer "what actually
 * happened?" without reading a transcript: was the image really rebuilt, did
 * the health check pass, did a rollback run. `skipped` is a first-class
 * answer — a dry run legitimately never builds.
 */
export interface UpdateStep {
  key: string;
  label: string;
  status: StepStatus;
  /** Short result, e.g. the rev moved to or why a step was skipped. */
  detail?: string;
  /** When the step last changed state. */
  at?: string;
}

/** The checklist, in the order the updater performs it. */
export const UPDATE_STEPS: ReadonlyArray<{ key: string; label: string }> = [
  // Not a step the updater performs — it records WHICH button started this
  // run, so a finished checklist explains itself without knowing which of the
  // three was pressed. Set at job creation, hence already done.
  { key: 'action',   label: 'Action triggered' },
  { key: 'inspect',  label: 'Workspace inspected (git checkout, clean tree)' },
  { key: 'fetch',    label: 'Latest commit fetched from the remote' },
  { key: 'forward',  label: 'Checkout fast-forwarded to the new revision' },
  { key: 'compose',  label: 'Docker Compose available' },
  { key: 'build',    label: 'Image rebuilt' },
  { key: 'recreate', label: 'Master container recreated' },
  // Owner 2026-11-30: deployment overrides and resource limits survive a
  // recreate. A limit set with \`docker update\` (the 10 GiB cap) is not in
  // compose, so the recreate would drop it: the updater re-applies it.
  { key: 'limits',   label: 'Resource limits kept (memory, swap, CPUs, pids)' },
  { key: 'restart',  label: 'Master container restarted' },
  { key: 'verify',   label: 'New shell answered a health check' },
  // The deployment security gate (access-enforcement incident, 2026-11-30):
  // a shell that answers but does not enforce its access policy is a failed
  // deploy, never a healthy one.
  { key: 'security', label: 'Access policy enforced (deployment security gate)' },
  { key: 'rollback', label: 'Rollback (only if the update failed)' },
  // Written by the updater as its LAST act, on every exit path. Its purpose
  // is not to restate the phase: it is the backend acknowledging that the
  // process ran to the end. A job whose other steps look finished while this
  // one is still pending means the updater died — killed, host rebooted, OOM
  // — and nobody would otherwise have noticed.
  { key: 'complete', label: 'Done — process finished and acknowledged' },
];

/**
 * The checklist of a release activation or rollback (Phase 6 U), in order.
 * `drain` is the shell's (lib/plannedRestart.ts: desktop saved, apps told)
 * and done at job creation; the rest is the updater's.
 */
export const RELEASE_STEPS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'action',   label: 'Action triggered' },
  { key: 'drain',    label: 'Desktop saved, apps told to get ready' },
  { key: 'lock',     label: 'Activation lock taken' },
  { key: 'build',    label: 'First release built from the clean checkout (Developer → Normal only)' },
  { key: 'verify',   label: 'Release verified (complete, tree digest, signature)' },
  { key: 'stop',     label: 'Kernel stopped (apps keep running)' },
  { key: 'snapshot', label: 'Data snapshot taken (Valkey + migrations)' },
  { key: 'switch',   label: 'Release pointer switched' },
  { key: 'restore',  label: 'Data snapshot restored (only when chosen)' },
  { key: 'start',    label: 'Master container started on the release' },
  { key: 'health',   label: 'Release healthy (kernel, services, probe)' },
  { key: 'security', label: 'Access policy enforced (deployment security gate)' },
  { key: 'limits',   label: 'Resource limits kept (memory, swap, CPUs, pids)' },
  { key: 'mounts',   label: 'No Developer mount left: affected apps restarted (Developer → Normal only, D80)' },
  { key: 'accept',   label: 'Accepting writes' },
  { key: 'rollback', label: 'Automatic rollback (only if the release failed before accepting writes)' },
  { key: 'complete', label: 'Done — process finished and acknowledged' },
];

/** The checklist of a mode. */
export const stepsOf = (mode: UpdateMode): ReadonlyArray<{ key: string; label: string }> =>
  (RELEASE_MODES.has(mode) ? RELEASE_STEPS : UPDATE_STEPS);

export interface UpdateJob {
  id: string;
  phase: UpdatePhase;
  /** Per-step outcome — see {@link UPDATE_STEPS}. */
  steps: UpdateStep[];
  startedAt: string;
  finishedAt?: string;
  mode: UpdateMode;
  branch: string;
  dryRun: boolean;
  fromRev?: string;
  toRev?: string;
  /** Release modes: the release left, the release switched to, the snapshot taken or restored. */
  fromRelease?: string;
  toRelease?: string;
  snapshot?: string | null;
  /** `rollback`: the owner chose to restore the data snapshot too (Q35). */
  restoreData?: boolean;
  /** `release`: Terminal sessions (D35) switch now, or on their next start (default). */
  when?: 'now' | 'next-start';
  /** `release`: the target is a signed security update (D71; severity when it names one). */
  securityUpdate?: boolean;
  severity?: string;
  /** Set by the shell once it audited and announced a finished release job (boot report). */
  reported?: string;
  error?: string;
  /** `to-normal`: the release runs, but its update source could not be recorded (it gets no updates until it is). */
  sourceError?: string;
  /** Human-readable progress, newest last. */
  log: string[];
}

/**
 * Result of the cheap, synchronous check that runs in the SHELL process the
 * moment the user clicks — before anything heavy is launched.
 */
export interface UpdatePreflight {
  /** Every blocker found. Empty means it is safe to start the updater. */
  blockers: string[];
  /** True when origin/<branch> has commits this checkout doesn't. */
  updateAvailable: boolean;
  clean: boolean;
  branch: string;
  currentRev?: string;
  latestRev?: string;
  /** Commits this checkout is behind / ahead of the remote branch (ahead refuses: the owner manages git). */
  behind: number;
  ahead: number;
  /** Subject line of the newest upstream commit, for the confirm dialog. */
  latestSubject?: string;
  /** Tracked files with uncommitted changes (first few), when not clean. */
  dirtyFiles: string[];
  /**
   * The supported upgrade floor refusal (owner D9 D #2, os/release/floor.mjs, D105 code `min-from`): the fetched
   * revision updates only from its floor or later, and this checkout is below it (its message is also a blocker).
   */
  floor?: UpgradeFloorRefusal;
  /** The release line refusal for `main` (os/release/lines.mjs `developer`: another line, an older version, a manifest that does not count); also a blocker. */
  line?: { code: string; message: string };
  /** Said with the result, no blocker: the source has no release line manifest yet. */
  notice?: string;
}

/** The floor refusal os/release/floor.mjs reports (one check on every upgrade path). */
export interface UpgradeFloorRefusal { code: string; message: string; from: string | null; minFrom: string | null }

/** Where the shared floor check lives in a checkout (os/release/floor.mjs; data: os/release/upgrade-floor.json). */
export const UPGRADE_FLOOR_SCRIPT = 'os/release/floor.mjs';
export const UPGRADE_FLOOR_FILE = 'os/release/upgrade-floor.json';

interface DockerMount { Type?: string; Name?: string; Destination?: string }

/** What `start()` takes; the release fields only for the modes `release` and `rollback`. */
export interface StartOptions {
  mode?: UpdateMode;
  branch?: string;
  dryRun?: boolean;
  /** `to-normal`: the composition of the first release (default desktop); D94 build inputs (as startBuild). */
  composition?: 'desktop' | 'server';
  /**
   * `update`/`rebuild`: what `prepareBuild()` returned (`file`: the per-job compose override; null: no config needs
   * any). Not given, or null while a config needs them: refused, never built without the configured inputs.
   */
  infra?: { file: string; dir: string } | null;
  /** `release`: the built release to switch to. */
  releaseId?: string;
  /** `release`: the release line the installation follows from this switch on (`aura update`; os/release/lines.mjs checks it again). */
  line?: string;
  /** `release`: D35, Terminal sessions switch now or on their next start (default). */
  when?: 'now' | 'next-start';
  /** `rollback`: also restore the data snapshot of the switch into the current release (Q35). */
  restoreData?: boolean;
  /** `rollback`: the advisories the owner confirmed (a non-critical security rollback, 5b answer 1). */
  confirmInsecure?: string;
  /** D64 `infra-public-fallback` (the async caller reads it); omitted with an infrastructure config = deny (fail closed). */
  publicFallback?: 'allow' | 'deny';
  /** The caller drained (lib/plannedRestart.ts): the `drain` step is done. */
  drained?: boolean;
}

/** The fields of release.json the updater reads (core release/types.ts ReleaseManifest). */
interface ReleaseRecordLite { id?: string; images?: { shell?: string } }

function readJsonFile<T>(file: string): T | null {
  try { return JSON.parse(readFileSync(file, 'utf-8')) as T; } catch { return null; }
}

/** POSIX single-quoting for a generated command line. */
const shq = (w: string): string => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);

/**
 * The release builder container's script (SelfUpdater.startBuild). Its own output (the trap, mkdir, a shell
 * error before node) goes to `jobs/<id>.out` from the first line on, so nothing it does is lost; the build's
 * secret files go when it ends, whatever the outcome (D94 §6.3).
 */
export function builderScript(o: { jobId: string; argv: readonly string[]; infraDir: string | null }): string {
  const out = `/data/aura/release/jobs/${o.jobId}.out`;
  return [
    'set -uo pipefail',
    'mkdir -p /data/aura/release/jobs || exit 70',
    `exec >>${out} 2>&1`,
    ...(o.infraDir ? [`trap ${shq(`rm -rf ${shq(o.infraDir)}`)} EXIT`] : []),
    o.argv.map(shq).join(' '),
    '',
  ].join('\n');
}

/** The last `n` non-empty lines of a file (missing: none). */
function tailLines(file: string, n: number): string[] {
  try { return readFileSync(file, 'utf-8').split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-n).map((l) => l.slice(0, 400)); } catch { return []; }
}

/**
 * The failed job of a release builder that ended without having saved its own (code `builder-start`): its
 * container's exit code and the last lines of its output (`<id>.out`, the script's; `<id>.start.log`, the
 * container's own, docker's start errors included). Null when the builder saved a job: that one is the record.
 */
export function builderStartFailure(o: { jobId: string; exitCode: number | null; out: string[]; start: string[]; now?: Date }): Record<string, unknown> {
  const lines = [...o.start.map((l) => `container: ${l}`), ...o.out.map((l) => `builder: ${l}`)].slice(-20);
  const why = lines.length ? lines.slice(-3).join(' / ') : 'no output';
  const at = (o.now ?? new Date()).toISOString();
  return {
    id: o.jobId, kind: 'release-build', phase: 'failed', code: 'builder-start', exitCode: o.exitCode,
    startedAt: at, finishedAt: at,
    steps: [{ key: 'lock', status: 'failed', at, detail: `the builder ended (exit ${o.exitCode ?? 'unknown'}) before it saved its job` }],
    error: `the release builder ended (exit ${o.exitCode ?? 'unknown'}) before it saved its job: ${why}`.slice(0, 1200),
    log: lines,
  };
}

/** startBuild's watcher: the builder container ended; no job of its own → the builder-start record. */
export function recordBuilderStart(dataDir: string, jobId: string, exitCode: number | null): boolean {
  const L = layout(dataDir);
  if (existsSync(L.job(jobId))) return false;
  const rec = builderStartFailure({ jobId, exitCode, out: tailLines(join(L.jobs, `${jobId}.out`), 15), start: tailLines(join(L.jobs, `${jobId}.start.log`), 10) });
  mkdirSync(L.jobs, { recursive: true });
  writeFileSync(L.job(jobId), `${JSON.stringify(rec, null, 2)}\n`);
  return true;
}

/** The Developer-Mode refusal of local commits (D4/5.2, D36: no rebase). */
export const developerAheadMessage = (ahead: number, branch: string): string =>
  `Developer Mode: ${ahead} local commit(s) are not on ${branch}; the owner manages git (push or move them, then update). The updater only fast-forwards.`;

/**
 * The supported upgrade floor for a Developer-Mode update (owner D9 D #2): the shared check of the checkout
 * (`node <ws>/os/release/floor.mjs check-env`, the same code the Normal activation and the D121 switch run; no
 * second implementation). `texts`: this checkout's and the fetched revision's package.json and the fetched floor
 * file ('' when it has none). Null when the update is supported; the refusal otherwise. A checkout without the
 * check, or a check that does not answer, refuses (fail closed): it never lets an update through unchecked.
 */
export function upgradeFloorCheck(ws: string, texts: { FROM_PKG: string; TO_PKG: string; TO_FLOOR: string }): UpgradeFloorRefusal | null {
  const script = join(ws, UPGRADE_FLOOR_SCRIPT);
  const refused = (message: string): UpgradeFloorRefusal => ({ code: 'min-from', message, from: null, minFrom: null });
  if (!existsSync(script)) return refused(`The upgrade floor check (${UPGRADE_FLOOR_SCRIPT}) is not in this checkout: refused rather than update unchecked. Nothing was changed.`);
  let stdout = '';
  try {
    stdout = execFileSync(process.execPath, [script, 'check-env'], {
      env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', ...texts }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, encoding: 'utf-8',
    });
  } catch (err) {
    stdout = String((err as { stdout?: unknown }).stdout ?? '');
  }
  type Answer = { ok?: boolean; code?: string; message?: string; from?: string | null; minFrom?: string | null };
  const parse = (): Answer | null => { try { return JSON.parse(stdout.trim().split('\n').pop() ?? '') as Answer; } catch { return null; } };
  const r = parse();
  if (r?.ok === true) return null;
  if (!r || typeof r.message !== 'string') return refused('The upgrade floor check gave no answer: refused rather than update unchecked. Nothing was changed.');
  return { code: r.code ?? 'min-from', message: r.message, from: r.from ?? null, minFrom: r.minFrom ?? null };
}

/** Where the shared release line rules live in a checkout (os/release/lines.mjs). */
export const RELEASE_LINES_SCRIPT = 'os/release/lines.mjs';

/**
 * The release line rules for a Developer-Mode update from `main` (release lines, owner 2026-12-28): the one resolver of
 * the checkout. `{ ok: true }` when it may go on; no answer refuses (fail closed).
 */
export function developerLineCheck(ws: string, dataDir: string, o: { url: string; to: string; fromPkg: string; fromManifest: string }): { ok: true; notice: string | null } | { ok: false; code: string; message: string } {
  let stdout = '';
  try {
    stdout = execFileSync(process.execPath, [join(ws, RELEASE_LINES_SCRIPT), 'developer', '--data', dataDir, '--workspace', ws, '--url', o.url, '--to', o.to], {
      env: { ...process.env, FROM_PKG: o.fromPkg, FROM_MANIFEST: o.fromManifest }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 150_000, encoding: 'utf-8',
    });
  } catch (err) { stdout = String((err as { stdout?: unknown }).stdout ?? ''); }
  try {
    const r = JSON.parse(stdout) as { ok?: boolean; notice?: string | null; code?: string; message?: string };
    if (r.ok === true) return { ok: true, notice: r.notice ?? null };
    if (typeof r.message === 'string') return { ok: false, code: r.code ?? 'lines-failed', message: `Release line: ${r.message}` };
  } catch { /* below */ }
  return { ok: false, code: 'lines-failed', message: 'The release line check gave no answer: refused rather than update unchecked. Nothing was changed.' };
}

/** What code a tree is: its version and the data format it writes (os/release/persisted-format.json). */
export interface CodeIdentity { version: string | null; persistedFormat: number | null }
export function codeIdentity(ws: string): CodeIdentity {
  const read = (f: string): Record<string, unknown> => { try { return JSON.parse(readFileSync(join(ws, f), 'utf8')) as Record<string, unknown>; } catch { return {}; } };
  const { version } = read('package.json');
  const { persistedFormat } = read('os/release/persisted-format.json');
  return { version: typeof version === 'string' ? version : null, persistedFormat: typeof persistedFormat === 'number' ? persistedFormat : null };
}
/** The checkout's code as this process started with it: what has been writing the data, whatever the checkout is moved to later. */
const STARTED_WITH = codeIdentity('/workspace');

/**
 * Developer → Normal must not start older code on newer data: the checkout may have been reset to a published version
 * behind the code that runs. The version comparison is the shared one (os/release/floor.mjs, `upgradeFloorCheck`).
 */
function olderCodeRefusal(ws: string, running: CodeIdentity): string | null {
  const to = codeIdentity(ws);
  if (running.version && to.version !== running.version) {
    const older = upgradeFloorCheck(ws, { FROM_PKG: JSON.stringify({ version: to.version }), TO_PKG: JSON.stringify({ version: running.version }), TO_FLOOR: JSON.stringify({ minFrom: running.version }) });
    if (older) return `the checkout is ${to.version ?? 'of an unknown version'}, but AuraOS runs ${running.version} on this data`;
  }
  if (running.persistedFormat !== null && (to.persistedFormat ?? 0) < running.persistedFormat) {
    return `the checkout reads data format ${to.persistedFormat ?? 'unknown'}, but AuraOS runs with format ${running.persistedFormat}`;
  }
  return null;
}

/** buildsWithoutInfra(), an unreadable config counted as needing its inputs (start() refuses, never throws). */
const infraNotNeeded = (dataDir: string): boolean => { try { return buildsWithoutInfra(dataDir); } catch { return false; } };

const UPDATER_NAME = 'aura-updater';
/** The container of an update job: launched under this name, and the name its own program finds itself by. */
const updaterName = (jobId: string) => `${UPDATER_NAME}-${jobId}`;
/** A docker container name the scripts may embed (the shell's own, from docker inspect). */
const SHELL_CONTAINER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
/** The scripts' docker handle of the shell: the probed name, the legacy `aura-shell` when none is given; never an unchecked string. */
function shellHandle(name: string | undefined): string {
  const n = name ?? 'aura-shell';
  if (!SHELL_CONTAINER.test(n)) throw new Error(`not a shell container name: ${JSON.stringify(n)}`);
  return n;
}

/** The shell's DNS alias on the installation network (compose `aliases: [aura-shell]`): the scripts' HEALTH/SHELL_URL host. */
const SHELL_ALIAS = 'aura-shell';

/**
 * The network the updater joins: the one on which the shell answers as `aura-shell`, so the scripts' health probe
 * (`http://aura-shell:3000`) resolves. Never "the first network": docker inspect lists them sorted, and a shell that
 * joined a D107 instance network (`aura-<scope>-inst-<id>`, sorts before `aura-<scope>-net`) put the updater there,
 * where the alias does not resolve; a restart then waited out its 45-minute cap holding the job (vm5 2026-12-01).
 * Null when no network carries the alias (the caller refuses: no half-attempt).
 */
export function shellAliasNetwork(networks: Record<string, unknown> | undefined): string | null {
  for (const [name, n] of Object.entries(networks ?? {})) {
    const e = (n ?? {}) as { Aliases?: unknown; DNSNames?: unknown };
    const names = [e.Aliases, e.DNSNames].flatMap((v) => (Array.isArray(v) ? v : []));
    if (names.includes(SHELL_ALIAS)) return name;
  }
  return null;
}

/**
 * D121 (C11): the `--label` args of an updater or release-builder container of installation `systemId` (D-11
 * metadata, generated by the runtime contract). Throws on an invalid identity: nothing is launched unlabelled.
 */
export function updaterLabelArgs(systemId: string, own: { kind: 'updater' | 'builder'; logical: string }): string[] {
  return Object.entries(ownershipMetadata({ systemId, ...own } as OwnershipInput)).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
}

/**
 * The Docker socket of an updater or release-builder container, which runs unlabelled (`label=disable`, spc_t)
 * where Docker labels containers (SELinux): a labelled container_t may not write the socket (vm7 AVC
 * container_t -> container_var_run_t sock_file write: the rebuild failed at once). The socket is host root
 * already, so the label adds no confinement; Docker ignores the option where it does not label (as the shell's
 * compose security_opt).
 *
 * TEMPORARY ALPHA COMPATIBILITY (owner-approved E1/E2/E3, 2026-12-07), E2 (F6: the updater and release builder): binds the Docker socket, so host root
 * by design; the label exception leaves it SELinux-unconfined (spc_t). Replacement (privileged execution boundary behind ARI
 * or a bootstrap/system interface, no raw socket in the kernel) and retirement criteria: /docs/alpha/security-model
 * "Temporary SELinux label exceptions (E1-E3)"; ADR RUNTIME-HOST-SECURITY-EXTENSIBILITY.md section 8.
 */
export const SOCKET_HOLDER_ARGS: readonly string[] = ['--security-opt', 'label=disable', '-v', '/var/run/docker.sock:/var/run/docker.sock'];

/** A job id: its start time, `new Date().toISOString()` with `:` and `.` as `-`. Never a path. */
export const UPDATE_JOB_ID_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
/** A branch to update from. Never an option: it is passed to git. */
export const UPDATE_BRANCH_RE = /^(?!-)[A-Za-z0-9._\/-]{1,120}$/;

/**
 * The source of the switch Developer -> Normal (D80): the first release is built from a clean `/workspace` whose
 * HEAD is `refs/heads/main`. The ONE check both the updater (`startToNormal`, under its lock) and the convert route
 * (before it asks the owner for an approval) run, so an approval is never asked for a switch the updater refuses.
 * Each refusal says which condition failed (run 20261208-063314-vm3: a missing `main` read as "not a git checkout").
 */
export function toNormalSource(ws = '/workspace', timeoutMs = 15_000, running: CodeIdentity = ws === '/workspace' ? STARTED_WITH : { version: null, persistedFormat: null }): { ok: true; head: string; sourceUrl: string } | { ok: false; reason: string } {
  const git = (...args: string[]): { out: string; code: number | null; timedOut: boolean } => {
    try {
      return { out: execFileSync('git', ['-C', ws, '-c', `safe.directory=${ws}`, ...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs, encoding: 'utf-8' }).trim(), code: 0, timedOut: false };
    } catch (err) {
      const e = err as { status?: number | null; signal?: string | null; code?: string };
      return { out: '', code: e.status ?? null, timedOut: e.code === 'ETIMEDOUT' || (e.status == null && Boolean(e.signal)) };
    }
  };
  const slow = `git did not answer within ${Math.round(timeoutMs / 1000)} s in ${ws}: try the switch again once the checkout is idle.`;
  const inside = git('rev-parse', '--is-inside-work-tree');
  if (inside.timedOut) return { ok: false, reason: slow };
  if (inside.code !== 0 || inside.out !== 'true') return { ok: false, reason: `${ws} is not a git checkout: nothing to build a release from.` };
  const status = git('status', '--porcelain', '--untracked-files=no');
  if (status.code !== 0) return { ok: false, reason: status.timedOut ? slow : `git status failed in ${ws}: the tree cannot be checked, nothing is built.` };
  if (status.out) return { ok: false, reason: `${ws} has uncommitted changes: the first release is built from a clean HEAD only.` };
  const head = git('rev-parse', '--verify', '-q', 'HEAD^{commit}');
  if (head.code !== 0 || !/^[0-9a-f]{40,64}$/.test(head.out)) return { ok: false, reason: head.timedOut ? slow : `${ws} has no commit checked out: nothing to build a release from.` };
  const branch = git('symbolic-ref', '-q', '--short', 'HEAD');
  const at = `HEAD is ${branch.code === 0 && branch.out ? `branch ${branch.out}` : 'detached'} at ${head.out.slice(0, 12)}`;
  const main = git('rev-parse', '--verify', '-q', 'refs/heads/main^{commit}');
  if (main.timedOut) return { ok: false, reason: slow };
  if (main.code !== 0 || !main.out) {
    return { ok: false, reason: `${ws} has no branch main: the first release is built from main, and ${at}. Make main the commit to release (check out main, or create it there), then switch again.` };
  }
  if (main.out !== head.out) {
    return { ok: false, reason: `HEAD is not main: the first release is built from main (${main.out.slice(0, 12)}), and ${at}. Check out main, or move your work to a branch first.` };
  }
  const older = olderCodeRefusal(ws, running);
  if (older) return { ok: false, reason: `The first release would be older than what runs now: ${older}. Older code is never started on newer data: bring main to that version or a newer one, then switch again.` };
  // Where the Normal layout gets its updates from: settled here, before the approval and before anything is built or stopped.
  const from = checkoutRemote('main', ws);
  const source = releaseSourceUrl(from?.url, from?.remote);
  if (!source.ok) return source;
  return { ok: true, head: head.out, sourceUrl: source.url };
}

export class SelfUpdater {
  constructor(private readonly dataDir: string) {
    // D94-DNS-1: the updater's argv is built synchronously; the shared contract (os/infra) is loaded ahead.
    void loadOsInfra().catch(() => undefined);
  }

  jobsDir(): string { return join(this.dataDir, 'aura', 'update'); }

  /** The marker os/boot.sh looks for (BUILD_REQUEST there); removed after the build. */
  bootBuildRequestFile(): string { return join(this.dataDir, 'aura', 'boot', 'build-requested'); }
  /**
   * Ask the next boot to build what changed (os/boot.sh). Update and Rebuild
   * do it themselves; a shell-mode switch and `aura dev rebuild` ask before a
   * plain restart. Never throws.
   */
  requestBootBuild(reason: string): void {
    try {
      mkdirSync(join(this.dataDir, 'aura', 'boot'), { recursive: true });
      writeFileSync(this.bootBuildRequestFile(), `${reason} ${new Date().toISOString()}\n`);
    } catch (err) {
      console.warn(`[SelfUpdater] cannot request a build for the next boot: ${(err as Error).message}`);
    }
  }
  private jobFile(id: string): string { return join(this.jobsDir(), `${id}.json`); }

  /**
   * Read one job, or the most recent one when no id is given. Reads only: a
   * job whose updater is gone comes back closed, and is written so by the
   * next `start()`.
   */
  readJob(id?: string): UpdateJob | null {
    try {
      const dir = this.jobsDir();
      if (!existsSync(dir)) return null;
      let file: string;
      if (id !== undefined) {
        if (!UPDATE_JOB_ID_RE.test(id)) return null;
        file = this.jobFile(id);
      } else {
        const names = readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
        const latest = names[names.length - 1];
        if (!latest) return null;
        file = join(dir, latest);
      }
      if (!existsSync(file)) return null;
      return this.reapIfAbandoned(JSON.parse(readFileSync(file, 'utf-8')) as UpdateJob);
    } catch { return null; }
  }

  /** Full transcript of a run: every command's real output, not just the
   *  step summaries in the job's `log`. This is what you actually need when a
   *  build fails — compose's error is in here, not in the phase list. */
  readLog(id: string): string | null {
    if (!UPDATE_JOB_ID_RE.test(id)) return null;
    try {
      const file = join(this.jobsDir(), `${id}.log`);
      if (!existsSync(file)) return null;
      const text = readFileSync(file, 'utf-8');
      // Cap what we hand a browser: a failing build can print a lot, and the
      // interesting part is always the end.
      const MAX = 256 * 1024;
      return text.length > MAX ? `… (truncated)\n${text.slice(-MAX)}` : text;
    } catch { return null; }
  }

  /**
   * True while a job is neither finished nor failed, or while a release job
   * (a build, an activation) holds the `system` activation lock — the UI
   * disables the button.
   */
  isRunning(): boolean {
    if (systemLockHolder(this.dataDir)) return true;
    const job = this.readJob();
    if (!job) return false;
    return !['done', 'failed', 'rolled-back'].includes(job.phase);
  }

  /**
   * Close out a job whose updater is gone.
   *
   * The final `complete` step is written by the updater as its last act, so a
   * job that has no acknowledgement AND no live container behind it did not
   * finish — the container was killed, the host rebooted, docker restarted.
   * Without this the UI would poll a phantom run forever and the buttons
   * would stay disabled with no way back.
   *
   * The 90s grace is for the gap between spawning the container and docker
   * having it inspectable; reaping inside that window would kill every run at
   * birth.
   */
  private reapIfAbandoned(job: UpdateJob): UpdateJob {
    if (['done', 'failed', 'rolled-back'].includes(job.phase)) return job;
    const startedMs = Date.parse(job.startedAt);
    if (Number.isFinite(startedMs) && Date.now() - startedMs < 90_000) return job;
    try {
      const out = execFileSync('docker', ['inspect', '-f', '{{.State.Running}}', updaterName(job.id)],
        { stdio: ['ignore', 'pipe', 'ignore'], timeout: 8_000, encoding: 'utf-8' }).trim();
      if (out === 'true') return job;   // still working
    } catch { /* container gone → fall through and close the job out */ }
    const closed: UpdateJob = {
      ...job,
      phase: 'failed',
      finishedAt: new Date().toISOString(),
      error: 'the updater process disappeared before it finished',
      steps: job.steps.map((st) => (
        st.key === 'complete' ? { ...st, status: 'failed' as StepStatus, detail: 'updater process disappeared', at: new Date().toISOString() }
        : st.status === 'running' ? { ...st, status: 'failed' as StepStatus, at: new Date().toISOString() }
        : st
      )),
      log: [...job.log, 'the updater container is gone and never acknowledged completion — marking this run failed'],
    };
    return closed;
  }

  /** Write the latest job closed when its updater is gone (`start()` only: reads never write). */
  private settleAbandoned(): void {
    const job = this.readJob();
    if (!job || !UPDATE_JOB_ID_RE.test(job.id) || job.phase !== 'failed' || !job.finishedAt) return;
    try {
      const stored = JSON.parse(readFileSync(this.jobFile(job.id), 'utf-8')) as UpdateJob;
      if (stored.phase !== 'failed') writeFileSync(this.jobFile(job.id), JSON.stringify(job, null, 2));
    } catch { /* best effort */ }
  }

  /**
   * Everything the updater needs about THIS machine, read off the shell's own
   * container. Returns null with a reason when self-update can't work here —
   * the caller turns that into a plain message rather than a half-attempt.
   */
  probe(): { ok: true; image: string; project: string; composeFiles: string[]; workDir: string; appDataVolume: string; network: string; container: string }
       | { ok: false; reason: string } {
    if (!existsSync('/var/run/docker.sock')) {
      return { ok: false, reason: 'No docker socket — self-update needs /var/run/docker.sock bound into the shell.' };
    }
    const ref = this.ownContainerRef();
    if (!ref) return { ok: false, reason: 'Could not identify the shell container.' };
    let info: { Name?: string; Config?: { Image?: string; Labels?: Record<string, string> }; Mounts?: DockerMount[];
                NetworkSettings?: { Networks?: Record<string, unknown> } };
    try {
      const out = execFileSync('docker', ['inspect', '-f', '{{json .}}', ref],
        { stdio: ['ignore', 'pipe', 'ignore'], timeout: 8_000, encoding: 'utf-8' }).trim();
      info = JSON.parse(out) as typeof info;
    } catch (err) {
      return { ok: false, reason: `docker inspect failed: ${(err as Error).message}` };
    }
    const labels = info.Config?.Labels ?? {};
    const project     = labels['com.docker.compose.project'] ?? '';
    // EVERY config file, in order: compose recorded the base file and each
    // override it merged (docker-compose.override.yml, -f …). Recreating
    // with only the first silently drops the rest — and with it any setting
    // an override holds (the 2026-11-30 incident: AURA_ACCESS_ENFORCE).
    const composeFiles = composeConfigFiles(labels['com.docker.compose.project.config_files']);
    const workDir     = labels['com.docker.compose.project.working_dir'] ?? '';
    if (!project || !composeFiles.length) {
      return { ok: false, reason: 'The shell was not started by docker compose — self-update rebuilds via compose.' };
    }
    const appDataVolume = (info.Mounts ?? [])
      .find((m) => m.Type === 'volume' && m.Destination === '/data')?.Name;
    if (!appDataVolume) return { ok: false, reason: 'No app-data volume mounted at /data.' };
    const image = info.Config?.Image;
    if (!image) return { ok: false, reason: 'Could not resolve the shell image.' };
    // NOTE: no compose check here. The plugin ships in the image (see the
    // Dockerfile), and on a machine still running an older image the updater
    // downloads it before building — everything the updater needs is either
    // present by default or self-provisioned, never a prerequisite the user
    // has to satisfy by hand.
    const network = shellAliasNetwork(info.NetworkSettings?.Networks);
    if (!network) return { ok: false, reason: `The shell is on no network as ${SHELL_ALIAS} (the updater's health probe dials it there).` };
    // The shell's container NAME: the docker handle every updater/release script acts on (restart, inspect, stop,
    // exec). D121 O3 names it aura-<scope>-shell; `aura-shell` is then only its DNS alias, which docker CLI
    // commands do not resolve (L3 20261201-082533-vm5: \`aura restart os\` restarted nothing on a scoped install).
    const container = (info.Name ?? '').replace(/^\//, '');
    if (!SHELL_CONTAINER.test(container)) return { ok: false, reason: 'Could not resolve the shell container name.' };
    return { ok: true, image, project, composeFiles, workDir, appDataVolume, network, container };
  }

  /**
   * The remote to update from, and a URL the CONTAINER can actually fetch.
   *
   * Two things the obvious implementation gets wrong: the remote is not
   * necessarily called "origin" (this repo's is "github"), and it is usually
   * an SSH URL — but no sandbox has the user's SSH key, and it must not. For
   * a public repo the https:// form of the same remote fetches anonymously,
   * which is exactly the access an updater should have: read the public
   * history, never push.
   */
  private remoteInfo(branch: string): { remote: string; fetchUrl: string } | null {
    const r = checkoutRemote(branch);
    return r ? { remote: r.remote, fetchUrl: anonymousFetchUrl(r.url) } : null;
  }

  /**
   * Cheap pre-flight, run in-process on click. Answers the two questions that
   * decide whether starting a heavy updater is worth it and safe:
   *
   *   1. Is there anything to update?  (fetch + count commits behind)
   *   2. Would updating destroy work?  (is the worktree clean)
   *
   * Deliberately does NOT mutate the checkout: `git fetch` only moves remote
   * refs, so a user who clicks Check and then walks away is left exactly
   * where they were. The expensive, destructive part is a separate, explicit
   * step. Takes a couple of seconds on a normal network.
   */
  preflight(branch = 'main'): UpdatePreflight {
    const out: UpdatePreflight = {
      blockers: [], updateAvailable: false, clean: true, branch,
      behind: 0, ahead: 0, dirtyFiles: [],
    };
    const ws = '/workspace';
    const git = (...args: string[]): string =>
      execFileSync('git', ['-C', ws, '-c', 'safe.directory=' + ws, ...args],
        { stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000, encoding: 'utf-8' }).trim();

    if (!UPDATE_BRANCH_RE.test(branch)) {
      out.blockers.push(`Invalid branch name: ${branch}`);
      return out;
    }
    const probed = this.probe();
    if (!probed.ok) out.blockers.push(probed.reason);
    if (this.isRunning()) out.blockers.push('An update is already running.');

    try { git('rev-parse', '--git-dir'); }
    catch { out.blockers.push('/workspace is not a git checkout — nothing to update from.'); return out; }

    // Uncommitted TRACKED changes only: untracked files (user apps, notes,
    // scratch) are none of the updater's business and are never touched.
    try {
      const dirty = git('status', '--porcelain', '--untracked-files=no');
      if (dirty) {
        out.clean = false;
        // Porcelain v1 is "XY <path>": two status columns, then the path — and
        // a rename is "R  old -> new". The column count is {0,2} rather than
        // exactly 2 because git() trims, which eats the leading space of an
        // unstaged first line (" M foo" arrives as "M foo").
        out.dirtyFiles = dirty.split('\n')
          .map((l) => l.replace(/^.{0,2}\s+/, '').split(' -> ').pop() ?? '')
          .filter(Boolean).slice(0, 10);
        out.blockers.push(`Working tree has uncommitted changes (${out.dirtyFiles.length}+ files) — commit or stash first.`);
      }
    } catch { /* treat as clean; the updater re-checks before touching anything */ }

    try { out.currentRev = git('rev-parse', 'HEAD'); } catch { /* ignore */ }

    const remote = this.remoteInfo(branch);
    if (!remote) { out.blockers.push('No git remote configured to update from.'); return out; }
    try {
      // Fetch by URL into FETCH_HEAD: it needs no remote-tracking ref, so the
      // check works the same whether or not this machine tracks the branch,
      // and it leaves the local refs untouched.
      git('fetch', '--quiet', remote.fetchUrl, branch);
      // Read once: FETCH_HEAD is one file for every fetch of this checkout (a running updater's too), so everything
      // below is about this commit.
      const to = git('rev-parse', '--verify', 'FETCH_HEAD^{commit}');
      out.latestRev = to;
      const counts = git('rev-list', '--left-right', '--count', `HEAD...${to}`).split(/\s+/);
      out.ahead  = Number(counts[0] ?? 0);
      out.behind = Number(counts[1] ?? 0);
      out.updateAvailable = out.behind > 0;
      if (out.behind > 0) out.latestSubject = git('log', '-1', '--format=%s', to);
      // Developer Mode updates fast-forward only (D36: no rebase of local commits, owner question i).
      if (out.ahead > 0) out.blockers.push(developerAheadMessage(out.ahead, branch));
      // The supported upgrade floor of the fetched revision (owner D9 D #2): the one check in os/release/floor.mjs.
      if (out.behind > 0) {
        const show = (spec: string): string => { try { return git('show', spec); } catch { return ''; } };
        const floor = upgradeFloorCheck(ws, { FROM_PKG: show('HEAD:package.json'), TO_PKG: show(`${to}:package.json`), TO_FLOOR: show(`${to}:${UPGRADE_FLOOR_FILE}`) });
        if (floor) { out.floor = floor; out.blockers.push(floor.message); }
        if (branch === 'main') {
          const line = developerLineCheck(ws, this.dataDir, { url: remote.fetchUrl, to, fromPkg: show('HEAD:package.json'), fromManifest: show('HEAD:release.yaml') });
          if (!line.ok) { out.line = { code: line.code, message: line.message }; out.blockers.push(line.message); }
          else if (line.notice) out.notice = line.notice;
        }
      }
    } catch (err) {
      out.blockers.push(unreachable(remote.fetchUrl, branch, (err as Error).message));
    }
    return out;
  }

  /**
   * D94: the infrastructure inputs of an `update` or `rebuild`, for `start({ infra })`. Null without a config. Throws
   * when a config exists and its inputs can't be prepared (names refs and paths only): the caller refuses. The
   * caller removes `dir` when `start()` did not launch.
   */
  async prepareBuild(): Promise<DeveloperBuildInfra | null> {
    if (!infraConfigured(this.dataDir)) return null;
    const probed = this.probe();
    if (!probed.ok) throw new Error(probed.reason);
    const { resolvConf } = baseImageDaemonOps({ pullTimeoutMs: BASE_IMAGE_BUILD_TIMEOUT_MS });
    return developerBuildInfra({ dataDir: this.dataDir, probeImage: probed.image, resolvConf });
  }

  /**
   * Launch the updater. Returns the job id immediately — the work outlives
   * this process, so there is nothing to await.
   */
  start(opts: StartOptions = {}): { ok: true; job: UpdateJob } | { ok: false; reason: string; code?: string } {
    const mode: UpdateMode = opts.mode ?? 'update';
    if (mode === 'to-normal') return this.startToNormal(opts);
    if (RELEASE_MODES.has(mode)) return this.startRelease(mode, opts);
    const branch = (opts.branch ?? 'main').trim();
    if (!UPDATE_BRANCH_RE.test(branch)) {
      return { ok: false, reason: `Invalid branch name: ${branch}` };
    }
    if (this.isRunning()) return { ok: false, reason: 'An update is already running.' };
    this.settleAbandoned();
    const dryRun = opts.dryRun === true;
    const builds = !dryRun && (mode === 'update' || mode === 'rebuild');
    if (builds && !opts.infra && (opts.infra === undefined ? infraConfigured(this.dataDir) : !infraNotNeeded(this.dataDir))) {
      return { ok: false, code: 'infra-inputs', reason: 'An infrastructure configuration is set but its build inputs were not prepared: refused rather than building without them.' };
    }
    const infra = builds ? opts.infra ?? null : null;
    const probed = this.probe();
    if (!probed.ok) return { ok: false, reason: probed.reason };
    // Git preconditions apply to `update` only. A rebuild deliberately builds
    // whatever is on disk — uncommitted edits included, that being the point —
    // and a restart touches neither git nor the image.
    if (mode === 'update') {
      // Re-run the checks here rather than trusting the caller: the UI's
      // pre-flight result can be minutes stale, and a dirty tree that appeared
      // in between must not get rebuilt over.
      const pre = this.preflight(branch);
      if (pre.floor) return { ok: false, reason: pre.floor.message, code: pre.floor.code };
      if (pre.line) return { ok: false, reason: pre.line.message, code: pre.line.code };
      if (pre.blockers.length) return { ok: false, reason: pre.blockers[0]! };
    }

    // Timestamped id: sorts chronologically, so "latest job" is a plain sort.
    const id = new Date().toISOString().replace(/[:.]/g, '-');
    const job: UpdateJob = {
      id, phase: 'queued', startedAt: new Date().toISOString(),
      mode, branch, dryRun,
      steps: UPDATE_STEPS.map((s) => (s.key === 'action'
        ? { ...s, status: 'done' as StepStatus, detail: describeMode(mode, branch, dryRun), at: new Date().toISOString() }
        : { ...s, status: 'pending' as StepStatus })),
      log: [`queued: ${mode}${mode === 'update' ? ` (branch=${branch})` : ''}${dryRun ? ' [dry-run]' : ''}`],
    };
    mkdirSync(this.jobsDir(), { recursive: true });
    writeFileSync(this.jobFile(id), JSON.stringify(job, null, 2));
    // Update and Rebuild are where packages get built: ask the next boot
    // (os/boot.sh) to build what changed. A plain restart never builds —
    // except a first boot without any build output.
    if (!dryRun && (mode === 'update' || mode === 'rebuild')) this.requestBootBuild(mode);

    // Same remote resolution the pre-flight used: the remote is often not
    // called "origin" and is usually SSH, which no sandbox can authenticate.
    const remote = mode === 'update' ? this.remoteInfo(branch) : { remote: '', fetchUrl: '' };
    if (!remote) return { ok: false, reason: 'No git remote configured to update from.' };

    // D94 IC-6: the compose plugin download through the artifact mirrors; under
    // infra-public-fallback=deny with no mirror for it, the script refuses instead of going public.
    const compose = artifactUrl(COMPOSE_PLUGIN_URL);
    // The switch governs what a config does not cover: no config, no refusal (D94 acceptance 6).
    const deny = renderDigest(this.dataDir) !== null && (opts.publicFallback ?? 'deny') === 'deny';
    const composeUrl = compose.rewritten || !deny ? compose.url : null;
    const script = updaterScript({
      composeUrl,
      jobFile: `/data/aura/update/${id}.json`,
      logFile: `/data/aura/update/${id}.log`,
      fetchUrl: remote.fetchUrl,
      mode,
      branch, dryRun,
      project: probed.project,
      composeFiles: probed.composeFiles,
      workDir: probed.workDir,
      shellContainer: probed.container,
      infra,
    });
    let launched: { ok: true } | { ok: false; reason: string };
    try {
      if (infra) holdInfraRun(infra.dir, updaterName(id));
      launched = this.launch(updaterName(id), probed, script, { kind: 'updater', logical: `update/${id}` });
    } catch (err) {
      // e.g. the updater's name-resolution share refused, as in startBuild: a refusal, not a crash.
      launched = { ok: false, reason: `could not start the updater: ${(err as Error).message}` };
    }
    if (launched.ok && infra) watchHeldInfraRuns(this.dataDir, holderContainerGone);
    return launched.ok ? { ok: true, job } : launched;
  }

  /**
   * Normal mode: activate a built release, or go back to the previous one.
   * The mechanical checks only (the shell's route ran the preflight, the
   * security rule and the owner's approval before it drained): a pointer, a
   * complete target, the snapshot a data restore needs.
   */
  private startRelease(mode: UpdateMode, opts: StartOptions): { ok: true; job: UpdateJob } | { ok: false; reason: string } {
    if (this.isRunning()) return { ok: false, reason: 'An update or release job is already running.' };
    this.settleAbandoned();
    const L = layout(this.dataDir);
    const pointer = readJsonFile<{ current?: string; previous?: string | null; jobId?: string }>(L.pointer);
    if (!pointer?.current || !RELEASE_ID_RE.test(pointer.current)) return { ok: false, reason: 'This install does not run from a release (Normal mode): nothing to activate.' };
    const from = pointer.current;
    // After an automatic after-writes rollback (release-entry.sh's guard: the release already went back, data kept),
    // a rollback with the data restore restores that activation's snapshot in place, without a switch (Q35).
    const restoreOnly = mode === 'rollback' && opts.restoreData === true ? afterWritesRestoreSnapshot(this.dataDir, from, pointer.previous) : null;
    const to = mode === 'release' ? opts.releaseId : restoreOnly ? from : (pointer.previous ?? undefined);
    if (!to || !RELEASE_ID_RE.test(to)) {
      return { ok: false, reason: mode === 'release' ? 'No release id to activate.' : 'There is no previous release to roll back to.' };
    }
    if (opts.line !== undefined && !LINE_NAME_RE.test(opts.line)) return { ok: false, reason: `Not a release line: ${opts.line}` };
    if (to === from && !restoreOnly) return { ok: false, reason: `Release ${to} is already current.` };
    const toRec = readJsonFile<ReleaseRecordLite & { meta?: { signed?: boolean; securityUpdate?: boolean; severity?: string } }>(join(L.release(to), 'release.json'));
    const fromRec = readJsonFile<ReleaseRecordLite>(join(L.release(from), 'release.json'));
    if (!existsSync(join(L.release(to), '.complete')) || !toRec) return { ok: false, reason: `Release ${to} is not complete.` };
    if (!fromRec) return { ok: false, reason: `The running release ${from} has no record: it cannot be the trusted side of an activation.` };
    let restoreSnapshot: string | null = null;
    if (mode === 'rollback' && opts.restoreData) {
      // Only the snapshot of the switch INTO the current release: never data from across two updates (Q35).
      const snap = restoreOnly ?? latestSnapshotInto(this.dataDir, from, pointer.jobId);
      if (!snap) return { ok: false, reason: `No data snapshot of the switch to ${from}: the data cannot be restored (the release alone can be rolled back).` };
      restoreSnapshot = snap;
    }
    const probed = this.probe();
    if (!probed.ok) return { ok: false, reason: probed.reason };

    const id = new Date().toISOString().replace(/[:.]/g, '-');
    const now = new Date().toISOString();
    const when = opts.when === 'now' ? 'now' : 'next-start';
    const job: UpdateJob = {
      id, phase: 'queued', startedAt: now, mode, branch: '', dryRun: false,
      fromRelease: from, toRelease: to, snapshot: restoreSnapshot, ...(mode === 'rollback' ? { restoreData: Boolean(restoreSnapshot) } : { when }),
      // D71: a signed security update is flagged on the job (an unsigned claim never counts).
      securityUpdate: mode === 'release' && toRec.meta?.signed === true && toRec.meta.securityUpdate === true,
      ...(mode === 'release' && toRec.meta?.signed === true && toRec.meta.securityUpdate === true && toRec.meta.severity ? { severity: toRec.meta.severity } : {}),
      steps: RELEASE_STEPS.map((s) => (s.key === 'action'
        ? { ...s, status: 'done' as StepStatus, detail: describeRelease(mode, from, to, Boolean(restoreSnapshot)), at: now }
        : s.key === 'drain'
          ? { ...s, status: (opts.drained ? 'done' : 'skipped') as StepStatus, detail: opts.drained ? 'desktop saved' : 'not drained by the caller', at: now }
          : { ...s, status: 'pending' as StepStatus })),
      log: [`queued: ${mode} ${from} → ${to}${restoreSnapshot ? ` (restoring data snapshot ${restoreSnapshot})` : ''}`],
    };
    mkdirSync(this.jobsDir(), { recursive: true });
    writeFileSync(this.jobFile(id), JSON.stringify(job, null, 2));
    const script = releaseScript({
      jobFile: `/data/aura/update/${id}.json`, logFile: `/data/aura/update/${id}.log`, jobId: id, mode,
      from, to, restoreSnapshot, ...(mode === 'release' && opts.line ? { line: opts.line } : {}), fromImage: fromRec.images?.shell ?? '', toImage: toRec.images?.shell ?? '',
      project: probed.project, composeFiles: probed.composeFiles, workDir: probed.workDir, shellContainer: probed.container,
      confirmInsecure: opts.confirmInsecure ?? '', dataVolume: probed.appDataVolume,
    });
    const launched = this.launch(updaterName(id), probed, script, { kind: 'updater', logical: `update/${id}` });
    return launched.ok ? { ok: true, job } : launched;
  }

  /**
   * Developer → Normal (the mode switch as a recreate, plan §5 L / owner question f): the release builder
   * builds the CLEAN checkout's HEAD (main channel, the current composition) as the first release under this
   * job's activation lock; then the kernel stops, the data is snapshotted, the first pointer is adopted with
   * writes held, the mode file says normal, and aura-shell is recreated from the release's own compose file
   * (its image's os/release-ctl.sh `up`). Healthy → accept writes. Anything failing before that goes back to
   * the Developer layout with the data snapshot, which holds the mode file too (the pointer is kept aside). The caller (system-mode route)
   * checked the clean tree and asked the owner; this checks the mechanics again.
   */
  private startToNormal(opts: StartOptions): { ok: true; job: UpdateJob } | { ok: false; reason: string } {
    if (this.isRunning()) return { ok: false, reason: 'An update or release job is already running.' };
    this.settleAbandoned();
    const L = layout(this.dataDir);
    if (existsSync(L.pointer)) return { ok: false, reason: 'This install already runs the Normal layout (a release pointer exists).' };
    const src = toNormalSource();
    if (!src.ok) return src;
    const head = src.head;
    if (renderDigest(this.dataDir) !== null && !opts.infra) {
      return { ok: false, reason: 'An infrastructure configuration is set but its build inputs were not prepared: refused rather than building without them.' };
    }
    const probed = this.probe();
    if (!probed.ok) return { ok: false, reason: probed.reason };
    const id = new Date().toISOString().replace(/[:.]/g, '-');
    const now = new Date().toISOString();
    const job: UpdateJob = {
      id, phase: 'queued', startedAt: now, mode: 'to-normal', branch: 'main', dryRun: false, fromRelease: 'developer', fromRev: head,
      steps: RELEASE_STEPS.map((s) => (s.key === 'action'
        ? { ...s, status: 'done' as StepStatus, detail: `Developer → Normal: build ${head.slice(0, 12)} as the first release, then recreate`, at: now }
        : s.key === 'drain'
          ? { ...s, status: (opts.drained ? 'done' : 'skipped') as StepStatus, detail: opts.drained ? 'desktop saved' : 'not drained by the caller', at: now }
          : { ...s, status: 'pending' as StepStatus })),
      log: [`queued: to-normal from ${head.slice(0, 12)}`],
    };
    mkdirSync(this.jobsDir(), { recursive: true });
    writeFileSync(this.jobFile(id), JSON.stringify(job, null, 2));
    const script = releaseScript({
      jobFile: `/data/aura/update/${id}.json`, logFile: `/data/aura/update/${id}.log`, jobId: id, mode: 'to-normal',
      from: 'developer', to: '', restoreSnapshot: null, fromImage: probed.image, toImage: '',
      project: probed.project, composeFiles: probed.composeFiles, workDir: probed.workDir, shellContainer: probed.container, confirmInsecure: '',
      dataVolume: probed.appDataVolume, headCommit: head, composition: opts.composition ?? 'desktop',
      sourceUrl: src.sourceUrl,
      ...(opts.infra ? { infra: opts.infra } : {}),
    });
    const launched = this.launch(updaterName(id), probed, script, { kind: 'updater', logical: `update/${id}` });
    return launched.ok ? { ok: true, job } : launched;
  }

  /**
   * Build a release (Normal mode, `aura release build`): the release builder
   * (os/release/builder.mjs, stream B) from the running release's trusted
   * tree, in a detached container like the updater's. The builder takes the
   * activation lock and writes its job to `aura/release/jobs/<id>.json`.
   */
  startBuild(opts: {
    fetchFrom: string; channel: 'signed' | 'main'; maturity?: string; ref?: string; composition: 'desktop' | 'server';
    /** The release line the build follows and the commit it must be (`aura update`: what the owner approved). */
    line?: string; expectCommit?: string;
    /**
     * D94: the build's infrastructure inputs (infra/build.ts `releaseBuildInfra`, prepared by the async
     * caller): `file` goes to the builder as `--infra`, `dir` (its secrets) is removed when the build ends.
     * Absent with an infrastructure config: refused (a build never silently skips the configured proxy, CA or
     * credentials, D94 acceptance 3).
     */
    infra?: { file: string; dir: string } | null;
  }):
      { ok: true; jobId: string } | { ok: false; reason: string } {
    if (this.isRunning()) return { ok: false, reason: 'An update or release job is already running.' };
    const L = layout(this.dataDir);
    const pointer = readJsonFile<{ current?: string }>(L.pointer);
    if (!pointer?.current || !RELEASE_ID_RE.test(pointer.current)) return { ok: false, reason: 'This install does not run from a release (Normal mode): the first release is built by install.sh.' };
    if (!/^(https:\/\/|\/)\S+$/.test(opts.fetchFrom)) return { ok: false, reason: 'The release source must be an https URL or a local path (aura/release/source.json).' };
    if (opts.ref !== undefined && !/^v?[0-9A-Za-z][0-9A-Za-z.+_-]{0,100}$/.test(opts.ref)) return { ok: false, reason: `Invalid release ref: ${opts.ref}` };
    if (opts.line !== undefined && opts.line !== 'main' && !LINE_NAME_RE.test(opts.line)) return { ok: false, reason: `Not a release line: ${opts.line}` };
    if (opts.expectCommit !== undefined && !/^[0-9a-f]{40,64}$/.test(opts.expectCommit)) return { ok: false, reason: 'Invalid commit.' };
    if (opts.maturity !== undefined && !['alpha', 'beta', 'stable'].includes(opts.maturity)) return { ok: false, reason: `Invalid maturity: ${opts.maturity}` };
    if (renderDigest(this.dataDir) !== null && !opts.infra) {
      return { ok: false, reason: 'An infrastructure configuration is set but its build inputs were not prepared: refused rather than building without them.' };
    }
    const probed = this.probe();
    if (!probed.ok) return { ok: false, reason: probed.reason };
    const jobId = new Date().toISOString().replace(/[:.]/g, '-');
    const trusted = `/data/releases/${pointer.current}`;
    const argv = [
      'node', `${trusted}/os/release/builder.mjs`, 'build', '--data-root', '/data', '--data-volume', probed.appDataVolume,
      '--fetch-from', opts.fetchFrom, '--channel', opts.channel, '--composition', opts.composition, '--job', jobId,
      ...(opts.channel === 'signed' ? ['--keys', `${trusted}/os/release-keys`, ...(existsSync(L.trustedKeys) ? ['--keys', '/data/aura/release/trusted-keys'] : [])] : []),
      ...(opts.maturity ? ['--maturity', opts.maturity] : []),
      ...(opts.ref ? ['--ref', opts.ref] : []),
      ...(opts.line ? ['--line', opts.line] : []),
      ...(opts.expectCommit ? ['--expect-commit', opts.expectCommit] : []),
      ...(opts.infra ? ['--infra', opts.infra.file] : []),
    ];
    const script = builderScript({ jobId, argv, infraDir: opts.infra?.dir ?? null });
    // Fail closed, observable (D94-DNS-1, restricted lane 20261208-170826-vm6): the builder container is watched
    // (`docker run` attached, its own output to jobs/<id>.start.log); one that ends without having saved its job
    // leaves a failed job (code builder-start) with its exit code and last lines, never a job id without a job.
    const jobs = layout(this.dataDir).jobs;
    let launched: { ok: true } | { ok: false; reason: string };
    try {
      launched = this.launch(`aura-release-build-${jobId}`, probed, script, { kind: 'builder', logical: `release-build/${jobId}` }, {
        logFile: join(jobs, `${jobId}.start.log`),
        onExit: (code) => recordBuilderStart(this.dataDir, jobId, code),
      });
    } catch (err) {
      // e.g. the updater's name-resolution share refused (InfraNetworkRefusedError): a refusal, not a crash.
      launched = { ok: false, reason: `could not start the release builder: ${(err as Error).message}` };
    }
    return launched.ok ? { ok: true, jobId } : launched;
  }

  /** One detached updater container (`--rm`; the job file is the record). */
  private launch(name: string, probed: Extract<ReturnType<SelfUpdater['probe']>, { ok: true }>, script: string,
    own: { kind: 'updater' | 'builder'; logical: string },
    /**
     * Watched (the release builder): `docker run` stays attached (no --detach; still --rm), the container's
     * output goes to `logFile` and `onExit` gets its exit code. Unwatched (the updater): detached, because
     * it recreates the very shell this process runs in.
     */
    watch?: { logFile: string; onExit: (code: number | null) => void }): { ok: true } | { ok: false; reason: string } {
    // D121 (C11): this installation's ownership labels; no identity, no launch (fail closed).
    let labels: string[];
    try { labels = updaterLabelArgs(localSystemId(this.dataDir), own); }
    catch (err) { return { ok: false, reason: `no ownership identity for ${name}: ${(err as Error).message}` }; }
    // --rm so a finished updater doesn't linger; the job file is the record.
    // The host workspace is bound at /workspace (same path the shell sees) so
    // git and the build act on the real checkout, not a copy.
    const args = [
      'run', ...(watch ? [] : ['--detach']), '--rm',
      '--name', name,
      ...labels,
      '--network', probed.network,
      ...SOCKET_HOLDER_ARGS,
      // Mount the checkout at its HOST path, not /workspace. Compose runs in
      // HERE but the daemon runs out THERE: every bind in docker-compose.yml
      // is resolved by the daemon against the host filesystem, so compose has
      // to see the project at the same absolute path the host does. Mounting
      // it at /workspace instead would make `.:/workspace` bind the updater's
      // view — a path that doesn't exist on the host — into the new shell.
      // A compose file outside the checkout (an explicit -f elsewhere) at its
      // host path too, read-only: compose must read every file the shell was
      // created from. The script refuses to recreate when one is missing.
      ...updaterHostBinds(probed.workDir, probed.composeFiles),
      '-v', `${probed.appDataVolume}:/data`,
      '-w', probed.workDir,
      // The image's HOME (/home/master) is a symlink its CMD creates, and we
      // replace the command — so point HOME at the symlink's target, which
      // lives on the app-data volume we just mounted and so exists unaided.
      // It has to be a real home, not /root: git reads the credential helper
      // from $HOME/.gitconfig, and without it the fetch goes out anonymous.
      // GitHub answers unauthenticated protocol-v2 upload-pack with an
      // intermittent 401, which git turns into a username prompt it cannot
      // answer — an update that fails on GitHub's throttle, not on our state.
      '-e', `HOME=${updaterHome(this.dataDir)}`,
      // D94 IC-5: the infrastructure defaults (proxy without credentials, CA, git/npm config) for its
      // git fetch and builds; the render read-only at /etc/aura/infra. None without a config.
      ...containerInfraArgs({ infra: updaterInfraView(this.dataDir), appDataVolume: probed.appDataVolume, noProxyExtra: ['aura-shell'], network: 'updater' }),
      probed.image,
      'bash', '-lc', script,
    ];
    try {
      // Detached + unref: the updater must survive this process being killed
      // by the very recreate it is about to perform.
      // The launch itself is the container runtime's (G1-ARI-1): watched, it reports the engine's exit code.
      launchHolderContainer(args, watch);
    } catch (err) {
      return { ok: false, reason: `could not launch updater: ${(err as Error).message}` };
    }
    return { ok: true };
  }

  /** @see ContainerRunner.getOwnContainerId — same trick, same reasons. */
  private ownContainerRef(): string | null {
    try {
      const id = readFileSync('/proc/self/mountinfo', 'utf-8').match(/\/containers\/([0-9a-f]{64})\//)?.[1];
      if (id) return id;
    } catch { /* not in a container */ }
    return process.env['AURA_SHELL_HOSTNAME'] || hostname() || null;
  }
}

/**
 * $HOME for the updater container: the master's home as the Home Resolver
 * places it (scopes/home.ts masterHomeDir, D116 M-e).
 *
 * The shell's own /home/master is a symlink to that dir on the app-data volume,
 * and the volume is mounted at the same /data path inside the updater — so the
 * resolved dir is valid in both containers, while the symlink itself is not (the
 * image's CMD creates it, and the updater replaces the command). Anything
 * outside /data would not survive the crossing, so fall back to /root: the
 * fetch then runs unauthenticated, which is degraded but not broken.
 */
function updaterHome(dataDir: string): string {
  try {
    const real = realpathSync(masterHomeDir(dataDir));
    if (real === '/data' || real.startsWith('/data/')) return real;
  } catch { /* no home to resolve */ }
  return '/root';
}

/**
 * The compose config files a container label lists (`a.yml,b.yml`), in
 * order, empty entries dropped. Exported for tests.
 */
export function composeConfigFiles(label: string | undefined): string[] {
  return (label ?? '').split(',').map((f) => f.trim()).filter(Boolean);
}

/** The directories of compose files outside `workDir`, deduplicated. */
/**
 * The updater's host binds: the checkout (read-write) and every compose file's directory outside it (read-only), each
 * at its own path. A path at or under /data is not a host path: the Normal layout's compose files and project directory
 * are on the app-data volume (release-ctl.sh ran compose in a container with the volume at /data:
 * /data/releases/<id>, /data/aura/release/compose.infra.yml), which this container mounts at /data itself. A host bind
 * there would shadow the volume with an empty host directory, read-only for the compose dirs (D94-DNS-1, restricted lane
 * 20261209-080526-vm6: the release builder's `mkdir /data/aura/release/jobs` failed, Read-only file system).
 */
export function updaterHostBinds(workDir: string, composeFiles: readonly string[]): string[] {
  const onVolume = (p: string) => p === '/data' || p.startsWith('/data/');
  return [
    ...(workDir && !onVolume(workDir) ? ['-v', `${workDir}:${workDir}`] : []),
    ...composeFileDirs(composeFiles, workDir).filter((d) => !onVolume(d)).flatMap((d) => ['-v', `${d}:${d}:ro`]),
  ];
}

function composeFileDirs(files: readonly string[], workDir: string): string[] {
  const inside = (f: string) => workDir !== '' && (f === workDir || f.startsWith(workDir.endsWith('/') ? workDir : `${workDir}/`));
  return [...new Set(files.filter((f) => !inside(f)).map((f) => f.slice(0, Math.max(f.lastIndexOf('/'), 1))))];
}

/** The compose file variables of a generated program: every file, in order, as -f arguments. */
const composeVars = (files: readonly string[]) => `# Every compose file the shell was created from, in order (the container's
# com.docker.compose.project.config_files label). Never only the first.
COMPOSE_FILES=(${files.map(shq).join(' ')})
COMPOSE_LABEL=${shq(files.join(','))}
COMPOSE_ARGS=(); for f in "\${COMPOSE_FILES[@]}"; do COMPOSE_ARGS+=(-f "$f"); done`;

/**
 * The deployment security gate both programs share (access-enforcement
 * incident, 2026-11-30): access-enforce as the NEW shell resolves it, as the
 * host operator reads it (\`aura admin security -o json\`, no approval), and
 * anonymous GET /api/os/context (the Context key list, kept from anonymous
 * callers only by the access policy) must be refused. report/off pass only
 * as the owner's sealed choice (source "policy"), with a warning. Marks the
 * "security" step; sets HEALTH_REASON on a failure.
 */
const ACCESS_GATE = `OWNER_PROBE=\${SHELL_URL:-http://aura-shell:3000}/api/os/context
access_state() {
  timeout 90 docker exec "$SHELL_CT" aura admin security -o json </dev/null 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => s += d).on("end", () => {
      try {
        const o = JSON.parse(s).find((x) => x.id === "access-enforce");
        if (o) process.stdout.write(String(o.value) + " " + String(o.effectiveSource).split(" ")[0]);
      } catch {}
    });'
}
access_gate() {
  local state mode source code
  state=$(access_state); mode=\${state%% *}; source=\${state#* }
  [ "$state" = "$mode" ] && source=""
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 8 "$OWNER_PROBE" 2>/dev/null || echo 000)
  if [ "$mode" = enforce ] && { [ "$code" = 401 ] || [ "$code" = 403 ]; }; then
    step security done "access-enforce enforce ($source); anonymous GET /api/os/context -> $code"
    return 0
  fi
  if { [ "$mode" = report ] || [ "$mode" = off ]; } && [ "$source" = policy ]; then
    step security done "access-enforce $mode: the owner's sealed choice; anonymous GET /api/os/context -> $code"
    say verifying "WARNING: the access policy is NOT enforced ($mode, set by the owner): any signed-in caller or app token reaches routes without their own check (anonymous stays refused)"
    return 0
  fi
  step security failed "access-enforce \${mode:-unreadable} (\${source:-?}); anonymous GET /api/os/context -> $code (must be enforce and 401/403)"
  say verifying "SECURITY GATE FAILED: the shell does not enforce its access policy (access-enforce \${mode:-unreadable}, source \${source:-?}, anonymous owner route -> $code)"
  HEALTH_REASON="the access policy is not enforced (deployment security gate: access-enforce \${mode:-unreadable}, anonymous owner route -> $code)"
  return 1
}
# Resource limits (owner 2026-11-30): what the container ran with before the
# recreate or restart must hold after it. compose may set a limit the old
# container did not have (stricter, kept); a limit the old one had and the new
# one lost (a \`docker update\` value compose knows nothing of) is re-applied,
# and a value that still differs fails the deployment gate.
limits_of() { docker inspect -f '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}}' "$SHELL_CT" 2>/dev/null | sed 's/<nil>/0/g; s/<no value>/0/g'; }
OLD_LIMITS=""
limits_lost() { # prints the indexes (1-4) the new container lost
  local i b n
  set -- $OLD_LIMITS; local before=("$@")
  set -- $(limits_of); local now=("$@")
  for i in 0 1 2 3; do
    b=\${before[$i]:-0}; n=\${now[$i]:-0}
    [ "$b" = 0 ] || [ "$b" = -1 ] || [ "$b" = "$n" ] || printf '%s ' "$((i + 1))"
  done
}
limits_kept() {
  [ -n "$OLD_LIMITS" ] || { step limits skipped "no limits recorded"; return 0; }
  local lost args
  lost=$(limits_lost)
  if [ -n "$lost" ]; then
    set -- $OLD_LIMITS; args=()
    [ "$1" != 0 ] && args+=(--memory "$1")
    [ "$2" != 0 ] && [ "$2" != -1 ] && args+=(--memory-swap "$2")
    [ "$3" != 0 ] && args+=(--cpus "$(awk "BEGIN { print $3 / 1000000000 }")")
    [ "$4" != 0 ] && [ "$4" != -1 ] && args+=(--pids-limit "$4")
    say verifying "resource limits lost in the recreate (was $OLD_LIMITS, now $(limits_of)): re-applying"
    docker update "\${args[@]}" "$SHELL_CT" >/dev/null 2>&1 || true
    lost=$(limits_lost)
  fi
  if [ -z "$lost" ]; then
    step limits done "memory, swap, CPUs, pids: $(limits_of) (before: $OLD_LIMITS)"
    return 0
  fi
  step limits failed "was $OLD_LIMITS, now $(limits_of)"
  say verifying "DEPLOYMENT GATE FAILED: resource limits changed across the recreate (was $OLD_LIMITS, now $(limits_of))"
  HEALTH_REASON="resource limits changed across the recreate (was $OLD_LIMITS, now $(limits_of))"
  return 1
}
# The deployment gate after a recreate or restart: limits, then the access policy.
deploy_gate() { limits_kept && access_gate; }
# The compose files the recreated container records: the same list, in order.
compose_files_kept() {
  local now
  now=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$SHELL_CT" 2>/dev/null || echo)
  if [ "$now" != "$COMPOSE_LABEL" ]; then
    say verifying "compose files changed across the recreate: was '$COMPOSE_LABEL', now '$now'"
    return 1
  fi
}`;

/** The rendered infrastructure config for an updater container (the system's own: no infra-inherit). */
function updaterInfraView(dataDir: string): InfraSpawnView | null {
  const m = readInfraManifest(dataDir);
  if (!m) return null;
  const view: InfraSpawnView = { digest: m.digest, subpath: renderedSubpath(dataDir)!, env: { ...m.env } };
  // D94-DNS-1: the updater container's name resolution (`--dns`, `--add-host`), through the shared contract.
  if (m.files.includes('network.json')) {
    const osi = loadedOsInfra();
    if (!osi) throw new InfraPropagationError('the name resolution of the infrastructure config is not loaded yet: retry in a moment');
    const network = resolveInfraNetwork(osi, join(dataDir, view.subpath), ['updater'], { restricted: false });
    if (network) view.network = network;
  }
  return view;
}

/** Human label for a release activation or rollback. */
function describeRelease(mode: UpdateMode, from: string, to: string, restoreData: boolean): string {
  return mode === 'release'
    ? `Activate release ${to} (from ${from})`
    : `Roll back to ${to} (from ${from})${restoreData ? ', restoring the data snapshot' : ', data kept'}`;
}

/** Human label for the button that started a run. */

function describeMode(mode: UpdateMode, branch: string, dryRun: boolean): string {
  const base = mode === 'update'  ? `Update — pull ${branch} and rebuild`
             : mode === 'rebuild' ? 'Rebuild — image from the current checkout'
             :                      'Restart — master container only';
  return dryRun ? `${base} (dry run)` : base;
}

/** The job-file helpers every updater program shares (say, setrev, step, fail). */
const JOB_HELPERS = `# Job file updates go through node (already in the image) so the JSON can
# never be corrupted by shell quoting of a commit subject or an error string.
say() {
  node -e '
    const fs=require("fs"); const [f,phase,line]=process.argv.slice(1);
    let j={}; try{ j=JSON.parse(fs.readFileSync(f,"utf8")); }catch{}
    if(phase) j.phase=phase;
    if(line){ j.log=(j.log||[]).concat(line); }
    if(["done","failed","rolled-back"].includes(phase)) j.finishedAt=new Date().toISOString();
    fs.writeFileSync(f, JSON.stringify(j,null,2));
  ' "$JOB" "$1" "$2" || true
  echo "[$(date -u +%H:%M:%S)] $2" | tee -a "$LOGFILE"
}
setrev() {
  node -e '
    const fs=require("fs"); const [f,k,v]=process.argv.slice(1);
    let j={}; try{ j=JSON.parse(fs.readFileSync(f,"utf8")); }catch{}
    j[k]=v; fs.writeFileSync(f, JSON.stringify(j,null,2));
  ' "$JOB" "$1" "$2" || true
}
# Mark one checklist entry. Same node-based JSON edit as say(), for the same
# reason: shell quoting must never be able to corrupt the job file.
step() {
  node -e '
    const fs=require("fs"); const [f,key,status,detail]=process.argv.slice(1);
    let j={}; try{ j=JSON.parse(fs.readFileSync(f,"utf8")); }catch{}
    j.steps=(j.steps||[]).map(s=> s.key===key
      ? {...s, status, detail: detail || s.detail, at:new Date().toISOString()} : s);
    fs.writeFileSync(f, JSON.stringify(j,null,2));
  ' "$JOB" "$1" "$2" "\${3:-}" || true
}
# Whatever was in flight when we give up is what failed; anything never
# reached stays "pending" rather than pretending to be skipped on purpose.
fail() {
  node -e '
    const fs=require("fs"); const [f]=process.argv.slice(1);
    let j={}; try{ j=JSON.parse(fs.readFileSync(f,"utf8")); }catch{}
    j.steps=(j.steps||[]).map(s=> s.status==="running" ? {...s, status:"failed", at:new Date().toISOString()} : s);
    fs.writeFileSync(f, JSON.stringify(j,null,2));
  ' "$JOB" || true
  step complete failed "$1"
  say failed "$1"
  exit 1
}
`;

/**
 * Render the updater program for a given run. Exported for tests: this is
 * generated shell, so `tsc` can prove nothing about it — every previous bug
 * in here (a backtick ending the template early, a variable only the update
 * path assigns) was invisible to the type checker and fatal at runtime.
 *
 * @see test/updater-script.test.mjs, which executes it against stubbed
 * docker/git/curl for every mode.
 */
export function renderUpdaterScript(o: {
  jobFile: string; logFile: string; fetchUrl: string; mode: UpdateMode; branch: string; dryRun: boolean;
  project?: string; composeFiles?: string[]; workDir?: string; composeUrl?: string | null; shellContainer?: string;
  infra?: DeveloperBuildInfra | null;
}): string {
  return updaterScript({
    composeUrl: COMPOSE_PLUGIN_URL,
    project: 'aura',
    composeFiles: ['/workspace/docker-compose.yml'],
    workDir: '/workspace',
    ...o,
  });
}

/**
 * The updater's program. Plain bash so it can be read (and run by hand) on any
 * machine, and so it has no dependency on the node/TS build of the revision it
 * is in the middle of replacing.
 */
function updaterScript(o: {
  jobFile: string; logFile: string; fetchUrl: string; mode: UpdateMode; branch: string; dryRun: boolean;
  project: string; composeFiles: string[]; workDir: string;
  /** The shell's container name (probe(); D121 aura-<scope>-shell), the scripts' docker handle; default the legacy aura-shell. */
  shellContainer?: string;
  /** The compose plugin URL without its architecture suffix; null = refused (infra-public-fallback=deny). */
  composeUrl: string | null;
  /** D94 (developerBuild.ts): the per-job build override and its run dir; without one the script is as it always was. */
  infra?: DeveloperBuildInfra | null;
}): string {
  const dry = o.dryRun ? '1' : '0';
  return `
set -uo pipefail${o.infra ? infraBuildSetup(o.infra) : ''}
JOB=${o.jobFile}
LOGFILE=${o.logFile}
WS=${JSON.stringify(o.workDir)}
BRANCH=${JSON.stringify(o.branch)}
FETCH_URL=${JSON.stringify(o.fetchUrl)}
MODE=${JSON.stringify(o.mode)}
# Only the update path sets these. Under 'set -u' an unset variable is fatal,
# so a rebuild/restart referencing one in a message would abort the script
# AFTER the work succeeded — losing the final status and leaving the job stuck
# on its last phase forever. Default them.
FROM_REV=none
TO_REV=none
DRY=${dry}
PROJECT=${JSON.stringify(o.project)}
SHELL_CT=${JSON.stringify(shellHandle(o.shellContainer))}
${composeVars(o.composeFiles)}
# The public, minimal health probe (the route access manifest allows it
# without a credential; /api/os/about is the owner's).
HEALTH=http://aura-shell:3000/api/auth/status
COMPOSE_VERSION=${COMPOSE_PLUGIN_VERSION}   # keep in step with the Dockerfile ARG
COMPOSE_URL=${JSON.stringify(o.composeUrl ?? '')}   # D94: through the artifact mirrors; empty = refused
# A first boot after a rebuild runs pnpm install and builds every package —
# minutes, sometimes many. So the health wait is NOT a plain timeout: it gives
# up only when the new shell stops making progress, and otherwise keeps
# waiting up to a generous hard cap. Rolling back a slow-but-fine build would
# be far worse than waiting.
POLL=10            # seconds between checks
MAX_WAIT=2700      # 45 min hard cap, even while progressing
STALL_LIMIT=36     # 36 x 10s = 6 min with no new container output = stuck
GONE_LIMIT=6       # 6 x 10s = 1 min of the container not running at all

${JOB_HELPERS}
${ACCESS_GATE}
# Every git call goes through g(): -C for the repo, and safe.directory inline
# rather than via a global git config, which writes to $HOME — and $HOME in
# this container is a symlink the image's CMD creates, which never ran because
# we replaced the command. Inline config depends on nothing.
g() { git -C "$WS" -c safe.directory="$WS" "$@"; }
mkdir -p "$(dirname "$LOGFILE")"; : > "$LOGFILE"

# Second opinion on "it's stuck": GRACE seconds of watching before we accept
# that a rollback is warranted. Returns 0 (stuck) only if the container is
# neither answering nor producing any output for the whole window.
GRACE=180
confirm_stuck() {
  local before after t
  before=$(shell_log_size)
  say verifying "no response yet — watching $(( GRACE / 60 ))m more before deciding to roll back"
  t=0
  while [ "$t" -lt "$GRACE" ]; do
    if ping_ok; then return 1; fi
    sleep "$POLL"; t=$(( t + POLL ))
  done
  after=$(shell_log_size)
  if ping_ok; then return 1; fi
  # Output during the grace window means the boot is alive, just slow.
  if [ "\${after:-0}" -gt "\${before:-0}" ]; then return 1; fi
  say verifying "no output and no response for $(( GRACE / 60 ))m — confirming it is stuck"
  return 0
}

if [ "$MODE" != "update" ]; then
  # No git in a rebuild or a restart: those act on what is already checked out.
  for k in inspect fetch forward; do step "$k" skipped "$MODE does not touch git"; done
fi

if [ "$MODE" = "update" ]; then
step inspect running
say checking "inspecting the workspace"
if ! g rev-parse --git-dir >/dev/null 2>&1; then
  fail "$WS is not a git checkout — nothing to update from."
fi
# Refuse to build over uncommitted work: the rebuild would bake it in, and a
# rollback would then have to throw it away. Untracked files are fine (user
# apps, notes) — only tracked modifications block.
if [ -n "$(g status --porcelain --untracked-files=no)" ]; then
  fail "Uncommitted changes in $WS — commit or stash them first (an update needs a clean tree)."
fi
FROM_REV=$(g rev-parse HEAD)
setrev fromRev "$FROM_REV"
step inspect done "clean tree at \${FROM_REV:0:12}"
OWNER=$(stat -c '%u:%g' "$WS")

ON_BRANCH=$(g rev-parse --abbrev-ref HEAD)
if [ "$ON_BRANCH" != "$BRANCH" ]; then
  say checking "switching $ON_BRANCH → $BRANCH"
  g checkout "$BRANCH" 2>&1 | tail -2 || fail "could not check out $BRANCH"
fi

step fetch running
# The address may hold the owner's user and token: never in the job or its log (git repeats the address in its errors).
say pulling "fetching $BRANCH from $(printf '%s' "$FETCH_URL" | sed 's#://.*@#://#')"
g fetch "$FETCH_URL" "$BRANCH" 2>&1 | sed 's#://[^[:space:]]*@#://#g' | tee -a "$LOGFILE" | tail -3 || fail "git fetch failed"
# Read once: every fetch in this checkout writes the same FETCH_HEAD, and Settings (preflight) fetches while this runs.
# From here on only this commit is counted, checked, merged and recorded.
FETCHED=$(g rev-parse --verify 'FETCH_HEAD^{commit}' 2>/dev/null) || fail "the fetched revision cannot be read. Nothing was changed."
step fetch done "\${FETCHED:0:12}"
step forward running
# Fast-forward only (D36, owner question i): local commits are the owner's
# (Developer Mode: the owner manages git), so they are never replayed or reset
# over. A local commit or a non-fast-forward upstream refuses and leaves the
# checkout exactly as it was.
LOCAL_AHEAD=$(g rev-list --count "$FETCHED"..HEAD 2>/dev/null || echo 0)
if [ "$LOCAL_AHEAD" != "0" ]; then
  step forward failed "$LOCAL_AHEAD local commit(s)"
  fail "Developer Mode: $LOCAL_AHEAD local commit(s) are not on $BRANCH; the owner manages git (push or move them, then update). Nothing was changed."
fi
# The supported upgrade floor of the fetched revision (owner D9 D #2, D105 code min-from): the shared check
# (os/release/floor.mjs, the same as the Normal activation and the D121 switch), on what was actually fetched.
# A refusal, or a check that does not run, leaves the checkout exactly as it was. No bypass.
if [ "$(g rev-parse HEAD)" != "$FETCHED" ]; then
  FLOOR_OUT=$(FROM_PKG="$(g show HEAD:package.json 2>/dev/null)" TO_PKG="$(g show "$FETCHED":package.json 2>/dev/null)" \\
    TO_FLOOR="$(g show "$FETCHED":${UPGRADE_FLOOR_FILE} 2>/dev/null)" node "$WS/${UPGRADE_FLOOR_SCRIPT}" check-env 2>/dev/null)
  if [ $? -ne 0 ]; then
    FLOOR_MSG=$(printf '%s' "$FLOOR_OUT" | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{let m="";try{m=JSON.parse(s.trim().split("\\n").pop()).message||""}catch{}process.stdout.write(m||"The upgrade floor check gave no answer: refused rather than update unchecked. Nothing was changed.")})')
    step forward failed "min-from"
    fail "min-from: $FLOOR_MSG"
  fi
  # The release line rules (os/release/lines.mjs) on what was actually fetched: main may recommend another line or an
  # older version by now. A refusal, or a check that does not run, leaves the checkout exactly as it was.
  if [ "$BRANCH" = main ]; then
    LINE_OUT=$(FROM_PKG="$(g show HEAD:package.json 2>/dev/null)" FROM_MANIFEST="$(g show HEAD:release.yaml 2>/dev/null)" \\
      node "$WS/${RELEASE_LINES_SCRIPT}" developer --data /data --workspace "$WS" --url "$FETCH_URL" --to "$FETCHED" 2>/dev/null)
    LINE_RC=$?
    LINE_MSG=$(printf '%s' "$LINE_OUT" | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{let m="";try{const r=JSON.parse(s);m=r.ok?(r.notice||""):(r.code+": "+r.message)}catch{m="the release line check gave no answer"}process.stdout.write(m)})')
    if [ $LINE_RC -ne 0 ]; then
      step forward failed "release line"
      fail "release line refused: $LINE_MSG. Nothing was changed."
    fi
    [ -n "$LINE_MSG" ] && say pulling "$LINE_MSG"
  fi
fi
# @security-control inv.release-line-authentic (only the checked commit is taken, never what a ref names by now)
if ! g merge --ff-only "$FETCHED" 2>&1 | tee -a "$LOGFILE" | tail -4; then
  chown -R "$OWNER" "$WS/.git" 2>/dev/null || true
  fail "$BRANCH cannot be fast-forwarded to the fetched revision; nothing was changed. Resolve it in git."
fi
TO_REV=$FETCHED
if [ "$(g rev-parse HEAD)" != "$TO_REV" ]; then
  chown -R "$OWNER" "$WS/.git" 2>/dev/null || true
  fail "the checkout is not at the checked revision \${TO_REV:0:12}: something else moved it during the update. Nothing was built."
fi
setrev toRev "$TO_REV"
step forward done "\${FROM_REV:0:12} → \${TO_REV:0:12}"
# git ran as root in here; hand the objects back to whoever owns the checkout
# so the host user's own git keeps working.
chown -R "$OWNER" "$WS/.git" 2>/dev/null || true

if [ "$FROM_REV" = "$TO_REV" ]; then
  step forward done "already at \${TO_REV:0:12}"
  for k in compose build recreate restart limits verify security rollback; do step "$k" skipped "nothing to update"; done
  step complete done "nothing to do"
  say done "already up to date at \${TO_REV:0:12} — nothing to build"
  exit 0
fi
say pulling "updated \${FROM_REV:0:12} → \${TO_REV:0:12}"

fi   # end MODE=update git section

if [ "$DRY" = "1" ]; then
  for k in compose build recreate restart limits verify security rollback; do step "$k" skipped "dry run"; done
  step complete done "dry run finished"
  say done "dry run: would $MODE '$PROJECT' from $COMPOSE_LABEL"
  exit 0
fi

# Compose is baked into the image, but a machine updating FROM an older image
# won't have it yet. Fetch the pinned plugin rather than telling the user to
# go run a command on the host: an update already requires network, and the
# next build bakes it in for good.
ensure_compose() {
  if docker compose version >/dev/null 2>&1; then return 0; fi
  if [ -z "$COMPOSE_URL" ]; then
    say building "docker compose plugin missing, and its public download is refused (infra-public-fallback is deny): add a registries.artifacts.rewrites prefix for github.com"
    return 1
  fi
  say building "docker compose plugin missing from this image — fetching v$COMPOSE_VERSION"
  mkdir -p /usr/local/lib/docker/cli-plugins
  curl -fsSL "$COMPOSE_URL$(uname -m)" \
    -o /usr/local/lib/docker/cli-plugins/docker-compose || return 1
  chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
  docker compose version >/dev/null 2>&1
}
${o.infra ? INFRA_REBUILD : REBUILD}
# Final "it worked" line, phrased for the mode that ran: only an update has a
# revision to name.
finish_ok() {
  if [ "$MODE" = "update" ]; then
    say done "updated to \${TO_REV:0:12} and healthy"
  else
    say done "$MODE finished — $SHELL_CT is up and healthy"
  fi
}
ping_ok() { [ "$(curl -s -o /dev/null -w '%{http_code}' -m 8 "$HEALTH" 2>/dev/null)" = 200 ]; }
shell_running() { [ "$(docker inspect -f '{{.State.Running}}' "$SHELL_CT" 2>/dev/null || echo false)" = true ]; }
shell_log_size() { docker logs "$SHELL_CT" 2>&1 | wc -c | tr -d ' '; }

# Wait for the new shell, distinguishing "slow" from "stuck":
#   • answers 200                        → healthy, done
#   • container up and its log GROWING   → still installing/building, keep waiting
#   • container up but log frozen 6 min  → stuck, give up
#   • container not running for 1 min    → crashed or crash-looping, give up
# Progress is reported into the job so the UI can say "still building" instead
# of looking hung.
healthy() {
  local started now last_size size stalled gone waited
  started=$(date +%s); last_size=0; stalled=0; gone=0
  while :; do
    if ping_ok; then return 0; fi
    now=$(date +%s); waited=$(( now - started ))
    if [ "$waited" -ge "$MAX_WAIT" ]; then
      say verifying "gave up after $(( waited / 60 ))m — the new shell never answered"
      return 1
    fi
    if shell_running; then
      gone=0
      size=$(shell_log_size)
      if [ "\${size:-0}" -gt "$last_size" ]; then
        # Output since the last check: the boot is doing something. Only
        # report every ~2 min so the job log stays readable.
        if [ $(( stalled % 12 )) -eq 0 ]; then
          say verifying "still starting up ($(( waited / 60 ))m) — container is building/booting"
        fi
        last_size=$size
        stalled=0
      else
        stalled=$(( stalled + 1 ))
        if [ "$stalled" -ge "$STALL_LIMIT" ]; then
          say verifying "no output from $SHELL_CT for $(( STALL_LIMIT * POLL / 60 ))m and still not answering — treating as stuck"
          return 1
        fi
      fi
    else
      gone=$(( gone + 1 ))
      if [ "$gone" -ge "$GONE_LIMIT" ]; then
        say verifying "$SHELL_CT is not running $(( GONE_LIMIT * POLL ))s after the rebuild — treating as failed"
        return 1
      fi
    fi
    sleep "$POLL"
  done
}

if [ "$MODE" = "restart" ]; then
  for k in compose build recreate rollback; do step "$k" skipped "restart only"; done
  step restart running
  say building "restarting $SHELL_CT"
  OLD_STARTED=$(docker inspect -f '{{.State.StartedAt}}' "$SHELL_CT" 2>/dev/null || echo none)
  OLD_LIMITS=$(limits_of)
  if ! docker restart "$SHELL_CT" >/dev/null 2>&1; then
    step restart failed "docker restart failed"
    fail "could not restart $SHELL_CT"
  fi
  NEW_STARTED=$(docker inspect -f '{{.State.StartedAt}}' "$SHELL_CT" 2>/dev/null || echo none)
  if [ "$NEW_STARTED" = "$OLD_STARTED" ]; then
    step restart failed "container start time unchanged"
  else
    step restart done "restarted at $NEW_STARTED"
  fi
  step verify running
  say verifying "waiting for the shell to come back"
  if healthy; then
    step verify done "answered after the restart"
    if ! deploy_gate; then fail "$SHELL_CT restarted but failed the deployment gate (resource limits or access policy)"; fi
    step complete done "restart finished"
    say done "$SHELL_CT restarted, healthy and enforcing"
    exit 0
  fi
  step verify failed "no response after the restart"
  fail "$SHELL_CT did not come back after the restart"
fi

# rebuild and update share everything from here down.
step restart skipped "container is recreated, not restarted"
step compose running
if ! ensure_compose; then
  fail "docker compose is unavailable and could not be downloaded — cannot rebuild."
fi
for f in "\${COMPOSE_FILES[@]}"; do
  [ -f "$f" ] || fail "compose file $f (recorded on $SHELL_CT) is not readable here — refusing to recreate without it"
done
# D117.6/D117.7 (Developer layout, owner option 1): the port binding and the PRoot setting live in the
# checkout's .env, which its docker-compose.yml requires. A checkout from before records what the running
# shell has (never a default) before the first compose up that needs them; a revision without the helper
# predates both and needs nothing.
if [ -f "$WS/os/developer-env.sh" ]; then
  if ! sh "$WS/os/developer-env.sh" record --dir "$WS" --container "$SHELL_CT" 2>&1 | tee -a "$LOGFILE" | tail -2; then
    step compose failed "no deployment settings in $WS/.env"
    fail "the port binding and PRoot setting of this install are not recorded in $WS/.env and could not be read from $SHELL_CT (os/developer-env.sh write) — nothing was changed"
  fi
  chown "$(stat -c '%u:%g' "$WS")" "$WS/.env" 2>/dev/null || true
fi
step compose done "$(docker compose version --short 2>/dev/null || echo available); files: $COMPOSE_LABEL"

# Container identity BEFORE the rebuild. Comparing it afterwards is what
# turns "compose exited 0" into "the master container was really replaced" —
# a compose run can succeed and leave an unchanged container (nothing to do),
# which would otherwise be reported as a successful recreate.
OLD_ID=$(docker inspect -f '{{.Id}}' "$SHELL_CT" 2>/dev/null || echo none)
OLD_LIMITS=$(limits_of)

step build running
say building "[$MODE] rebuilding the image and recreating $SHELL_CT — this blocks until the build finishes, so no rollback can interrupt it (kills the old shell at the end)"
if ! rebuild; then
  step build failed "compose build/up failed"
  if [ "$MODE" != "update" ]; then
    step rollback skipped "nothing to roll back to — the checkout was not changed"
    fail "the build failed; the checkout is untouched, so there is nothing to revert"
  fi
  step rollback running
say rolling-back "build failed — restoring \${FROM_REV:0:12}"
  g reset --hard "$FROM_REV" >/dev/null 2>&1
  chown -R "$OWNER" "$WS/.git" 2>/dev/null || true
  rebuild || true
  if healthy && deploy_gate; then
  step rollback done "restored \${FROM_REV:0:12}"
  # A rolled-back job never reports its process as done (D80 owner 2026-12-08: no false success report).
  step complete failed "rolled back — the build failed, the previous revision is restored"
  say rolled-back "build failed; restored \${FROM_REV:0:12}"
else
  step rollback failed "restore did not come up"
  step complete failed "finished — neither revision is up"
  say failed "build failed and the restore did not come up — manual attention needed"
fi
  exit 1
fi

step build done
NEW_ID=$(docker inspect -f '{{.Id}}' "$SHELL_CT" 2>/dev/null || echo none)
if [ "$NEW_ID" = none ]; then
  step recreate failed "$SHELL_CT is not present after the rebuild"
elif [ "$NEW_ID" = "$OLD_ID" ]; then
  # Same container: compose decided nothing changed. The new code is on disk
  # but is NOT running, so say so instead of implying a restart happened.
  step recreate failed "container unchanged (\${OLD_ID:0:12}) — compose did not replace it"
elif ! compose_files_kept; then
  step recreate failed "recreated without the same compose files"
else
  step recreate done "\${OLD_ID:0:12} → \${NEW_ID:0:12}"
fi

step verify running
say verifying "waiting for the new shell — a first boot installs deps and builds every package, so this can take several minutes"
GATE_FAILED=0
if healthy; then
  step verify done "answered on the new revision"
  if deploy_gate; then
    step rollback skipped "not needed"
    step complete done "$MODE finished"
    finish_ok
    exit 0
  fi
  GATE_FAILED=1
else
  # LAST GUARD BEFORE ROLLING BACK. healthy() already refuses to give up while
  # the container is producing output, but rolling back a good build is the most
  # expensive mistake this script can make — so before touching anything, sit
  # for one more grace period and look again. If the container so much as logs a
  # line, or comes up, in that window, we were early: keep waiting.
  if ! confirm_stuck; then
    say verifying "still working after all — resuming the wait"
    if healthy; then
      step verify done "answered on the new revision (after a longer wait)"
      if deploy_gate; then
        step rollback skipped "not needed"
        step complete done "$MODE finished"
        finish_ok
        exit 0
      fi
      GATE_FAILED=1
    else
      confirm_stuck || true
    fi
  fi
fi

if [ "$GATE_FAILED" = 1 ]; then
  REASON="the new shell failed the deployment gate (resource limits or access policy)"
else
  step verify failed "no response from the new shell"
  step security skipped "the new shell never answered"
  step limits skipped "the new shell never answered"
  REASON="the rebuilt shell never answered"
fi
if [ "$MODE" != "update" ]; then
  step rollback skipped "nothing to roll back to — the checkout was not changed"
  fail "$REASON; the checkout is unchanged, so there is nothing to revert"
fi
step rollback running
say rolling-back "\${TO_REV:0:12}: $REASON — restoring \${FROM_REV:0:12}"
g reset --hard "$FROM_REV" >/dev/null 2>&1
chown -R "$OWNER" "$WS/.git" 2>/dev/null || true
rebuild || true
if healthy && deploy_gate; then
  step rollback done "restored \${FROM_REV:0:12}"
  step complete failed "rolled back — the update was reverted ($REASON)"
  say rolled-back "restored \${FROM_REV:0:12}; the update to \${TO_REV:0:12} was reverted ($REASON)"
else
  step rollback failed "restore did not come up enforcing either"
  step complete failed "finished — neither revision is up and enforcing"
  say failed "neither \${TO_REV:0:12} nor \${FROM_REV:0:12} came up enforcing its access policy — manual attention needed"
fi
exit 1
`;
}

/**
 * D94, first lines of the updater script: the job's build inputs (secret files included) go when it ends, on every
 * path: bash runs the EXIT trap on a SIGTERM too, at once (a TERM trap of its own would wait for the running build and
 * lose to `docker stop`'s SIGKILL). A SIGKILL is the shell's to clean up (infra/build.ts watchHeldInfraRuns).
 */
const infraBuildSetup = (infra: DeveloperBuildInfra): string => `
INFRA_DIR=${shq(infra.dir)}
INFRA_OVERRIDE=${shq(infra.file)}
trap 'rm -rf "$INFRA_DIR"' EXIT
${containerHolderShellOps()}
${containerBuildShellOps()}`;

/** rebuild(): build and recreate in one compose call. */
const REBUILD = `rebuild() {
  # Full build output to the transcript, last lines to the job summary.
  docker compose -p "$PROJECT" "\${COMPOSE_ARGS[@]}" --project-directory "$WS" up -d --build aura-os 2>&1 \
    | tee -a "$LOGFILE" | tail -5
}`;

/**
 * rebuild() with an infrastructure config, for the update, the rebuild and the rollback alike: the registry bases by
 * the daemon (the release builder's own parser, from the checkout as it is now), the images with the per-job
 * override, then the recreate from the recorded compose files only. Missing inputs fail, nothing builds without them.
 */
const INFRA_REBUILD = `infra_bases() {
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const [ws, inputs] = process.argv.slice(1);
    const { registryBases } = await import(ws + "/os/release/images.mjs");
    const { buildArgs } = JSON.parse(readFileSync(inputs, "utf8"));
    console.log(registryBases(readFileSync(ws + "/Dockerfile", "utf8"), ["aura-base", "development"], buildArgs).join("\\n"));
  ' "$WS" "$INFRA_DIR/inputs.json"
}
infra_rebuild() {
  local bases
  if [ ! -r "$INFRA_OVERRIDE" ] || [ ! -r "$INFRA_DIR/inputs.json" ]; then
    echo "the infrastructure build inputs of this job are gone: refusing to build without them"; return 1
  fi
  bases=$(infra_bases) || { echo "the base images cannot be read from $WS/Dockerfile: refusing to build"; return 1; }
  # shellcheck disable=SC2086
  rt_pull_missing $bases || { echo "the Docker daemon could not pull a base image (its proxy, mirror and registry login are the daemon's own)"; return 1; }
  rt_compose_build "$WS" "$PROJECT" "$INFRA_OVERRIDE" "\${COMPOSE_ARGS[@]}" || return 1
  rt_compose_up_no_build "$WS" "$PROJECT" aura-os "\${COMPOSE_ARGS[@]}"
}
rebuild() {
  # Full build output to the transcript, last lines to the job summary.
  infra_rebuild 2>&1 | tee -a "$LOGFILE" | tail -5
}`;

// ── release activation and rollback (Normal mode, Phase 6 U) ───────────────

interface ReleaseScriptInput {
  jobFile: string; logFile: string; jobId: string; mode: UpdateMode;
  from: string; to: string; restoreSnapshot: string | null; fromImage: string; toImage: string;
  project: string; composeFiles: string[]; workDir: string; confirmInsecure: string;
  /** The shell's container name (probe(); D121 aura-<scope>-shell), the script's docker handle; default the legacy aura-shell. */
  shellContainer?: string;
  /** `release`: the release line that is saved with the switch. */
  line?: string;
  /** The data volume by name (the builder's mounts; release-ctl.sh in a throwaway container). */
  dataVolume?: string;
  /** `to-normal`: the clean HEAD, the composition, the D94 build inputs. */
  headCommit?: string; composition?: string; infra?: { file: string; dir: string };
  /** `to-normal`: where later releases come from (releaseSource.ts; source.json, in place once the install is Normal). */
  sourceUrl?: string;
  /** Tests: the data root, the activation module, release-ctl, the builder, the shell's base URL, the health budget and poll (s). */
  dataDir?: string; activate?: string; lines?: string; releaseCtl?: string; builder?: string; shellUrl?: string; healthBudget?: number; poll?: number;
}

/** Render the release program (exported for tests, like renderUpdaterScript: it is generated shell). */
export function renderReleaseScript(o: Omit<ReleaseScriptInput, 'project' | 'composeFiles' | 'workDir'> & Partial<ReleaseScriptInput>): string {
  return releaseScript({ project: 'aura', composeFiles: ['/workspace/docker-compose.yml'], workDir: '/workspace', ...o });
}

/**
 * The release program: every file step is os/release/activate.mjs from the
 * RUNNING release's tree (the trusted side; nothing of the target runs
 * before it verified), the container steps are docker. Before "accepting
 * writes" any failure rolls back release AND data (Q35); after it, nothing
 * here touches the data again (a later rollback is the owner's).
 */
function releaseScript(o: ReleaseScriptInput): string {
  const data = o.dataDir ?? '/data';
  // The trusted side: the running release's tree, or the owner's own checkout for Developer → Normal.
  const trusted = o.mode === 'to-normal' ? o.workDir : `${data}/releases/${o.from}`;
  const act = o.activate ?? `${trusted}/os/release/activate.mjs`;
  const builder = o.builder ?? `${trusted}/os/release/builder.mjs`;
  const lines = o.lines ?? `${trusted}/os/release/lines.mjs`;
  const url = o.shellUrl ?? 'http://aura-shell:3000';
  return `
set -uo pipefail
JOB=${JSON.stringify(o.jobFile)}
LOGFILE=${JSON.stringify(o.logFile)}
ID=${JSON.stringify(o.jobId)}
OWN_CT=${JSON.stringify(updaterName(o.jobId))}
MODE=${JSON.stringify(o.mode)}
DATA=${JSON.stringify(data)}
FROM=${JSON.stringify(o.from)}
TO=${JSON.stringify(o.to)}
RESTORE_SNAPSHOT=${JSON.stringify(o.restoreSnapshot ?? '')}
FROM_IMAGE=${JSON.stringify(o.fromImage)}
TO_IMAGE=${JSON.stringify(o.toImage)}
CONFIRM_INSECURE=${JSON.stringify(o.confirmInsecure)}
TRUSTED=${JSON.stringify(trusted)}
ACT=${JSON.stringify(act)}
LINES=${JSON.stringify(lines)}
LINE=${JSON.stringify(o.line ?? '')}
BUILDER=${JSON.stringify(builder)}
VOL=${JSON.stringify(o.dataVolume ?? '')}
HEAD_COMMIT=${JSON.stringify(o.headCommit ?? '')}
COMPOSITION=${JSON.stringify(o.composition ?? 'desktop')}
INFRA_FILE=${JSON.stringify(o.infra?.file ?? '')}
INFRA_DIR=${JSON.stringify(o.infra?.dir ?? '')}
MODE_FILE="$DATA/aura/system-mode"
SOURCE_URL=${JSON.stringify(o.sourceUrl ?? '')}
SOURCE_NEW="$DATA/aura/release/source.json.$ID"
RELEASE_CTL=${JSON.stringify(o.releaseCtl ?? '/os/release-ctl.sh')}
SHELL_URL=${JSON.stringify(url)}
HEALTH="$SHELL_URL/api/auth/status"
PROJECT=${JSON.stringify(o.project)}
SHELL_CT=${JSON.stringify(shellHandle(o.shellContainer))}
${composeVars(o.composeFiles)}
WS=${JSON.stringify(o.workDir)}
POLL=${o.poll ?? 5}
# No build at boot in Normal mode: a release that is not healthy in 5 min is not (plan §5 U step 9).
BUDGET=${o.healthBudget ?? 300}
SNAP=""
mkdir -p "$(dirname "$LOGFILE")"; : > "$LOGFILE"

${JOB_HELPERS}
${ACCESS_GATE}
${containerHolderShellOps()}
act() { node "$ACT" "$@" --data "$DATA" 2>>"$LOGFILE"; }
field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=JSON.parse(s)[process.argv[1]];process.stdout.write(v==null?"":String(v));}catch{}})' "$1"; }
ping_ok() { [ "$(curl -s -o /dev/null -w '%{http_code}' -m 8 "$HEALTH" 2>/dev/null)" = 200 ]; }
shell_running() { [ "$(docker inspect -f '{{.State.Running}}' "$SHELL_CT" 2>/dev/null || echo false)" = true ]; }
running_image() { docker inspect -f '{{.Config.Image}}' "$SHELL_CT" 2>/dev/null || echo none; }

# Start the master container on the release the pointer names. compose.env has
# one writer, the image's os/release-ctl.sh (stream L): "env <id>" for the
# release, then a plain start when the image is the same (release-entry.sh
# reads the pointer), else "up" (a recreate from the release's own compose file).
# Developer → Normal: the updater's image is the Developer one (no release-ctl.sh), so the release's own
# image runs it in a throwaway container with the data volume and the socket (stream L's recovery form). It holds the
# socket: unlabelled on a labelling SELinux host, as install.sh's release-ctl (ADR-selinux F9).
# The first Normal start has no compose.env yet: release-ctl.sh refuses a fresh install that names no port binding
# (D117.6, never all interfaces by default), so the switch hands it the checkout's recorded deployment decisions
# (DEPLOY_BIND / DEPLOY_PROOT, read before anything changes).
# TEMPORARY ALPHA COMPATIBILITY (owner-approved E1/E2/E3, 2026-12-07), E3 (F9: the updater's Developer -> Normal release-ctl): binds the Docker socket, so host root
# by design; the label exception leaves it SELinux-unconfined (spc_t). Replacement (privileged execution boundary behind ARI
# or a bootstrap/system interface, no raw socket in the kernel) and retirement criteria: /docs/alpha/security-model
# "Temporary SELinux label exceptions (E1-E3)"; ADR RUNTIME-HOST-SECURITY-EXTENSIBILITY.md section 8.
DEPLOY_BIND="" DEPLOY_PROOT=""
ctl() {
  if [ "$MODE" = "to-normal" ] && [ "$RELEASE_CTL" = /os/release-ctl.sh ]; then
    docker run --rm --security-opt label=disable -v "$VOL:/data" -v /var/run/docker.sock:/var/run/docker.sock \
      -e AURA_APP_DATA_VOLUME="$VOL" -e COMPOSE_PROJECT_NAME="$PROJECT" -e AURA_BIND="$DEPLOY_BIND" -e AURA_PROOT_HOST="$DEPLOY_PROOT" \
      "$TO_IMAGE" /os/release-ctl.sh "$@"
  elif [ "$MODE" = "to-normal" ]; then
    AURA_BIND="$DEPLOY_BIND" AURA_PROOT_HOST="$DEPLOY_PROOT" "$RELEASE_CTL" "$@"
  else
    "$RELEASE_CTL" "$@"
  fi
}
# Runs a start command, logs its output, shows its tail; a non-zero exit is a failed start (HEALTH_REASON says
# what the command said last), never left to the health wait to discover as "not running".
start_cmd() {
  local what="$1" out rc; shift
  out=$("$@" 2>&1); rc=$?
  printf '%s\n' "$out" >> "$LOGFILE"; printf '%s\n' "$out" | tail -3
  [ "$rc" = 0 ] && return 0
  HEALTH_REASON="$what failed (exit $rc): $(printf '%s\n' "$out" | grep -v '^[[:space:]]*$' | tail -1)"
  return 1
}
compose_developer() { rt_compose_up_no_build "$WS" "$PROJECT" aura-os "\${COMPOSE_ARGS[@]}"; }
start_shell() {
  local img="$1" id="$2"
  if [ "$MODE" = "to-normal" ]; then
    # The stopped container goes (its apps keep running and are adopted), then the layout's own compose.
    docker rm -f "$SHELL_CT" >/dev/null 2>&1 || true
    if [ "$id" = developer ]; then
      # The checkout's compose binds \${PWD} as the host workspace: run it from the checkout (its host path).
      start_cmd "docker compose up of the Developer layout" compose_developer
    else
      start_cmd "release-ctl.sh up" ctl up
    fi
    return
  fi
  ctl env "$id" >>"$LOGFILE" 2>&1 || { HEALTH_REASON="release-ctl.sh env $id failed"; return 1; }
  if [ -n "$img" ] && [ "$(running_image)" != "$img" ]; then
    start_cmd "release-ctl.sh up" ctl up
  else
    docker start "$SHELL_CT" >/dev/null 2>&1
  fi
}

# Health: the probe answers AND the kernel's status.json says ready, with
# every service resumed, for a boot after SINCE. 0 healthy, 1 failed or out
# of budget (HEALTH_REASON says why).
HEALTH_REASON=""
wait_healthy() {
  local since="$1" started now verdict code gone=0
  started=$(date +%s)
  while :; do
    verdict=$(act health --since "$since"); code=$?
    if [ "$code" = 0 ] && ping_ok; then return 0; fi
    if [ "$code" = 1 ]; then HEALTH_REASON=$(printf '%s' "$verdict" | field failed); return 1; fi
    if shell_running; then gone=0; else gone=$(( gone + 1 )); fi
    if [ "$gone" -ge 6 ]; then HEALTH_REASON="$SHELL_CT is not running"; return 1; fi
    now=$(date +%s)
    if [ $(( now - started )) -ge "$BUDGET" ]; then
      HEALTH_REASON="not healthy after \${BUDGET}s; waiting for: $(printf '%s' "$verdict" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write((JSON.parse(s).waiting||[]).join(", ")||"the health probe")}catch{process.stdout.write("the health probe")}})')"
      return 1
    fi
    sleep "$POLL"
  done
}

# D80 Option A (owner decision 2026-12-07), Developer -> Normal only: success only in a verified safe state.
# The kernel restarted every survivor that kept a Developer-layout mount (status.json.developerSurvivors must be
# safe), and no running container binds the host checkout ($WS), read-only or writable: checked here on the
# containers themselves, never on the kernel's word alone. Skipped once the pointer is set aside (the fallback
# to the Developer layout, which binds the checkout by design). This job's own container binds it too: the
# trusted side of a to-normal job is the checkout (activate.mjs, the lock holder, the way back), until the job ends
# and the container goes with it (--rm). It is left out by its exact id; every other container counts.
mounts_gate() {
  [ "$MODE" = "to-normal" ] && [ -f "$DATA/aura/release/pointer.json" ] || return 0
  local dev left
  dev=$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).developerSurvivors;if(!r){process.stdout.write("missing the kernel reported no Developer-layout check");process.exit(0)}const e=r.error?": "+r.error.message+" Fix: "+r.error.hint:"";process.stdout.write(r.state+" restarted "+(r.restarted||[]).length+", stopped "+(r.stopped||[]).length+", failed "+(r.failed||[]).length+e)}catch(x){process.stdout.write("missing status.json unreadable")}' "$DATA/aura/boot/status.json" 2>>"$LOGFILE")
  case "$dev" in
    "safe "*) ;;
    *) step mounts failed "$dev"; HEALTH_REASON="Developer mounts left (kernel: $dev)"; return 1 ;;
  esac
  if ! left=$(rt_containers_binding "$WS" "$(rt_container_id "$OWN_CT")" 2>>"$LOGFILE"); then
    step mounts failed "the container runtime could not list the running containers"
    HEALTH_REASON="Developer mounts unverified: the running containers could not be listed (container runtime refused; see the job log)"
    return 1
  fi
  if [ -n "$left" ]; then
    step mounts failed "still binding the checkout: $left"
    HEALTH_REASON="Developer mounts left: $left still bind the checkout $WS (restart them through the lifecycle: aura restart inst <id>)"
    return 1
  fi
  step mounts done "$dev; no container binds $WS"
  return 0
}

# The lock holder lives as long as this program (heartbeat every 30 s).
LOCKOUT="$(dirname "$LOGFILE")/$ID.lock.out"
release_lock() { if [ -n "\${LOCKPID:-}" ]; then kill "$LOCKPID" 2>/dev/null; wait "$LOCKPID" 2>/dev/null; fi; rm -f "$LOCKOUT" "$SOURCE_NEW"; }
trap release_lock EXIT
step lock running
say checking "taking the activation lock"
node "$ACT" hold-lock --data "$DATA" --job "$ID" --by "system.release.$MODE" > "$LOCKOUT" 2>>"$LOGFILE" &
LOCKPID=$!
for _ in $(seq 1 50); do
  grep -q '"ok": true' "$LOCKOUT" 2>/dev/null && break
  kill -0 "$LOCKPID" 2>/dev/null || break
  sleep 0.2
done
if ! grep -q '"ok": true' "$LOCKOUT" 2>/dev/null; then
  REASON=$(field error < "$LOCKOUT")
  LOCKPID=""
  step lock failed "\${REASON:-the lock holder did not start}"
  fail "\${REASON:-the activation lock could not be taken}"
fi
step lock done "held by $ID"

if [ "$MODE" = "to-normal" ]; then
  [ -n "$INFRA_DIR" ] && trap 'release_lock; rm -rf "$INFRA_DIR"' EXIT
  step build running
  # D117.6/D117.7: the port binding and the PRoot setting of this install, as the checkout's .env records them
  # (os/developer-env.sh records what the running shell has when they are missing, never a default). Read before
  # the build: without them the first Normal start is refused, so nothing is changed.
  if ! { [ -f "$WS/os/developer-env.sh" ] && sh "$WS/os/developer-env.sh" record --dir "$WS" --container "$SHELL_CT" >>"$LOGFILE" 2>&1; }; then
    step build failed "no deployment settings in $WS/.env"
    fail "the port binding and PRoot setting of this install are not recorded in $WS/.env and could not be read from $SHELL_CT (os/developer-env.sh write) — the Developer layout is unchanged"
  fi
  DEPLOY_BIND=$(sed -n 's/^AURA_BIND=//p' "$WS/.env" | tail -1)
  DEPLOY_PROOT=$(sed -n 's/^AURA_PROOT_HOST=//p' "$WS/.env" | tail -1)
  say building "building ${'$'}{HEAD_COMMIT:0:12} as the first release (the checkout keeps running)"
  B=$(node "$BUILDER" build --data-root "$DATA" --data-volume "$VOL" --fetch-from "$WS" --channel main --ref refs/heads/main \
      --expect-commit "$HEAD_COMMIT" --composition "$COMPOSITION" --job "$ID" --held-by "$ID" \
      $([ -n "$INFRA_FILE" ] && printf -- '--infra %s' "$INFRA_FILE") 2>>"$LOGFILE")
  TO=$(printf '%s' "$B" | field id)
  if [ -z "$TO" ]; then step build failed "$(printf '%s' "$B" | field error)"; fail "the first release did not build; the Developer layout is unchanged: $(printf '%s' "$B" | field error)"; fi
  TO_IMAGE=$(node -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).images.shell||"")}catch{}' "$DATA/releases/$TO/release.json")
  setrev toRelease "$TO"
  step build done "$TO"
else
  step build skipped "the release is built already"
  step mounts skipped "not a switch from the Developer layout"
fi

step verify running
if [ "$MODE" = "rollback" ] && [ "$FROM" != "$TO" ]; then
  # 5b owner answer 1: never back past a resolved critical fix; others only when confirmed (a data restore in place switches nothing).
  CHECK=$(act rollback-check --confirm-insecure "$CONFIRM_INSECURE") || { step verify failed "security rule"; fail "$(printf '%s' "$CHECK" | field reason)$(printf '%s' "$CHECK" | field error)"; }
fi
if [ "$MODE" = "release" ]; then
  # D71 on every activation (8.SR M-B): an older release is a rollback for the same rule, re-checked on the trusted side.
  if [ -n "$LINE" ]; then
    # An update in or into a release line: the signed manifests are read again, after the approval and before anything stops.
    CHECK=$(node "$LINES" check --data "$DATA" --trusted "$TRUSTED" --to "$TO" --line "$LINE" 2>>"$LOGFILE") || { step verify failed "release line"; fail "release line $LINE refused: $(printf '%s' "$CHECK" | field message)"; }
  fi
  CHECK=$(act activation-check --to "$TO" --confirm-insecure "$CONFIRM_INSECURE") || { step verify failed "security rule"; fail "$(printf '%s' "$CHECK" | field reason)$(printf '%s' "$CHECK" | field error)"; }
fi
V=$(act verify --id "$TO" --trusted "$TRUSTED") || { step verify failed "$(printf '%s' "$V" | field error)"; fail "release $TO refused: $(printf '%s' "$V" | field error)"; }
if [ "$MODE" = "to-normal" ]; then
  # Where later releases come from (install.sh writes it on a fresh install): the checkout's remote, main. Prepared
  # while the Developer layout still runs, so a full or read-only volume refuses the switch instead of ending in a
  # release without updates; it takes its name once writes are accepted.
  if ! node -e 'const fs=require("fs");const [f,url,rec]=process.argv.slice(1);if(!url)throw new Error("no address");const r=JSON.parse(fs.readFileSync(rec,"utf8"));fs.writeFileSync(f,JSON.stringify({v:1,url,channel:"main",maturity:"",ref:"refs/heads/main",commit:r.commit||"",gitTree:r.gitTree||"",version:r.version||"",signed:false,keyId:"",metaDigest:"",provenance:r.provenance||"upstream-unsigned",mode:"normal",installedAt:new Date().toISOString(),installer:"aura mode normal --convert"},null,2)+"\\n")' \
      "$SOURCE_NEW" "$SOURCE_URL" "$DATA/releases/$TO/release.json" 2>>"$LOGFILE"; then
    step verify failed "the update source could not be recorded"
    fail "the update source of the Normal layout could not be written to the data volume (see the job log): nothing was switched, the Developer layout is unchanged"
  fi
fi
step verify done "$TO: $(printf '%s' "$V" | field provenance)"

step stop running
say building "stopping the kernel (apps keep running and are adopted)"
docker stop -t 15 "$SHELL_CT" >/dev/null 2>&1 || true
if shell_running; then step stop failed "$SHELL_CT still running"; fail "could not stop $SHELL_CT"; fi
step stop done

if [ "$MODE" = "release" ] || [ "$MODE" = "to-normal" ]; then
  step snapshot running
  S=$(act snapshot --from "$FROM" --to "$TO" --job "$ID") || { step snapshot failed "$(printf '%s' "$S" | field error)"; docker start "$SHELL_CT" >/dev/null 2>&1; fail "the data snapshot failed; nothing was switched: $(printf '%s' "$S" | field error)"; }
  SNAP=$(printf '%s' "$S" | field id)
  setrev snapshot "$SNAP"
  step snapshot done "$SNAP"
  step switch running
  if [ "$MODE" = "to-normal" ]; then
    P=$(act adopt-first --to "$TO" --job "$ID" --snapshot "$SNAP") || { step switch failed "$(printf '%s' "$P" | field error)"; act release-hold >/dev/null; docker start "$SHELL_CT" >/dev/null 2>&1; fail "the switch failed; the Developer layout keeps running: $(printf '%s' "$P" | field error)"; }
    # Beside it, then renamed: a full disk or a kill leaves the old mode, never an empty file (a checkout would start in
    # Developer Mode with one).
    if ! { printf 'normal\n' > "$MODE_FILE.new" && mv -fT "$MODE_FILE.new" "$MODE_FILE"; }; then
      step switch failed "the mode could not be recorded"; rm -f "$MODE_FILE.new"; act abandon-first --job "$ID" >/dev/null; act release-hold >/dev/null; docker start "$SHELL_CT" >/dev/null 2>&1; fail "the switch failed; the Developer layout keeps running: the mode could not be recorded in $MODE_FILE (is the disk full?)"
    fi
  else
    P=$(act switch --to "$TO" --job "$ID" --snapshot "$SNAP" \${LINE:+--line "$LINE"}) || { step switch failed "$(printf '%s' "$P" | field error)"; act release-hold >/dev/null; docker start "$SHELL_CT" >/dev/null 2>&1; fail "the switch failed; $FROM keeps running: $(printf '%s' "$P" | field error)"; }
  fi
  step switch done "$FROM → $TO (writes held)"
  step restore skipped "a release activation keeps the data"
else
  step snapshot skipped "a rollback takes no new snapshot"
  if [ "$FROM" = "$TO" ]; then
    # The data restore after an automatic after-writes rollback: the release went back already (Q35).
    step switch skipped "$TO runs already (automatic rollback after writes); the data restore only"
  else
  step switch running
  P=$(act revert --job "$ID") || { step switch failed "$(printf '%s' "$P" | field error)"; docker start "$SHELL_CT" >/dev/null 2>&1; fail "the rollback switch failed: $(printf '%s' "$P" | field error)"; }
  step switch done "$FROM → $TO"
  fi
  # A rollback never boots held: this also ends an abandoned activation's hold.
  act release-hold >/dev/null
  if [ -n "$RESTORE_SNAPSHOT" ]; then
    step restore running
    R=$(act restore --snapshot "$RESTORE_SNAPSHOT") || { step restore failed "$(printf '%s' "$R" | field error)"; fail "the data restore failed (the pointer is on $TO; nothing was deleted): $(printf '%s' "$R" | field error)"; }
    step restore done "$RESTORE_SNAPSHOT (the replaced data is kept in the snapshot dir)"
  else
    step restore skipped "data kept (the owner did not choose a restore)"
  fi
  step accept skipped "a rollback does not hold writes"
  step rollback skipped "nothing to roll back to"
fi

step start running
SINCE=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
OLD_LIMITS=$(limits_of)
STARTED=""
if start_shell "$TO_IMAGE" "$TO"; then
  STARTED=1
  step start done "$(running_image)"
  step health running
  say verifying "waiting for $TO to become healthy (budget \${BUDGET}s)"
else
  step start failed "$HEALTH_REASON"
  step health skipped "the master container did not start"
fi
if [ -n "$STARTED" ] && wait_healthy "$SINCE" && { step health done "kernel ready, services resumed"; deploy_gate && mounts_gate; }; then
  if [ "$MODE" = "rollback" ]; then
    step complete done "rolled back to $TO"
    say done "rolled back to $TO"
    exit 0
  fi
  step accept running
  if A=$(act accept --job "$ID" --trusted "$TRUSTED" --url "$SHELL_URL"); then
    step accept done "via $(printf '%s' "$A" | field via)"
    # The update source prepared before the switch; it replaces a record of the Developer install, whose address may be an old one.
    if [ "$MODE" = "to-normal" ] && ! mv -fT "$SOURCE_NEW" "$DATA/aura/release/source.json" 2>>"$LOGFILE"; then
      setrev sourceError "aura/release/source.json could not be written"
      say verifying "WARNING: the update source ($SOURCE_URL) could not be recorded in aura/release/source.json: the release runs, but gets no updates until it is (see the job log)"
    fi
    if [ "$MODE" = "release" ]; then
      # 6B.B: old releases, their images and snapshots go under THIS job's lock (current + previous kept).
      G=$(node "$BUILDER" gc --data-root "$DATA" --data-volume "$VOL" --held-by "$ID" 2>>"$LOGFILE") \
        && say verifying "gc: $(printf '%s' "$G" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j.summary||((j.removed||[]).length?"removed "+j.removed.join(", "):"nothing to remove"))}catch{process.stdout.write("done")}})')" \
        || say verifying "gc failed (the release is active; old releases stay until the next gc): $(printf '%s' "$G" | field error)"
    fi
    step rollback skipped "not needed"
    step complete done "release $TO active"
    say done "release $TO is active and accepting writes"
    exit 0
  fi
  HEALTH_REASON="accept-writes refused: $(printf '%s' "$A" | field error)"
  step accept failed "$HEALTH_REASON"
elif [ -n "$STARTED" ]; then
  case "$HEALTH_REASON" in "the access policy is not enforced"*|"resource limits changed"*|"Developer mounts "*) ;; *) step health failed "$HEALTH_REASON" ;; esac
fi

if [ "$MODE" = "rollback" ]; then
  fail "the rollback to $TO did not become healthy: $HEALTH_REASON (manual attention: release-ctl.sh on the host)"
fi
# Automatic rollback, before writes were accepted: release AND data (Q35).
step rollback running
setrev error "$HEALTH_REASON"
say rolling-back "$TO failed before accepting writes ($HEALTH_REASON) — restoring $FROM and its data"
docker stop -t 15 "$SHELL_CT" >/dev/null 2>&1 || true
if [ "$MODE" = "to-normal" ]; then
  act abandon-first --job "$ID" >/dev/null || { step rollback failed "pointer not set aside"; fail "the fallback to the Developer layout could not set the first pointer aside (manual attention)"; }
  # The mode file comes back with the snapshot below, as it was recorded before the switch. Until then it says normal:
  # Developer Mode is for the owner to turn on, never for a failed switch.
else
  act revert --job "$ID" >/dev/null || { step rollback failed "pointer revert failed"; fail "the automatic rollback could not switch back (manual attention: release-ctl.sh rollback)"; }
fi
act restore --snapshot "$SNAP" >/dev/null || { step rollback failed "snapshot restore failed"; fail "the automatic rollback could not restore the data snapshot $SNAP (the pointer is on $FROM; manual attention)"; }
act release-hold >/dev/null
SINCE=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
FAILED_REASON="$HEALTH_REASON"
if start_shell "$FROM_IMAGE" "$FROM" && wait_healthy "$SINCE" && deploy_gate; then
  step rollback done "$FROM restored with its data ($SNAP)"
  # A rolled-back job never reports its process as done (D80 owner 2026-12-08: a failed transition cannot
  # report Normal mode; the phase says rolled-back, and no step may claim the switch complete).
  step complete failed "rolled back — $TO failed before accepting writes ($FAILED_REASON); $FROM and its data are back"
  say rolled-back "$TO failed before accepting writes ($FAILED_REASON); $FROM and its data are back"
  exit 1
fi
step rollback failed "$FROM did not come back either: $HEALTH_REASON"
step complete failed "finished — neither release is healthy"
say failed "neither $TO nor $FROM became healthy — manual attention needed (release-ctl.sh on the host)"
exit 1
`;
}
