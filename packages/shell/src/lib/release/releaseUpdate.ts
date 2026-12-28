/**
 * `aura update` (release lines, owner decision 2026-12-28): the newest version the release line of this Normal-mode
 * install announces, or an explicit switch to another line. The lines, their signed manifests and the choice are
 * os/release/lines.mjs (one resolver, run from the running release's tree); build and switch are the existing ones.
 *
 *   GET  /api/admin/release/lines            every line: reads the source over the network into a throwaway
 *                                            repository and changes nothing; `?stored=1`: what the last build fetched
 *   POST /api/admin/release/update { line? } one approval for the exact version, commit and line, then build → switch
 *
 * The approval comes first; the build is bound to the approved tag and commit, and before the switch the preflight and
 * the line rules run again (here, and in the updater's script). What the approval did not name (local changes, apps
 * that will not start) stops there: the built release is kept, and `aura release activate <id>` asks with all of it.
 */
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import * as core from '@aura/core';
import type { AdminRequest, OwnerActor } from '../approvals/admin.ts';
import { json } from '../approvals/service.ts';
import { errorResponse, failureResponse } from '../appResponse.ts';
import {
  developer, getJobRecord, keyAuditRefusal, RELEASE_AUDIT, releaseSource, trusted, updateState,
  type ReleaseAdminDeps, type ReleaseLinesAnswer, type RouteCtx,
} from './releaseAdmin.ts';

/** Codes of lines.mjs that are the source's, not the caller's. */
const UNREACHABLE = 'source-unreachable';

function refused(a: { code: string; message: string }): Response {
  return errorResponse(a.code === UNREACHABLE ? 503 : 409, { error: a.code, message: a.message });
}

/** The channel, the source and the trusted tree every line question needs, or the refusal. */
async function lineContext(deps: ReleaseAdminDeps): Promise<{ url: string } | Response> {
  const dev = developer(deps); if (dev) return dev;
  const t = trusted(deps); if (t instanceof Response) return t;
  if ((await deps.channel()) !== 'signed') {
    return errorResponse(409, { error: 'line-channel', message: 'Release lines exist only in the signed channel; this installation follows the main channel (security option update-channel).', hint: 'aura release build' });
  }
  const url = releaseSource();
  if (!url) return errorResponse(409, { error: 'no-source', message: 'No release source recorded (aura/release/source.json, written by install.sh).' });
  return { url };
}

/**
 * Asks the source over the network with the build's infrastructure inputs (D94: proxy, git mirror, credentials, client
 * certificates). They are files of their own run dir, which is removed again; inputs that can't be prepared refuse.
 */
async function askSource(ctx: Pick<RouteCtx, 'request'>, deps: ReleaseAdminDeps, o: { url: string; plan?: boolean; line?: string }): Promise<ReleaseLinesAnswer | Response> {
  let infra: { file: string; dir: string } | null = null;
  try {
    // Its own name for each question: two at once never share (or remove) a run dir.
    infra = (await deps.buildInfra?.(`${core.LINES_RUN_PREFIX}${Date.now()}-${randomUUID().slice(0, 8)}`)) ?? null;
  } catch (err) {
    return failureResponse(ctx, err, { status: 409, error: 'infra-inputs', what: 'the infrastructure inputs for reading the release source' });
  }
  try { return await deps.releaseLines!({ ...o, ...(infra ? { infra: infra.file } : {}) }); }
  finally { if (infra) rmSync(infra.dir, { recursive: true, force: true }); }
}

export async function getLines(ctx: Pick<RouteCtx, 'request'>, deps: ReleaseAdminDeps, o: { stored?: boolean } = {}): Promise<Response> {
  const c = await lineContext(deps); if (c instanceof Response) return c;
  const a = o.stored ? await deps.releaseLines!({ stored: true }) : await askSource(ctx, deps, { url: c.url });
  if (a instanceof Response) return a;
  return a.ok ? json({ ...a, ok: undefined }) : refused(a);
}

export async function postUpdate(ctx: RouteCtx, deps: ReleaseAdminDeps, body: { line?: unknown }): Promise<Response> {
  const c = await lineContext(deps); if (c instanceof Response) return c;
  if (body.line !== undefined && (typeof body.line !== 'string' || (body.line !== 'main' && !core.releasePaths.LINE_NAME_RE.test(body.line)))) {
    return errorResponse(400, { error: 'invalid-line', message: 'A release line is main or rc<number>.' });
  }
  const choice = body.line as string | undefined;
  const act = await deps.activation();
  const st = act.status(deps.dataDir);
  if (deps.updater().isRunning() || updateState.run?.state === 'building') return errorResponse(409, { error: 'activation-busy', message: 'An update or release job is already running (aura release status).' });
  if (st.writesHeld) return errorResponse(409, { error: 'writes-held', message: 'The last activation never accepted writes: roll back or accept it first (aura release status).' });
  // The plan verifies with the trust set: any change of it is audited first (as the build and the activation do).
  const unaudited = await keyAuditRefusal(deps);
  if (unaudited) return unaudited;
  const a = await askSource(ctx, deps, { url: c.url, plan: true, ...(choice ? { line: choice } : {}) });
  if (a instanceof Response) return a;
  if (!a.ok) return refused(a);
  const t = a.target!;
  const from = a.installed.version;
  if (t.upToDate) return json({ ok: true, upToDate: true, line: t.line, version: from, state: t.state, successor: t.successor, ...(t.state === 'eol' ? { finalVersion: t.version } : {}) });

  const switching = t.line !== t.from;
  const local = st.pointer?.current ? act.readRelease(deps.dataDir, st.pointer.current)?.provenance === 'locally-modified' : false;
  const level = switching || local ? 'fresh' : 'session';
  const actor = await deps.ownerAction(ctx, {
    action: 'system.release.activate' as AdminRequest['action'], level,
    payload: { op: 'release.update', version: t.version, commit: t.commit, tree: t.tree, line: t.line, fromLine: t.from, manifests: t.manifests, from: st.pointer?.current ?? null },
    title: switching ? `Switch AuraOS to release line ${t.line} (${t.version})` : `Update AuraOS to ${t.version}`,
    details: [
      `${from ?? 'the running release'} → ${t.version} (${t.commit!.slice(0, 12)}), signed upstream ${t.qualification}, release line ${t.line}${t.state ? ` (${t.state})` : ''}`,
      ...(t.state === 'eol' ? [`Release line ${t.line} has ended: ${t.version} is its final version.`] : []),
      ...(t.securityUpdate ? [`Signed security update${t.severity ? ` (${t.severity})` : ''}${t.advisories?.length ? `: ${t.advisories.join(', ')}` : ''}`] : []),
      'The release is built first; then AuraOS restarts on it. Changes are held until it is healthy, and a failure before that rolls back automatically, data and release line included.',
      ...(local ? ['Your system patches are applied to the new version.'] : []),
    ],
    highRisk: switching ? [{ item: `Later updates follow ${t.line}${t.from ? ` instead of ${t.from}` : ' (this installation follows no release line yet)'}`, why: 'you chose another release line', added: true }] : [],
  });
  if (actor instanceof Response) return actor;
  const detail = { version: t.version, commit: t.commit, line: t.line, fromLine: t.from };

  let infra: { file: string; dir: string } | null = null;
  // `build-`, as postBuild: the detached build outlives this shell, and a boot removes an unheld `update-` run at once.
  try { infra = (await deps.buildInfra?.(`build-${Date.now()}`)) ?? null; }
  catch (err) {
    await deps.audit(actor, RELEASE_AUDIT.update, { target: 'system', outcome: 'failed', detail: { ...detail, reason: (err as { code?: string }).code ?? 'infra-inputs' } });
    return failureResponse(ctx, err, { status: 409, error: 'build-refused', what: 'the infrastructure inputs of the build' });
  }
  const composition = (st.pointer?.current && act.readRelease(deps.dataDir, st.pointer.current)?.composition) || 'desktop';
  const r = deps.updater().startBuild({ fetchFrom: c.url, channel: 'signed', ref: t.tag, line: choice === 'main' ? 'main' : t.line, expectCommit: t.commit!, composition, infra });
  if (!r.ok && infra) rmSync(infra.dir, { recursive: true, force: true });
  await deps.audit(actor, RELEASE_AUDIT.update, { target: 'system', outcome: r.ok ? 'ok' : 'failed', detail: { ...detail, ...(r.ok ? { job: r.jobId } : { reason: r.reason }) } });
  if (!r.ok) return errorResponse(409, { error: 'build-refused', message: r.reason });
  updateState.run = { state: 'building', job: r.jobId, version: t.version, line: t.line, message: null };
  void follow(deps, actor, { ...t, commit: t.commit!, job: r.jobId, level });
  return json({ ok: true, upToDate: false, job: r.jobId, version: t.version, line: t.line, fromLine: t.from, state: t.state, successor: t.successor }, 202);
}

/** Waits for the build, then switches; anything that stops it is said (status, audit, notification) and changes nothing. */
async function follow(deps: ReleaseAdminDeps, actor: OwnerActor, t: { version: string; commit: string; line: string; job: string; level: 'session' | 'fresh' }): Promise<void> {
  let releaseId: string | null = null;
  try {
    releaseId = await builtRelease(deps, t.job);
    await switchTo(deps, actor, { ...t, releaseId });
    updateState.run = { state: 'switching', job: t.job, version: t.version, line: t.line, message: null };
  } catch (err) {
    const known = err instanceof Stopped;
    if (!known) console.warn(`[release] update to ${t.version} stopped: ${(err as Error).message}`);
    const message = `${known ? (err as Error).message : 'The update stopped because of an internal error (see the shell log).'}${releaseId ? ` The built release is kept: aura release activate ${releaseId}` : ''}`;
    updateState.run = { state: 'stopped', job: t.job, version: t.version, line: t.line, message };
    await deps.audit(actor, RELEASE_AUDIT.activationFailed, { target: 'system', outcome: 'failed', detail: { step: 'update', version: t.version, line: t.line, job: t.job, releaseId, reason: message } }).catch(() => undefined);
    await deps.notify(`The update to AuraOS ${t.version} stopped`, message).catch(() => undefined);
  }
}

class Stopped extends Error {}

/** A build that hangs is ended by its own step limits; this only bounds the wait for a job that vanished. */
const MAX_WAIT_MS = 6 * 60 * 60_000;

async function builtRelease(deps: ReleaseAdminDeps, job: string): Promise<string> {
  const poll = deps.pollMs ?? 3_000;
  for (let waited = 0; waited < MAX_WAIT_MS; waited += poll) {
    const j = getJobRecord(job) as { phase?: string; error?: string; result?: { id?: string } } | null;
    if (j?.phase === 'done' && j.result?.id) return j.result.id;
    if (j?.phase === 'failed') throw new Stopped(`The build failed: ${j.error ?? 'see aura release job'} (job ${job}). Nothing was switched.`);
    await new Promise((r) => { (setTimeout(r, poll) as { unref?: () => void }).unref?.(); });
  }
  throw new Stopped(`The build did not finish (job ${job}). Nothing was switched.`);
}

async function switchTo(deps: ReleaseAdminDeps, actor: OwnerActor, t: { version: string; commit: string; line: string; releaseId: string; level: 'session' | 'fresh' }): Promise<void> {
  const tree = deps.trustedTree();
  if (!tree) throw new Stopped('This install does not run from a release any more.');
  const act = await deps.activation();
  const channel = await deps.channel();
  const pre = act.preflight(deps.dataDir, { id: t.releaseId, trustedTree: tree, channel });
  if (pre.blockers.length || !pre.record) throw new Stopped(pre.blockers.map((b) => b.message).join('; ') || 'The built release has no record.');
  if (pre.record.version !== t.version || pre.record.commit !== t.commit || pre.record.meta?.signed !== true) throw new Stopped('The built release is not the approved version and commit.');
  if (pre.record.provenance !== 'upstream-signed' && t.level !== 'fresh') throw new Stopped('The built release contains local modifications, which your approval did not name.');
  const apps = deps.incompatibleApps(pre.record.auraContract);
  if (apps.length) throw new Stopped(`These apps will not start on this version, which your approval did not name: ${apps.join(', ')}.`);
  const line = await deps.releaseLines!({ check: t.releaseId, line: t.line });
  if (!line.ok) throw new Stopped(`Release line ${t.line}: ${line.message}`);
  const res = await deps.plannedRestart({ mode: 'release', releaseId: t.releaseId, when: 'next-start', line: t.line });
  await deps.audit(actor, RELEASE_AUDIT.activate, {
    target: 'system', outcome: res.ok ? 'ok' : 'failed',
    detail: { releaseId: t.releaseId, when: 'next-start', line: t.line, binding: pre.binding, warnings: pre.warnings.map((w) => w.message), ...(res.ok ? {} : { reason: res.error }) },
  });
  if (!res.ok) throw new Stopped(res.error);
}


