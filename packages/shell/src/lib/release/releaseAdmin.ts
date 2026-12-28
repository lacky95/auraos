/**
 * `/api/admin/release/**` (Phase 6 stream U): the owner's side of locked
 * releases on a Normal-mode install. The file work is the running release's
 * own os/release/activate.mjs (the trusted side, also run by the detached
 * updater); the switch itself is core SelfUpdater modes `release` and
 * `rollback`, after the planned-restart drain (lib/plannedRestart.ts).
 *
 *   GET    /api/admin/release                 current / previous release, channel, provenance, the
 *                                             held state (abandoned or verifying), snapshots, last jobs
 *   POST   /api/admin/release/build           build a release from the update channel (one click)
 *   GET    /api/admin/release/lines           the release lines (releaseUpdate.ts)
 *   POST   /api/admin/release/update          `aura update` (releaseUpdate.ts)
 *   POST   /api/admin/release/activate        { releaseId, when?, confirmInsecure? } preflight, the approval
 *                                             `system.release.activate` on the release binding (forced),
 *                                             then drain → updater `release`
 *   POST   /api/admin/release/rollback        { restoreData?, confirmInsecure? } `fresh`; the data
 *                                             restore is its own explicit choice (Q35); never past a
 *                                             resolved critical fix (5b answer 1, D95 §14)
 *   POST   /api/admin/release/accept-writes   the updater's operator ticket (or the owner, `fresh`, when
 *                                             an activation was abandoned before it accepted writes)
 *   GET    /api/admin/release/jobs/<id>       a build or activation job checklist
 *
 * Developer Mode (live): 409 `developer-mode` with the workflow: the
 * Developer update is Settings → About (fast-forward only, SelfUpdater `update`).
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as core from '@aura/core';
import type { APIContext } from 'astro';
import type { CallerPrincipal } from '../access/identify.ts';
import { auditOwner, ownerAction, type AdminRequest, type OwnerActor } from '../approvals/admin.ts';
import { json } from '../approvals/service.ts';
import { failureResponse } from '../appResponse.ts';
import { hostCommand } from '../hostCommand.ts';
import { isDeveloperMode } from '../systemMode.ts';
import { TERMINAL_APP_ID } from '../../../server/session-hosts.mjs';

export type RouteCtx = Pick<APIContext, 'request' | 'cookies'> & { clientAddress?: string };

/** The audit actions of a release (AdminAudit `release.*`). */
export const RELEASE_AUDIT = {
  build: 'release.build',
  update: 'release.update',
  activate: 'release.activate',
  activated: 'release.activated',
  rolledBack: 'release.rolled-back',
  rollback: 'release.rollback',
  rollbackInsecure: 'release.rollback-insecure',
  activateInsecure: 'release.activate-insecure',
  activationFailed: 'release.activation-failed',
  acceptedByOwner: 'release.accepted-by-owner',
} as const;

export const DEVELOPER_MODE_RELEASE = 'Developer Mode runs /workspace, not a release: update in '
  + 'Settings → About, which fast-forwards the checkout and rebuilds (the owner manages git).';

/**
 * AuraOS ran as a release and was started from its checkout again: the pointer stays on the data volume, but nothing here
 * runs from it. The updater runs in this shell's own image, which has no os/release-ctl.sh: a switch would stop AuraOS.
 */
export const backOnCheckout = (): string => 'AuraOS runs from its checkout again, not from a release: releases, release lines and system patches do not apply. '
  + `Turn Developer Mode on (Settings → System, or on the host: ${hostCommand('aura mode developer')}), then update in Settings → About.`;

/** The parts of os/release/activate.mjs the shell uses (one implementation, D36). */
export interface ActivationModule {
  status(dataRoot: string): ReleaseStatusView;
  preflight(dataRoot: string, o: { id: string; trustedTree: string; channel: string; confirmInsecure?: string }): {
    blockers: Array<{ code: string; message: string; advisories?: string[] }>;
    warnings: Array<{ code: string; message: string }>;
    record: ReleaseRecordView | null;
    meta: { advisories?: string[]; severity?: string; securityUpdate?: boolean; notes?: string } | null;
    binding: core.ReleaseActivationBinding | null;
    /** D71 on activation (8.SR M-B): an older release is a rollback for the security rule. */
    security: { allowed: boolean; critical: boolean; advisories: string[]; reason: string | null; downgrade: boolean } | null;
  };
  sameBinding(a: unknown, b: unknown): boolean;
  rollbackTarget(dataRoot: string): { from: string; to: string };
  /** After an automatic after-writes rollback (release-entry.sh's guard): its activation snapshot, restored in place (Q35). */
  afterWritesRestore?(dataRoot: string): { from: string; to: string; snapshot: string; createdAt: string; jobId: string; restoreOnly: true } | null;
  rollbackSecurity(dataRoot: string, o: { from: string; to: string; confirmInsecure?: string }): {
    allowed: boolean; needsConfirmation: boolean; critical: boolean; advisories: string[]; reason: string | null;
  };
  readRelease(dataRoot: string, id: string): ReleaseRecordView | null;
  releaseHold(dataRoot: string): boolean;
  readWritesHeld(dataRoot: string): core.WritesHeldMarker | null;
  changedApps(from: ReleaseRecordView | null, to: ReleaseRecordView | null): string[];
  /** R-2 K1, the key-set audit (absent on releases before it): the events to record, then the record to write. */
  keyAuditPlan?(dataRoot: string, o: { trustedTree: string | null; releaseId: string | null }): { events: Array<{ action: string; detail: Record<string, unknown> }>; record: unknown; planId?: string };
  writeKeyAuditRecord?(dataRoot: string, record: unknown): void;
}

export interface ReleaseRecordView {
  id: string; version: string | null; commit: string; channel: 'signed' | 'main'; provenance: string;
  composition: 'desktop' | 'server'; auraContract: number | null; images?: { shell?: string };
  meta?: { signed?: boolean; securityUpdate?: boolean; severity?: string };
  components?: { source?: Array<{ name: string; kind: string; tree?: string }> };
}

export interface ReleaseStatusView {
  pointer: { current: string; previous: string | null; switchedAt: string; jobId: string } | null;
  current: Record<string, unknown> | null;
  previous: Record<string, unknown> | null;
  releases: unknown[];
  writesHeld: core.WritesHeldMarker | null;
  snapshots: Array<{ id: string; fromRelease: string; toRelease: string; jobId: string; createdAt: string; files: number }>;
  lock: unknown;
}

/** What os/release/lines.mjs answers (its `list`, `plan` and `check`), and the refusal. */
export interface ReleaseLineView {
  line: string; type: 'default' | 'release'; state: string | null; latest: string | null; qualification: 'candidate' | 'release' | null; tag: string | null;
  originLine: string | null; successor: string | null; latestCandidate: string | null; latestRelease: string | null; notAnnounced: string | null;
  installed: boolean; installedVersion: string | null; update: 'available' | 'none' | 'switch' | 'refused' | null; updateVersion: string | null;
  reason: { code: string; message: string } | null;
}
export interface ReleaseLineTarget {
  line: string; from: string | null; state: string; successor: string | null; version: string; tag: string; qualification: string | null; upToDate: boolean;
  manifests: Array<{ line: string; serial: number; commit: string }>;
  commit?: string; tree?: string; securityUpdate?: boolean; severity?: string | null; advisories?: string[];
}
export type ReleaseLinesAnswer =
  | { ok: true; source: string | null; readAt: string | null; installed: { line: string | null; saved: boolean; version: string | null; signed: boolean; releaseId: string | null }; lines: ReleaseLineView[]; target?: ReleaseLineTarget }
  | { ok: false; code: string; message: string };

/** The running `aura update` (process state; the build and the switch have their own job records). */
export interface UpdateRun { state: 'building' | 'switching' | 'stopped'; job: string; version: string; line: string; message: string | null }
export const updateState: { run: UpdateRun | null } = { run: null };

type Updater = Pick<core.SelfUpdater, 'isRunning' | 'readJob' | 'startBuild'>;

export interface ReleaseAdminDeps {
  dataDir: string;
  developerMode(): boolean;
  /** The running release's os/release/activate.mjs (or the checkout's in Developer Mode). */
  activation(): Promise<ActivationModule>;
  /** The running release's tree: its keys and activation code are the trusted side. */
  trustedTree(): string | null;
  /** A release pointer is on the data volume, but this shell runs from a checkout (`backOnCheckout`). Absent: no. */
  leftRelease?(): boolean;
  updater(): Updater;
  /** D64 `update-channel` and `security-update-policy`. */
  channel(): Promise<'signed' | 'main'>;
  securityPolicy(): Promise<'follow-signed' | 'hold'>;
  authenticate(request: Request): Promise<CallerPrincipal | Response>;
  ownerAction(ctx: RouteCtx, req: AdminRequest): Promise<OwnerActor | Response>;
  audit(actor: OwnerActor | null, action: string, opts: { target?: string; outcome?: 'ok' | 'denied' | 'failed'; detail?: Record<string, unknown> }): Promise<void>;
  /** A system audit row that THROWS when it is not written (the key-set audit advances its record only after it). Optional: absent = no key-set audit. */
  recordAudit?(action: string, opts: { target?: string; detail?: Record<string, unknown> }): Promise<void>;
  /** The drain + the detached updater (lib/plannedRestart.ts). */
  plannedRestart(opts: {
    mode: 'release' | 'rollback' | 'to-normal'; releaseId?: string; when?: 'now' | 'next-start'; restoreData?: boolean; confirmInsecure?: string;
    composition?: 'desktop' | 'server'; infra?: { file: string; dir: string }; line?: string;
  }): Promise<{ ok: true; job: unknown } | { ok: false; error: string }>;
  /** Installed apps whose `auraContract` major the target release does not support (listed, never blocking: G refuses them at start). */
  incompatibleApps(auraContract: number | null): string[];
  /** The kernel: writes accepted. */
  acceptWrites(): void;
  /** Step 11: changed system apps onto the new release (M's updateInstance; D35 for the Terminal). */
  switchSystemApps(appIds: string[], when: 'now' | 'next-start'): Promise<void>;
  /** The services the kernel switched onto this release at boot, before the health step (core releaseSwitchedServices): step 11 skips them. */
  switchedAtBoot?(): string[];
  notify(title: string, text: string): Promise<void>;
  /**
   * D80: the source check of Developer -> Normal (core toNormalSource: clean, HEAD == refs/heads/main), the same
   * the updater's startToNormal runs: the convert asks for no approval the updater would then refuse.
   */
  convertSource(): { ok: true; head: string; sourceUrl?: string } | { ok: false; reason: string };
  /** D94: the build's infrastructure inputs (core releaseBuildInfra); null without a config. Optional: absent = none. */
  buildInfra?(runId: string): Promise<{ file: string; dir: string } | null>;
  /**
   * os/release/lines.mjs of the running release, in its own process (git and the network never block the shell).
   * `infra`: the file of `buildInfra`, for the fetch of the source.
   */
  releaseLines?(o: { url: string; plan?: boolean; line?: string; infra?: string } | { stored: true } | { check: string; line: string }): Promise<ReleaseLinesAnswer>;
  /** Tests: how often a followed build job is read. */
  pollMs?: number;
  /** How a started switch is followed until it settles; absent = every 5 s for up to 4 h (a first release build is slow). */
  follow?: { pollMs?: number; maxPolls?: number };
}

const readJson = <T>(f: string): T | null => { try { return JSON.parse(readFileSync(f, 'utf8')) as T; } catch { return null; } };

export function developer(deps: ReleaseAdminDeps): Response | null {
  if (!deps.developerMode()) return null;
  return json({ error: 'developer-mode', message: DEVELOPER_MODE_RELEASE }, 409);
}

export function trusted(deps: ReleaseAdminDeps): string | Response {
  const t = deps.trustedTree();
  if (!t && deps.leftRelease?.()) return json({ error: 'no-release', message: backOnCheckout() }, 409);
  return t ?? json({ error: 'no-release', message: 'This install does not run from a release (no pointer): releases need the Normal layout (install.sh).' }, 409);
}

/** A held state with no job behind it: the last activation died before it accepted writes. */
export function heldState(deps: Pick<ReleaseAdminDeps, 'updater'>, marker: core.WritesHeldMarker | null): { marker: core.WritesHeldMarker; abandoned: boolean } | null {
  if (!marker) return null;
  return { marker, abandoned: !deps.updater().isRunning() };
}

// ── the key-set audit (owner R-2 K1) ────────────────────────────────────────

/** Thrown (strict callers) when a trust-set change could not be audited: the build or activation is refused. */
export class KeyAuditError extends Error {}

let keyAuditChain: Promise<unknown> = Promise.resolve();
/** After a failed audit the non-strict callers (status reads) wait this long: no row per poll while the record cannot be written. */
const KEY_AUDIT_BACKOFF_MS = 60_000;
let keyAuditFailedAt = 0;
/** A non-strict caller (boot, status read, rollback) waits at most this long: a hung audit store never blocks the recovery path. */
const KEY_AUDIT_TIMEOUT_MS = 5_000;
/** Tests: forget a previous failure (the back-off is process state). */
export function resetKeyAuditBackoff(): void { keyAuditFailedAt = 0; }

/**
 * Every change of the release trust set is audited (os/release/activate.mjs keyAuditPlan): a release that
 * brings other os/release-keys (release.keys-changed), a change of aura/release/trusted-keys by the host
 * command or by hand (release.trusted-keys), the first set found (release.keys-baseline). Runs at boot, on
 * a status read, and before a build or an activation uses the set (strict there: an unaudited change is
 * not used; the record advances only after the rows are written, so a failure re-audits, never loses one).
 * Serialized: two concurrent callers never audit the same change twice. A failure part-way can repeat a row at
 * the retry (same `plan` id in its detail, derived from the input state by keyAuditPlan: a duplicate, never a gap).
 * A non-strict caller gives up after `timeoutMs` (the audit itself goes on in the chain; strict callers wait for it).
 * Not atomic with its use: a host change between this audit and the build's own read of the set is audited at
 * the next call (accepted for Alpha).
 * Returns the number of rows written.
 */
export async function auditKeySet(deps: ReleaseAdminDeps, { strict = false, timeoutMs = KEY_AUDIT_TIMEOUT_MS }: { strict?: boolean; timeoutMs?: number } = {}): Promise<number> {
  if (!deps.recordAudit) return 0;
  // Checked before queueing too: behind a hung audit, a status poll in the back-off returns at once.
  if (!strict && keyAuditFailedAt && Date.now() - keyAuditFailedAt < KEY_AUDIT_BACKOFF_MS) return 0;
  const run = async (): Promise<number> => {
    if (!deps.recordAudit) return 0;
    if (!strict && keyAuditFailedAt && Date.now() - keyAuditFailedAt < KEY_AUDIT_BACKOFF_MS) return 0;
    const act = await deps.activation();
    if (!act.keyAuditPlan || !act.writeKeyAuditRecord) return 0;
    const tree = deps.trustedTree();
    const releaseId = tree ? act.status(deps.dataDir).pointer?.current ?? null : null;
    const plan = act.keyAuditPlan(deps.dataDir, { trustedTree: tree, releaseId });
    // The input-derived id (stable across a retry); an older module without it: the plan's timestamp.
    const planId = plan.planId ?? (plan.record as { at?: string } | null)?.at ?? null;
    for (const e of plan.events) await deps.recordAudit(e.action, { target: 'system', detail: { ...e.detail, plan: planId } });
    if (plan.record) act.writeKeyAuditRecord(deps.dataDir, plan.record);
    keyAuditFailedAt = 0;
    return plan.events.length;
  };
  const p = keyAuditChain.then(run, run);
  keyAuditChain = p.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bounded = strict ? p : Promise.race([p, new Promise<never>((_, reject) => {
    // Not unref'd: it is always cleared in `finally`, and an awaited caller needs it to fire.
    timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
  })]);
  try { return await bounded; } catch (err) {
    keyAuditFailedAt = Date.now();
    if (strict) throw new KeyAuditError(`the release key set could not be audited: ${(err as Error).message}`);
    console.warn(`[release] key-set audit failed: ${(err as Error).message}`);
    return 0;
  } finally { if (timer) clearTimeout(timer); }
}

/** The strict audit before a build/activation, as a refusal response (null = audited, go on). */
export async function keyAuditRefusal(deps: ReleaseAdminDeps): Promise<Response | null> {
  try { await auditKeySet(deps, { strict: true }); return null; } catch (err) {
    // The cause (the audit store's error text) goes to the log only, never into the answer.
    console.warn(`[release] key-set audit refused: ${(err as Error).message}`);
    return json({ ok: false, error: 'key-audit-failed', message: 'The release key set could not be audited. Nothing was built or switched: a change of the release keys is used only after it is audited.' }, 503);
  }
}

// ── GET ─────────────────────────────────────────────────────────────────────

export async function getStatus(deps: ReleaseAdminDeps): Promise<Response> {
  const updater = deps.updater();
  const lastJob = updater.readJob();
  if (deps.developerMode() && !deps.trustedTree()) {
    return json({ mode: 'developer', message: DEVELOPER_MODE_RELEASE, job: lastJob });
  }
  await auditKeySet(deps);
  const act = await deps.activation();
  const st = act.status(deps.dataDir);
  // No `pointer`, `current` or `previous`: none of them runs. A hold stays shown, `aura release accept` ends it.
  if (deps.leftRelease?.()) return json({ mode: 'normal', message: backOnCheckout(), releases: st.releases, held: heldState(deps, st.writesHeld), running: updater.isRunning(), job: lastJob });
  const source = readJson<{ url?: string; channel?: string; maturity?: string }>(core.releasePaths.dataLayout().source);
  return json({
    mode: deps.developerMode() ? 'developer' : 'normal',
    channel: await deps.channel(),
    securityPolicy: await deps.securityPolicy(),
    // A hand-written file may hold a user and token: never in the status.
    source: source ? { url: source.url ? core.shownRemote(source.url) : null, channel: source.channel ?? null, maturity: source.maturity ?? null } : null,
    ...st,
    held: heldState(deps, st.writesHeld),
    running: updater.isRunning(),
    job: lastJob,
    update: updateState.run,
  });
}

/** Where releases come from (install.sh wrote it), or null. */
export const releaseSource = (): string | null => readJson<{ url?: string }>(core.releasePaths.dataLayout().source)?.url ?? null;

/** The builder's own job record. */
export const getJobRecord = (id: string): Record<string, unknown> | null => readJson(core.releasePaths.dataLayout().job(id));

export function getJob(deps: ReleaseAdminDeps, id: string): Response {
  if (!core.releasePaths.JOB_ID_RE.test(id)) return json({ error: 'invalid-job-id' }, 400);
  const build = readJson<Record<string, unknown>>(core.releasePaths.dataLayout().job(id));
  const job = build ?? deps.updater().readJob(id);
  return job ? json({ job }) : json({ error: 'not-found' }, 404);
}

// ── build ───────────────────────────────────────────────────────────────────

export async function postBuild(ctx: RouteCtx, deps: ReleaseAdminDeps, body: { ref?: unknown; maturity?: unknown }): Promise<Response> {
  const dev = developer(deps); if (dev) return dev;
  const t = trusted(deps); if (t instanceof Response) return t;
  if (body.ref !== undefined && typeof body.ref !== 'string') return json({ error: 'invalid-ref' }, 400);
  if (body.maturity !== undefined && !['alpha', 'beta', 'stable'].includes(body.maturity as string)) return json({ error: 'invalid-maturity' }, 400);
  const source = readJson<{ url?: string }>(core.releasePaths.dataLayout().source);
  if (!source?.url) return json({ error: 'no-source', message: 'No release source recorded (aura/release/source.json, written by install.sh).' }, 409);
  const act = await deps.activation();
  const cur = act.status(deps.dataDir).pointer?.current;
  const curRec = cur ? act.readRelease(deps.dataDir, cur) : null;
  const channel = await deps.channel();
  const ref = body.ref as string | undefined;
  const maturity = body.maturity as string | undefined;
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.change', level: 'session',
    payload: { op: 'release.build', channel, ref: ref ?? null, maturity: maturity ?? null },
    title: `Build an AuraOS release${ref ? ` (${ref})` : ''} from the ${channel} channel`,
    details: [
      channel === 'signed' ? 'Only a signed release is built; the signature is checked before anything of it runs.' : 'The main channel is unsigned: the release is shown as unsigned.',
      'The running release keeps running; activating the built release is a separate step.',
    ],
  });
  if (actor instanceof Response) return actor;
  // R-2 K1: the build verifies with the trust set: any change of it is audited first.
  const unaudited = await keyAuditRefusal(deps);
  if (unaudited) { await deps.audit(actor, RELEASE_AUDIT.build, { target: 'system', outcome: 'failed', detail: { channel, ref: ref ?? null, reason: 'key-audit-failed' } }); return unaudited; }
  // D94: the build's proxy, CA, mirrors and credentials (secret files removed when the build ends).
  let infra: { file: string; dir: string } | null = null;
  try { infra = (await deps.buildInfra?.(`build-${Date.now()}`)) ?? null; }
  catch (err) {
    // Names refs and paths only (core infra/propagate.ts), never a value.
    const code = (err as { code?: string }).code ?? 'infra-inputs';
    await deps.audit(actor, RELEASE_AUDIT.build, { target: 'system', outcome: 'failed', detail: { channel, ref: ref ?? null, reason: code } });
    return failureResponse(ctx, err, { status: 409, error: 'build-refused', what: 'the infrastructure inputs of the build' });
  }
  const r = deps.updater().startBuild({ fetchFrom: source.url, channel, ...(ref ? { ref } : {}), ...(maturity ? { maturity } : {}), composition: curRec?.composition ?? 'desktop', infra });
  if (!r.ok && infra) rmSync(infra.dir, { recursive: true, force: true });
  await deps.audit(actor, RELEASE_AUDIT.build, { target: 'system', outcome: r.ok ? 'ok' : 'failed', detail: { channel, ref: ref ?? null, ...(r.ok ? { job: r.jobId } : { reason: r.reason }) } });
  return r.ok ? json({ ok: true, job: r.jobId }, 202) : json({ ok: false, error: 'build-refused', message: r.reason }, 409);
}

// ── activate ────────────────────────────────────────────────────────────────

export async function postActivate(ctx: RouteCtx, deps: ReleaseAdminDeps, body: { releaseId?: unknown; when?: unknown; confirmInsecure?: unknown }): Promise<Response> {
  const dev = developer(deps); if (dev) return dev;
  const t = trusted(deps); if (t instanceof Response) return t;
  if (typeof body.releaseId !== 'string' || !core.releasePaths.RELEASE_ID_RE.test(body.releaseId)) return json({ error: 'invalid-release-id' }, 400);
  const releaseId = body.releaseId;
  const when = body.when === 'now' ? 'now' : 'next-start';
  // R-2 K1: the preflight and the updater verify with the trust set: any change of it is audited first.
  const unaudited = await keyAuditRefusal(deps);
  if (unaudited) return unaudited;
  const act = await deps.activation();
  const channel = await deps.channel();
  // D71 (8.SR M-B): activating an older release is a rollback for the security rule: critical never,
  // otherwise only with the advisories named; the approval binds them and the audit records them.
  const confirmInsecure = typeof body.confirmInsecure === 'string' && body.confirmInsecure ? body.confirmInsecure : undefined;
  const pre = act.preflight(deps.dataDir, { id: releaseId, trustedTree: t, channel, ...(confirmInsecure ? { confirmInsecure } : {}) });
  const insecure = pre.blockers.find((b) => b.code === 'downgrade-past-critical-fix' || b.code === 'downgrade-insecure');
  if (insecure) {
    return json({ ok: false, error: insecure.code, message: insecure.message, advisories: insecure.advisories ?? [], blockers: pre.blockers,
      ...(insecure.code === 'downgrade-insecure' ? { confirm: 'send confirmInsecure with the advisories, comma-separated' } : {}) }, 409);
  }
  const brings = pre.security?.downgrade && pre.security.advisories.length ? pre.security.advisories : [];
  if (pre.blockers.length || !pre.record || !pre.binding) {
    return json({ ok: false, error: pre.blockers[0]?.code ?? 'refused', message: pre.blockers.map((b) => b.message).join('; '), blockers: pre.blockers }, 409);
  }
  const rec = pre.record;
  const incompatible = deps.incompatibleApps(rec.auraContract);
  const security = rec.meta?.securityUpdate === true && rec.meta.signed === true;
  const policy = await deps.securityPolicy();
  const terminal = TERMINAL_APP_ID;
  const details = [
    `Release ${rec.version ?? 'main'} (${rec.commit.slice(0, 12)}), ${rec.provenance === 'upstream-signed' ? 'signed upstream release' : rec.provenance === 'upstream-unsigned' ? 'unsigned (main channel)' : 'locally modified, not a signed release'}`,
    ...(security ? [`Signed security update${pre.meta?.severity ? ` (${pre.meta.severity})` : ''}${pre.meta?.advisories?.length ? `: ${pre.meta.advisories.join(', ')}` : ''}${policy === 'hold' ? ' — your policy treats it like any other update' : ''}`] : []),
    'AuraOS restarts on the new release; changes are held until it is healthy, and a failure before that rolls back automatically, data included.',
    ...pre.warnings.map((w) => w.message),
  ];
  const actor = await deps.ownerAction(ctx, {
    action: 'system.release.activate' as AdminRequest['action'],
    payload: { ...pre.binding, when, ...(brings.length ? { confirmInsecure: confirmInsecure ?? null } : {}) },
    // Phase 4 level for upstream releases (one click); anything locally modified needs the password (Phase 7 raises patches),
    // and so does bringing back a fixed vulnerability (like a rollback past one).
    level: rec.provenance === 'locally-modified' || brings.length ? 'fresh' : 'session',
    title: `Activate AuraOS ${rec.version ?? rec.id}`,
    details,
    highRisk: [
      ...(when === 'now' ? [{ item: `Active Terminal sessions end (${terminal})`, why: 'you chose to switch them now (D35)', added: true }] : []),
      ...(incompatible.length ? [{ item: `Apps that will not start on this release: ${incompatible.join(', ')}`, why: 'their auraContract major is newer than the release supports', added: true }] : []),
      ...(brings.length ? [{ item: `Brings back fixed vulnerabilities: ${brings.join(', ')}`, why: 'an older release than the current one, which a newer signed security update fixed', added: true }] : []),
      ...(rec.provenance !== 'upstream-signed' ? [{ item: 'Not a maintainer-signed release', why: rec.provenance === 'upstream-unsigned' ? 'the main channel is unsigned' : 'it contains local modifications', added: true }] : []),
    ],
  });
  if (actor instanceof Response) return actor;
  // Recomputed after the approval: the approved release is the one switched to (any difference refuses).
  const again = act.preflight(deps.dataDir, { id: releaseId, trustedTree: t, channel, ...(confirmInsecure ? { confirmInsecure } : {}) });
  if (again.blockers.length || !act.sameBinding(again.binding, pre.binding)) {
    await deps.audit(actor, RELEASE_AUDIT.activationFailed, { target: 'system', outcome: 'failed', detail: { releaseId, step: 'binding', reason: again.blockers[0]?.message ?? 'the release changed after the approval' } });
    return json({ ok: false, error: 'binding-moved', message: again.blockers[0]?.message ?? 'The release changed after the approval: approve it again.' }, 409);
  }
  const res = await deps.plannedRestart({ mode: 'release', releaseId, when, ...(brings.length && confirmInsecure ? { confirmInsecure } : {}) });
  await deps.audit(actor, brings.length ? RELEASE_AUDIT.activateInsecure : RELEASE_AUDIT.activate, {
    target: 'system', outcome: res.ok ? 'ok' : 'failed',
    detail: { releaseId, when, binding: pre.binding, securityUpdate: security, ...(brings.length ? { advisories: brings } : {}), ...(res.ok ? {} : { reason: res.error }) },
  });
  return res.ok ? json({ ok: true, job: res.job, releaseId, when }, 202) : json({ ok: false, error: 'activation-refused', message: res.error }, 409);
}

// ── rollback ────────────────────────────────────────────────────────────────

/** `aura release rollback --restore-data` after an automatic after-writes rollback: the data restore alone (fresh, Q35). */
async function restoreAfterWrites(ctx: RouteCtx, deps: ReleaseAdminDeps, r: { from: string; snapshot: string; createdAt: string; jobId: string }): Promise<Response> {
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.change', level: 'fresh',
    payload: { op: 'release.rollback', from: r.from, to: r.from, restoreData: true, snapshot: r.snapshot, confirmInsecure: null },
    title: `Restore the data snapshot from ${r.createdAt}`,
    details: [
      `${r.from} already runs again (automatic rollback ${r.jobId}, data kept). This restores the data snapshot taken before the update: every change since ${r.createdAt} is lost (kept aside in the snapshot directory).`,
    ],
    highRisk: [{ item: `Data since ${r.createdAt} is lost`, why: 'you chose to restore the data snapshot (Q35)', added: true }],
  });
  if (actor instanceof Response) return actor;
  const res = await deps.plannedRestart({ mode: 'rollback', restoreData: true });
  await deps.audit(actor, RELEASE_AUDIT.rollback, {
    target: 'system', outcome: res.ok ? 'ok' : 'failed',
    detail: { from: r.from, to: r.from, restoreData: true, snapshot: r.snapshot, afterWrites: r.jobId, ...(res.ok ? {} : { reason: res.error }) },
  });
  return res.ok ? json({ ok: true, job: res.job, from: r.from, to: r.from, restoreData: true }, 202) : json({ ok: false, error: 'rollback-refused', message: res.error }, 409);
}

export async function postRollback(ctx: RouteCtx, deps: ReleaseAdminDeps, body: { restoreData?: unknown; confirmInsecure?: unknown }): Promise<Response> {
  const dev = developer(deps); if (dev) return dev;
  const t = trusted(deps); if (t instanceof Response) return t;
  // R-2 K1: not strict here: a rollback is the recovery path and must work while the audit store is down.
  await auditKeySet(deps);
  const act = await deps.activation();
  let target: { from: string; to: string };
  // After an automatic rollback after writes (the release already went back, data kept), the owner's remaining choice
  // is the data restore of that activation's snapshot, in place (Q35): never a snapshot across two updates.
  const restoreOnly = body.restoreData === true ? act.afterWritesRestore?.(deps.dataDir) ?? null : null;
  if (restoreOnly) return restoreAfterWrites(ctx, deps, restoreOnly);
  try { target = act.rollbackTarget(deps.dataDir); } catch (e) {
    const code = (e as { code?: string }).code ?? 'no-previous';
    const message = code === 'no-release' ? 'This install does not run from a release.'
      : code === 'previous-missing' ? 'The previous release is not on disk or incomplete: it cannot be rolled back to.'
      : 'There is no previous release to roll back to (a rollback clears it; update to roll forward).';
    return json({ ok: false, error: code, message }, 409);
  }
  const confirmInsecure = typeof body.confirmInsecure === 'string' ? body.confirmInsecure : undefined;
  const sec = act.rollbackSecurity(deps.dataDir, { ...target, ...(confirmInsecure ? { confirmInsecure } : {}) });
  if (sec.critical) return json({ ok: false, error: 'rollback-past-critical-fix', message: sec.reason, advisories: sec.advisories }, 409);
  if (!sec.allowed) return json({ ok: false, error: 'rollback-insecure', message: sec.reason, advisories: sec.advisories, confirm: 'send confirmInsecure with the advisories, comma-separated' }, 409);
  const restoreData = body.restoreData === true;
  const pointer = act.status(deps.dataDir).pointer;
  const snapshot = restoreData ? core.latestSnapshotInto(deps.dataDir, target.from, pointer?.jobId) : null;
  if (restoreData && !snapshot) {
    return json({ ok: false, error: 'no-snapshot', message: `No data snapshot of the switch to ${target.from}: only the release can be rolled back (data kept).` }, 409);
  }
  const snapAt = snapshot ? act.status(deps.dataDir).snapshots.find((s) => s.id === snapshot)?.createdAt ?? null : null;
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.change', level: 'fresh',
    payload: { op: 'release.rollback', from: target.from, to: target.to, restoreData, snapshot, confirmInsecure: confirmInsecure ?? null },
    title: `Roll AuraOS back to ${target.to}`,
    details: [
      `From ${target.from} to ${target.to}; the rolled-back release cannot be rolled back again (no previous).`,
      restoreData ? `The data snapshot from ${snapAt ?? 'the switch'} is restored: every change since then is lost (kept aside in the snapshot directory).` : 'Your data is kept as it is now.',
    ],
    highRisk: [
      ...(restoreData ? [{ item: `Data since ${snapAt ?? 'the switch'} is lost`, why: 'you chose to restore the data snapshot (Q35)', added: true }] : []),
      ...(sec.advisories.length ? [{ item: `Brings back fixed vulnerabilities: ${sec.advisories.join(', ')}`, why: 'a newer signed security update fixed them', added: true }] : []),
    ],
  });
  if (actor instanceof Response) return actor;
  const res = await deps.plannedRestart({ mode: 'rollback', restoreData, ...(confirmInsecure ? { confirmInsecure } : {}) });
  await deps.audit(actor, sec.advisories.length ? RELEASE_AUDIT.rollbackInsecure : RELEASE_AUDIT.rollback, {
    target: 'system', outcome: res.ok ? 'ok' : 'failed',
    detail: { ...target, restoreData, snapshot, ...(sec.advisories.length ? { advisories: sec.advisories } : {}), ...(res.ok ? {} : { reason: res.error }) },
  });
  return res.ok ? json({ ok: true, job: res.job, ...target, restoreData }, 202) : json({ ok: false, error: 'rollback-refused', message: res.error }, 409);
}

// ── accept writes ───────────────────────────────────────────────────────────

/**
 * Step 10: the updater's operator ticket accepts the writes of the release it
 * verified. The owner may accept only an ABANDONED hold (no job behind it,
 * `fresh`): "roll back (restores data) or accept".
 */
export async function postAcceptWrites(ctx: RouteCtx, deps: ReleaseAdminDeps, body: { jobId?: unknown }): Promise<Response> {
  const principal = await deps.authenticate(ctx.request);
  if (principal instanceof Response) return principal;
  const act = await deps.activation();
  const marker = act.readWritesHeld(deps.dataDir);
  let actor: OwnerActor | null = null;
  if (principal.kind === 'operator') {
    if (marker?.jobId && typeof body.jobId === 'string' && body.jobId !== marker.jobId) {
      return json({ ok: false, error: 'not-this-job', message: `the held release belongs to job ${marker.jobId}` }, 409);
    }
    actor = { by: core.operatorAttribution(), detail: {} };
  } else {
    const held = heldState(deps, marker);
    if (!held?.abandoned) {
      return json({ ok: false, error: 'operator-only', message: 'Writes are accepted by the updater once the release is healthy; the owner decides only after an activation was abandoned.' }, 403);
    }
    const a = await deps.ownerAction(ctx, {
      action: 'admin.change', level: 'fresh', payload: { op: 'release.accept-writes', jobId: marker?.jobId ?? null, to: marker?.to ?? null },
      title: `Keep release ${marker?.to ?? 'the running release'} and accept changes`,
      details: ['The last activation stopped before AuraOS checked the new release. Accept keeps it (and every change from now on); roll back instead to restore the release and data from before the switch.'],
    });
    if (a instanceof Response) return a;
    actor = a;
  }
  act.releaseHold(deps.dataDir);
  deps.acceptWrites();
  const ptr = act.status(deps.dataDir).pointer;
  const cur = ptr?.current ? act.readRelease(deps.dataDir, ptr.current) : null;
  const prev = ptr?.previous ? act.readRelease(deps.dataDir, ptr.previous) : null;
  await deps.audit(actor, principal.kind === 'operator' ? RELEASE_AUDIT.activated : RELEASE_AUDIT.acceptedByOwner, {
    target: 'system', detail: { release: ptr?.current ?? null, previous: ptr?.previous ?? null, jobId: marker?.jobId ?? null, snapshot: marker?.snapshot ?? null },
  });
  // Step 11 (owner question h): changed system apps get onUpdate (M); the Terminal and
  // keepRunningOnBuild apps only when the owner chose `now` (D35). Detached: the updater waits for nobody.
  const job = marker?.jobId ? deps.updater().readJob(marker.jobId) : null;
  // Changed services ran this release's code at boot already (the health step waited for them): not restarted again.
  const atBoot = new Set(deps.switchedAtBoot?.() ?? []);
  // Developer -> Normal: a first release has no previous one, so every app would count as changed. The boot restarted each
  // workload with a Developer-layout mount from the release already, and the updater accepts only once none is left (D80).
  // The owner accepts an abandoned hold, which nobody checked: there the apps are restarted.
  const apps = marker?.from === 'developer' && principal.kind === 'operator' ? [] : act.changedApps(prev, cur).filter((id) => !atBoot.has(id));
  if (apps.length) void deps.switchSystemApps(apps, job?.when === 'now' ? 'now' : 'next-start').catch((err) => console.warn(`[release] switching system apps failed: ${(err as Error).message}`));
  return json({ ok: true, release: ptr?.current ?? null, acceptingWritesAt: new Date().toISOString(), switchedApps: apps, switchedAtBoot: [...atBoot] });
}

// ── Developer → Normal (the mode-switch recreate) ───────────────────────────

/**
 * `PUT /api/admin/system-mode { mode: 'normal', convert: true }`: the owner converts this install to the
 * Normal layout (plan §5 L, owner question f). The clean HEAD of /workspace becomes the first release; the
 * updater (`to-normal`) recreates aura-shell from it and falls back to the Developer layout with the data
 * if it is not healthy. Never automatic (owner answer d: live stays Developer): the password, every time.
 * The way back starts on the host (no checkout inside a release): `docker compose up -d` in the checkout (D12).
 * The recorded mode stays normal then: only the owner turns Developer Mode on, as the second step.
 */
/** The updater's own precondition of the convert (core toNormalSource), checked before the approval (the updater checks again under its lock). */
function convertSourceRefused(source: ReturnType<ReleaseAdminDeps['convertSource']>, shownHead: string): Response | null {
  if (!source.ok) return json({ ok: false, error: 'convert-refused', message: source.reason }, 409);
  if (source.head === shownHead) return null;
  return json({ ok: false, error: 'convert-refused', message: `/workspace moved while the switch was prepared (HEAD ${source.head.slice(0, 12)}, shown ${shownHead.slice(0, 12)}): switch again.` }, 409);
}

/** `restartNotice` (D80 Option A): what the switch restarts, listed in the confirmation (lib/modeSwitchNotice.ts). */
export async function postConvert(ctx: RouteCtx, deps: ReleaseAdminDeps, tree: { clean: boolean; head: string | null }, composition: 'desktop' | 'server', restartNotice: string[] = []): Promise<Response> {
  if (deps.trustedTree()) return json({ ok: false, error: 'already-normal', message: 'This install already runs from a release (the Normal layout).' }, 409);
  // The first release can be adopted only once (activate.mjs `pointer-exists`): said before the tree is cleaned or a password asked.
  if (deps.leftRelease?.()) {
    return json({ ok: false, error: 'convert-refused', message: 'This installation was converted once and runs from its checkout again. The record of that release is still in the data volume, and this version can not convert a second time. '
      + `Keep running AuraOS from the checkout: with Developer Mode on (Settings → System, or on the host: ${hostCommand('aura mode developer')}), Settings → About updates it.` }, 409);
  }
  if (!tree.clean || !tree.head) {
    return json({ ok: false, error: 'tree-not-clean', message: 'The first release is built from a clean /workspace only: make the tree clean first (aura mode shows what differs).' }, 409);
  }
  const source = deps.convertSource();
  const refused = convertSourceRefused(source, tree.head);
  if (refused) return refused;
  const unaudited = await keyAuditRefusal(deps);
  if (unaudited) return unaudited;
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.change', level: 'fresh',
    payload: { op: 'system-mode.convert', head: tree.head, composition },
    title: 'Convert AuraOS to the Normal layout',
    details: [
      `Builds ${tree.head.slice(0, 12)} (the clean checkout) as the first locked release, then restarts AuraOS from it: no /workspace bind, system code read-only.`,
      'Your data, users and apps stay. Changes are held until the release is healthy; if it does not come up, AuraOS goes back to the Developer layout with its data.',
      `Going back to Developer Mode later takes two steps: docker compose up -d in the checkout on the host, then Developer Mode on (Settings → System, or on the host: ${hostCommand('aura mode developer')}).`,
      ...(source.ok && source.sourceUrl ? [`Updates come from ${source.sourceUrl} afterwards (from the checkout's git remote).`] : []),
      ...restartNotice,
    ],
    highRisk: [{ item: 'Developer Mode ends: /workspace is no longer what runs', why: 'the Normal layout runs the locked release only (D1, D4)', added: true }],
  });
  if (actor instanceof Response) return actor;
  let infra: { file: string; dir: string } | null = null;
  try { infra = (await deps.buildInfra?.(`to-normal-${Date.now()}`)) ?? null; }
  catch (err) { return failureResponse(ctx, err, { status: 409, error: 'convert-refused', what: 'the infrastructure inputs of the build' }); }
  const res = await deps.plannedRestart({ mode: 'to-normal', composition, ...(infra ? { infra } : {}) });
  if (!res.ok && infra) rmSync(infra.dir, { recursive: true, force: true });
  // The first release is built while this shell runs: a build or check that fails never restarts it, so no boot would report it soon.
  if (res.ok) followReleaseJob(deps, (res.job as { id?: string } | null)?.id, { maxPolls: 2880, ...deps.follow });
  await deps.audit(actor, 'system-mode.convert', { target: 'system', outcome: res.ok ? 'ok' : 'failed', detail: { head: tree.head, composition, ...(res.ok ? {} : { reason: res.error }) } });
  return res.ok ? json({ ok: true, job: res.job, head: tree.head, restartNotice }, 202) : json({ ok: false, error: 'convert-refused', message: res.error }, 409);
}

// ── the boot report ─────────────────────────────────────────────────────────

/**
 * At boot (a server hook): a finished release job is audited and announced
 * once (`reported`), and a hold with no job behind it is announced as
 * abandoned: the owner chooses "roll back (restores data) or accept".
 */
export async function reportReleaseJobs(deps: ReleaseAdminDeps, opts: { pollMs?: number; maxPolls?: number } = {}): Promise<void> {
  // R-2 K1: a release switch (or a host key change while the shell was down) is audited at boot.
  await auditKeySet(deps);
  // The release script finishes a job only AFTER the release it starts is healthy (an automatic rollback before
  // writes: `say rolled-back` follows wait_healthy), i.e. after this boot hook ran: such a job is still in flight
  // here, so it is reported once it settles (bounded poll, detached), not at the next boot.
  const latest = deps.updater().readJob()?.id;
  if ((await reportFinishedJob(deps, latest)) === 'in-flight') followReleaseJob(deps, latest, opts);
  const act = await deps.activation().catch(() => null);
  const held = heldState(deps, act ? act.readWritesHeld(deps.dataDir) : null);
  if (held?.abandoned) {
    await deps.notify('A release activation was interrupted',
      `AuraOS runs ${held.marker.to ?? 'the new release'} with changes held: the activation stopped before it was checked. In Settings → About, roll back (restores the release and data from before the switch) or accept it.`);
  }
}

/** Reports this release job once it settles, also when another one started meanwhile (bounded poll, detached; it ends with this shell, and the next boot reports then). */
function followReleaseJob(deps: ReleaseAdminDeps, id: string | undefined, { pollMs = 5000, maxPolls = 240 }: { pollMs?: number; maxPolls?: number } = {}): void {
  let n = 0;
  const tick = (): void => {
    const t = setTimeout(() => {
      void reportFinishedJob(deps, id).then((r) => { if (r === 'in-flight' && ++n < maxPolls) tick(); }, () => {});
    }, pollMs);
    (t as { unref?: () => void }).unref?.();
  };
  tick();
}

/** Jobs this process reports or has reported: the boot's follower and a switch's may see the same one. */
const reporting = new Set<string>();

/** Audits and announces a release job (without `id` the latest) once it finished; `in-flight` while its release script still runs. */
async function reportFinishedJob(deps: ReleaseAdminDeps, id?: string): Promise<'reported' | 'in-flight' | 'none'> {
  const updater = deps.updater();
  const job = updater.readJob(id);
  const ours = job && (job.mode === 'release' || job.mode === 'rollback' || job.mode === 'to-normal');
  if (ours && !job.finishedAt && !['done', 'failed', 'rolled-back'].includes(job.phase)) return 'in-flight';
  if (ours && job.finishedAt && !job.reported) {
    const file = join(deps.dataDir, 'aura', 'update', `${job.id}.json`);
    if (reporting.has(file)) return 'reported';
    reporting.add(file);
    const failed = job.phase !== 'done';
    const aw = job as typeof job & { afterWrites?: boolean; held?: boolean; dataRestoreOffer?: { snapshot: string; createdAt: string; command: string } | null };
    if (aw.afterWrites) {
      // release-entry.sh's crash-loop guard after writes were accepted (owner 2026-12-14): the release only, data kept.
      const offer = aw.dataRestoreOffer ? ` To restore the data snapshot from ${aw.dataRestoreOffer.createdAt} (changes since then are lost): ${aw.dataRestoreOffer.command}.` : '';
      await deps.audit(null, job.phase === 'rolled-back' ? RELEASE_AUDIT.rolledBack : RELEASE_AUDIT.activationFailed, {
        target: 'system', outcome: 'failed',
        detail: { jobId: job.id, from: job.fromRelease, to: job.toRelease, reason: job.error ?? null, automatic: true, afterWrites: true, held: aw.held === true, snapshot: job.snapshot ?? null },
      });
      await deps.notify(job.phase === 'rolled-back' ? 'Release rolled back, data kept' : 'Release held: owner recovery needed',
        job.phase === 'rolled-back'
          ? `${job.fromRelease} kept crashing after it accepted changes, so AuraOS went back to ${job.toRelease}. Your data was kept.${offer}`
          : `${job.fromRelease} kept crashing after it accepted changes and could not safely go back to ${job.toRelease} (${job.error ?? 'see the update log'}); it was recovered from the host.${offer}`);
    } else if (job.mode === 'to-normal') {
      // Developer -> Normal: the start was audited with the owner's approval (system-mode.convert); this is its outcome.
      if (failed) {
        const back = job.phase === 'rolled-back';
        await deps.audit(null, back ? RELEASE_AUDIT.rolledBack : RELEASE_AUDIT.activationFailed, {
          target: 'system', outcome: 'failed',
          detail: { jobId: job.id, mode: job.mode, from: 'developer', to: job.toRelease ?? null, reason: job.error ?? job.log[job.log.length - 1] ?? null, automatic: true },
        });
        await deps.notify(back ? 'The switch to Normal was undone' : 'The switch to Normal failed',
          back ? `AuraOS runs in the Developer layout again, with its data from before the switch. Reason: ${job.error ?? 'see the update log'}. Fix it, then switch again (Settings → About shows the update log).`
            : job.log[job.log.length - 1] ?? 'See Settings → About for the update log.');
      } else if (job.sourceError) {
        await deps.notify('AuraOS has no update source', `The switch to Normal is done, but ${job.sourceError}: this installation gets no updates until that file is there. The address is in the update log (Settings → About).`);
      }
    } else if (job.phase === 'rolled-back') {
      await deps.audit(null, RELEASE_AUDIT.rolledBack, { target: 'system', outcome: 'failed', detail: { jobId: job.id, from: job.fromRelease, to: job.toRelease, reason: job.error ?? null, automatic: true } });
      await deps.notify('Release update rolled back', `${job.toRelease} did not become healthy (${job.error ?? 'see the update log'}). ${job.fromRelease} and its data are back.`);
    } else if (failed) {
      await deps.audit(null, RELEASE_AUDIT.activationFailed, { target: 'system', outcome: 'failed', detail: { jobId: job.id, mode: job.mode, reason: job.error ?? null } });
      await deps.notify(job.mode === 'rollback' ? 'Release rollback failed' : 'Release activation failed', job.log[job.log.length - 1] ?? 'See Settings → About for the update log.');
    }
    try {
      const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      writeFileSync(file, JSON.stringify({ ...stored, reported: new Date().toISOString() }, null, 2));
    } catch { /* best effort */ }
    return 'reported';
  }
  return 'none';
}

// ── the 7b seam: ReleaseActivator ───────────────────────────────────────────

/**
 * Release activation for Phase 7b's system patches (`systemPatches.ts`
 * `ReleaseActivator`). The approval is the caller's (`system.patch.activate`
 * binds the release); this starts the same drain + updater `release` job. The
 * shell restarts during it, so the promise cannot carry the final outcome:
 * it resolves `{ ok: true, jobId }` once the job runs; the outcome is the job
 * (`phase` done / rolled-back / failed) and the audit the boot report writes.
 */
export interface ReleaseActivation {
  activate(input: { releaseId: string; jobId?: string; endsSessions: string[]; when: 'now' | 'next-start' }): Promise<{ ok: boolean; rolledBack?: boolean; reason?: string; jobId?: string; pending?: boolean }>;
}

export function releaseActivator(deps: ReleaseAdminDeps): ReleaseActivation {
  return {
    async activate({ releaseId, when }) {
      if (deps.developerMode()) return { ok: false, reason: DEVELOPER_MODE_RELEASE };
      const t = deps.trustedTree();
      if (!t) return { ok: false, reason: 'this install does not run from a release' };
      const unaudited = await keyAuditRefusal(deps);
      if (unaudited) return { ok: false, reason: ((await unaudited.json()) as { message: string }).message };
      const act = await deps.activation();
      const pre = act.preflight(deps.dataDir, { id: releaseId, trustedTree: t, channel: await deps.channel() });
      // A system-patch release is locally modified by design: the channel rule is the base release's (7b binds it).
      const blockers = pre.blockers.filter((b) => b.code !== 'channel-downgrade');
      if (blockers.length) return { ok: false, reason: blockers.map((b) => b.message).join('; ') };
      const res = await deps.plannedRestart({ mode: 'release', releaseId, when });
      if (!res.ok) return { ok: false, reason: res.error };
      return { ok: true, pending: true, jobId: (res.job as { id?: string } | null)?.id };
    },
  };
}

// ── live dependencies ───────────────────────────────────────────────────────

const ACTIVATE_MODULE = 'os/release/activate.mjs';
const LINES_MODULE = 'os/release/lines.mjs';

/** Runs lines.mjs: its JSON answer whatever its exit code; anything else is one generic refusal (the cause goes to the log). */
export function runLines(tree: string, dataDir: string, o: Parameters<NonNullable<ReleaseAdminDeps['releaseLines']>>[0]): Promise<ReleaseLinesAnswer> {
  const args = [join(tree, LINES_MODULE), 'check' in o ? 'check' : 'plan' in o && o.plan ? 'plan' : 'list', '--data', dataDir, '--trusted', tree,
    ...('check' in o ? ['--to', o.check] : 'url' in o ? ['--url', o.url] : ['--stored']), ...('line' in o && o.line ? ['--line', o.line] : []), ...('infra' in o && o.infra ? ['--infra', o.infra] : [])];
  return new Promise((resolve) => {
    execFile(process.execPath, args, { timeout: 150_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      try { resolve(JSON.parse(stdout) as ReleaseLinesAnswer); } catch {
        console.warn(`[release] lines.mjs gave no answer: ${stderr || err?.message}`);
        resolve({ ok: false, code: 'lines-failed', message: 'The release lines could not be read.' });
      }
    });
  });
}

export function liveReleaseDeps(): ReleaseAdminDeps {
  const dataDir = process.env['AURA_DATA_DIR'] ?? '/data';
  const L = core.releasePaths.dataLayout();
  const trustedTree = (): string | null => {
    // Where this shell runs decides the layout: the pointer stays behind when the checkout is started again.
    if (!core.runningRelease()) return null;
    const p = readJson<{ current?: string }>(L.pointer);
    if (!p?.current || !core.releasePaths.RELEASE_ID_RE.test(p.current)) return null;
    const dir = L.release(p.current);
    return existsSync(join(dir, '.complete')) ? dir : null;
  };
  const policyValue = async (id: string, fallback: string): Promise<string> => {
    try {
      const store = core.getAuthServices().securityPolicy;
      if (!store) return fallback;
      return String(core.securityPolicyValue(await store.get(), id));
    } catch { return fallback; }
  };
  return {
    dataDir,
    buildInfra: (runId) => core.releaseBuildInfra({ runId, dataDir }),
    developerMode: isDeveloperMode,
    releaseLines: async (o) => runLines(trustedTree()!, dataDir, o),
    activation: async () => {
      const base = trustedTree() ?? process.env['AURA_WORKSPACE_DIR'] ?? '/workspace';
      return await import(/* @vite-ignore */ pathToFileURL(join(base, ACTIVATE_MODULE)).href) as ActivationModule;
    },
    trustedTree,
    leftRelease: () => !core.runningRelease() && existsSync(L.pointer),
    updater: () => new core.SelfUpdater(dataDir),
    convertSource: () => core.toNormalSource(),
    // @security-control update-channel
    channel: async () => ((await policyValue(core.UPDATE_CHANNEL, 'signed')) === 'main' ? 'main' : 'signed'),
    // @security-control security-update-policy
    securityPolicy: async () => ((await policyValue(core.SECURITY_UPDATE_POLICY, 'follow-signed')) === 'hold' ? 'hold' : 'follow-signed'),
    authenticate: async (request) => (await import('../auth.ts')).authenticate(request),
    ownerAction: (ctx, req) => ownerAction(ctx, req),
    audit: (actor, action, opts) => auditOwner(actor, action, opts),
    recordAudit: async (action, opts) => { await core.getAuthServices().audit.record({ by: { kind: 'system' }, action, ...opts }); },
    plannedRestart: async (opts) => (await import('../plannedRestart.js')).plannedRestart(opts),
    incompatibleApps: (auraContract) => {
      if (auraContract === null) return [];
      try {
        return core.getAppManager().getManifests()
          .filter((m) => typeof m.auraContract === 'number' && Math.floor(m.auraContract) > auraContract)
          .map((m) => m.id);
      } catch { return []; }
    },
    acceptWrites: () => core.getSystem()?.acceptWrites(),
    switchSystemApps: async (appIds, when) => {
      const out = await (await import('../appBuilds.js')).switchSystemAppsToRelease(appIds, when);
      console.log(`[release] system apps on the new release: ${out.map((o) => `${o.appId}${o.restarted ? ' restarted' : o.restartNote ? ` (${o.restartNote})` : ''}`).join(', ')}`);
    },
    switchedAtBoot: () => { try { return core.getAppManager().lifecycle.releaseSwitchedServices?.() ?? []; } catch { return []; } },
    notify: async (title, text) => {
      try {
        await core.getNotificationService().create(
          { type: 'simple', title, text } as Parameters<ReturnType<typeof core.getNotificationService>['create']>[0], core.SYSTEM_CALLER);
      } catch { console.warn(`[release] ${title}: ${text}`); }
    },
  };
}
