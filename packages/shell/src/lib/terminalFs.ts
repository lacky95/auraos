/**
 * `POST /api/terminal/sessions/fs?id=<session>` with one filesystem request
 * (core sessions/fsContracts.ts `FsRequest`): the ONE gate of the Terminal
 * filesystem API (D115 G1). Apps, the Terminal's MCP `fs_*` tools, the
 * desktop and the CLI all come through here; there is no side door.
 *
 * The shell only gates; it never opens a path (plan §2 C1). In order:
 *   1. the caller (`terminalCaller`): an invalid credential is 401;
 *   2. the request: shape, sizes and paths (`parseFsRequest`);
 *   3. the grants: `terminal.sessions.list` + the op's `terminal.fs.*`
 *      (`fsPermissionsFor`); the System Terminal needs none (the owner's own
 *      Terminal, as on `/input`), but is never exempt from approvals;
 *   4. the per-caller rate (600 reads / 60 mutations a minute);
 *   5. D69: the instance is the caller's user's Terminal, else "not running";
 *   6. the session is listed by its instance now;
 *   7. the context (`resolveFsContext`, §3.11): `terminal`, `jump` (Stage B:
 *      the one user/app session bound to this Terminal session), or refused
 *      (`context-unsupported`: root, sidecar, nested, a runtime without it;
 *      `context-unknown`: an unbound jump of this Terminal), and
 *      `expectContext` pinned by the caller;
 *   8. a destructive class (§3.2): `aura-fs plan` as the session user →
 *      the bound payload (op, target identity and revision, caller,
 *      session) → the D102 `terminal.fs.change` approval (202 + approvalId;
 *      the retry presents `X-Aura-Approval`). On that retry steps 1–7 ran
 *      again (revalidation 4a/4b), the fresh plan must hash equal to the
 *      approved payload (4c, `mismatch`), and the helper re-checks the facts
 *      itself right before acting (4d, `stale`). One approval = one op;
 *      no caller is exempt in alpha (`directHumanInitiation`, §3.10);
 *   9. the op runs in the Terminal (`/api/sessions/fs`, shell-only there),
 *      or, for `jump`, in the jump session itself (core ExecBridge `fsOp`:
 *      the session broker's `aura-session-enter fs`, as the session's user in
 *      its own mount namespace; a session gone or replaced since the plan is
 *      `context-changed`, and the approval is bound to its session id).
 *
 * Audit (§3.8): every mutation, read and stat per call, list once per
 * (caller, session) an hour; every denial (folded per caller and error).
 * Paths, sizes and outcomes, never contents or content hashes. At most
 * FS_MAX_IN_FLIGHT ops at once (per caller FS_MAX_IN_FLIGHT_PER_CALLER).
 * Answers: D105 (`FS_ERRORS`).
 *
 * Not a filesystem boundary: an app that also holds `terminal.sessions.input`,
 * or any program in the session, can do the same through the shell.
 */
import type { AccessPrincipal, ApprovalDisplay } from '@aura/core';
import {
  FS_DENIED_AUDIT_FOLD_MS, FS_ERRORS, FS_HELPER_ERRORS, FS_LIMITS, FS_RATES, FS_SAMPLED_AUDIT_WINDOW_MS, TERMINAL_FS_APPROVAL_ACTION, TERMINAL_FS_PREREQUISITE,
  destructiveClassOf, directHumanInitiation, fsApprovalPayload, fsApprovalSummary, fsAuditAction, fsPathsOf, fsPermissionsFor,
  isFsErrorCode, isFsMutation, isFsParseError, isFsSampled, parseFsRequest, resolveFsContext,
  type FsApprovalPayload, type FsAuditAction, type FsHelperAnswer, type FsJumpSessionView, type FsPlan, type FsRequest, type FsRequestBinding,
} from '@aura/core';
import { createHash } from 'node:crypto';
import { perCallerLimit } from './terminalScreen.ts';

/** Review F5: ops of one caller at once, and of all callers (each holds up to 8 MiB of answer in this process). */
export const FS_MAX_IN_FLIGHT_PER_CALLER = 4;
export const FS_MAX_IN_FLIGHT = 16;

export const FS_GRANT_HINT =(appId: string, perms: readonly string[]) =>
  `The owner grants it: aura grant notif-perms ${appId} ${[TERMINAL_FS_PREREQUISITE, ...perms].join(' ')}`;

export interface FsAudit {
  action: FsAuditAction;
  caller: string;
  app: string | null;
  instance: string | null;
  session: string | null;
  context: string | null;
  paths: string[];
  bytes?: number;
  entries?: number;
  recursive?: boolean;
  approvalId?: string;
  outcome: 'ok' | 'denied' | 'failed';
  error?: string;
  status: number;
  /** Denials of the same caller and error folded into this entry (FS_DENIED_AUDIT_FOLD_MS). */
  folded?: { count: number; firstAt: number; lastAt: number };
}

/** The approval step (shell lib/approvals/service.ts `approvedOrAsk`), injected for tests. */
export type FsApprove = (principal: AccessPrincipal, request: Request, ask: {
  payload: FsApprovalPayload; display: (requestedBy: string) => ApprovalDisplay;
}) => Promise<Response | null>;

export interface FsRouteDeps {
  caller(request: Request): Promise<{ app: { appId: string; instanceId?: string } | null; key: string } | 'invalid'>;
  /** The verified principal (the approval requester). */
  principal(request: Request): Promise<AccessPrincipal | null>;
  isSystemTerminal(appId: string): Promise<boolean>;
  /** Whether `appId` holds every one of `permissions` (owner grants). */
  holds(appId: string, permissions: readonly string[]): Promise<boolean>;
  sessionInstance(sessionId: string | null): string | null;
  /** D69 (terminalCaller `callerOwnsTerminal`). */
  owns(request: Request, instanceId: string): Promise<boolean>;
  /** The user whose session host the instance is (D69), for the approval binding. */
  instanceUser(instanceId: string): string | null;
  listed(instanceId: string): Promise<string[] | null>;
  /** The open interactive sessions the instance opened through the exec bridge (core ExecBridge `interactiveSessionsOf`). */
  jumpSessions(instanceId: string): FsJumpSessionView[];
  /** POST the helper request to the instance's `/api/sessions/fs?id=`; null when it is not running. */
  execute(instanceId: string, sessionId: string, request: Record<string, unknown>): Promise<FsHelperAnswer | null>;
  /** D115 Stage B: the op in the jump session `jumpSessionId` (core ExecBridge `fsOp`); absent: jumps are refused. */
  executeJump?(jumpSessionId: string, request: Record<string, unknown>, binding: { terminalInstance: string; terminalSession: string }): Promise<FsHelperAnswer>;
  approve: FsApprove;
  audit(entry: FsAudit): Promise<unknown>;
  now?: () => number;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });

/**
 * What an approval binds of the request itself (review F3, F7): a replace's new content (size + sha256 of the
 * decoded bytes, the helper's revision format), a replacing move's destination. Never the content.
 */
export function fsRequestBinding(req: FsRequest): FsRequestBinding {
  if (req.op === 'write' && req.intent === 'replace') {
    const bytes = Buffer.from(req.data, req.encoding === 'base64' ? 'base64' : 'utf8');
    return { content: { bytes: bytes.length, sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}` } };
  }
  if (req.op === 'move' && req.replace) return { to: req.to };
  return {};
}

/** A D105 answer for a closed code. */
function fsError(code: string, message: string, extra: Record<string, unknown> = {}): Response {
  const e = isFsErrorCode(code) ? FS_ERRORS[code] : FS_ERRORS['helper-failed'];
  return json({ ok: false, error: isFsErrorCode(code) ? code : 'helper-failed', category: e.category, message, ...extra }, e.status);
}

/** The helper's error, as a closed code; anything it should not say is `helper-failed` (only its name is logged). */
function helperError(a: Extract<FsHelperAnswer, { ok: false }>): Response {
  if (FS_HELPER_ERRORS.has(a.error) || a.error === 'timeout' || a.error === 'unknown-session'
    || a.error === 'context-changed' || a.error === 'context-unsupported') {
    return fsError(a.error, typeof a.message === 'string' ? a.message.slice(0, 500) : a.error);
  }
  console.warn(`[terminal-fs] helper answered ${String(a.error).slice(0, 40)}`);
  return fsError('helper-failed', 'the filesystem helper failed');
}

export function createFsRoute(deps: FsRouteDeps): (request: Request) => Promise<Response> {
  const now = deps.now ?? Date.now;
  const takeRead = perCallerLimit(FS_RATES.readsPerMinute, now);
  const takeMutation = perCallerLimit(FS_RATES.mutationsPerMinute, now);
  const sampled = new Map<string, number>();
  const inFlight = new Map<string, number>();
  let inFlightAll = 0;
  // M-A: per (caller, error): the window's start, and the denials folded since the one audited at that start.
  const denied = new Map<string, { at: number; count: number; firstAt: number; lastAt: number; entry: FsAudit | null }>();
  const flushDenied = (key: string): Promise<unknown> => {
    const w = denied.get(key);
    denied.delete(key);
    if (!w?.count || !w.entry) return Promise.resolve();
    return deps.audit({ ...w.entry, folded: { count: w.count, firstAt: w.firstAt, lastAt: w.lastAt } }).catch(() => undefined);
  };

  return async (request) => {
    const who = await deps.caller(request);
    if (who === 'invalid') return fsError('caller-invalid', 'the credential did not verify');
    let caller = who.app;
    const systemTerminal = !!caller && await deps.isSystemTerminal(caller.appId);
    if (systemTerminal) caller = null;
    const id = new URL(request.url).searchParams.get('id');
    const instanceId = deps.sessionInstance(id);
    const raw = await request.text().catch(() => '');
    if (Buffer.byteLength(raw) > FS_LIMITS.bodyMaxBytes) return fsError('too-large', `the body is larger than ${FS_LIMITS.bodyMaxBytes} bytes`);
    let body: unknown;
    try { body = JSON.parse(raw); } catch { return fsError('bad-request', 'a JSON body is required'); }
    const req = parseFsRequest(body);
    if (isFsParseError(req)) return fsError(req.error, req.message, req.missing ? { missing: req.missing } : {});

    const base = {
      action: fsAuditAction(req), caller: who.key, app: caller?.appId ?? (systemTerminal ? who.app!.appId : null),
      instance: who.app?.instanceId ?? null, session: instanceId ? id : null, paths: fsPathsOf(req),
      ...(req.op === 'delete' && req.recursive ? { recursive: true } : {}),
    };
    let context: string | null = null;
    const record = (e: Omit<FsAudit, keyof typeof base | 'context'>) => {
      if (isFsSampled(req) && e.outcome === 'ok') {
        const key = `${who.key}|${id}`;
        const last = sampled.get(key);
        if (last !== undefined && now() - last < FS_SAMPLED_AUDIT_WINDOW_MS) return Promise.resolve();
        sampled.set(key, now());
      }
      if (e.outcome === 'denied') {
        const key = `${who.key}|${e.error ?? ''}`;
        const t = now();
        const w = denied.get(key);
        if (w && t - w.at < FS_DENIED_AUDIT_FOLD_MS) {
          if (!w.count) {
            w.firstAt = t;
            setTimeout(() => { void flushDenied(key); }, Math.max(0, w.at + FS_DENIED_AUDIT_FOLD_MS - t)).unref?.();
          }
          w.count++; w.lastAt = t; w.entry = { ...base, context, ...e };
          return Promise.resolve();
        }
        void flushDenied(key);
        denied.set(key, { at: t, count: 0, firstAt: t, lastAt: t, entry: null });
      }
      return deps.audit({ ...base, context, ...e }).catch(() => { /* KV down: the call itself decided */ });
    };

    // M-A: the per-caller rate limit comes first; its refusals are audited folded (one entry per caller and minute).
    // Review F9: the budget is per calling instance (each user's System Terminal its own), not per app id.
    const rateKey = who.app?.instanceId && who.app.instanceId !== who.key ? `${who.key}/${who.app.instanceId}` : who.key;
    const mutation = isFsMutation(req);
    if (!(mutation ? takeMutation : takeRead)(rateKey)) {
      await record({ outcome: 'denied', error: 'rate-limited', status: 429 });
      return fsError('rate-limited', `at most ${mutation ? FS_RATES.mutationsPerMinute : FS_RATES.readsPerMinute} ${mutation ? 'changes' : 'reads'} a minute`);
    }
    // Review F5: at most FS_MAX_IN_FLIGHT_PER_CALLER of one caller's ops and FS_MAX_IN_FLIGHT of all at once.
    if ((inFlight.get(rateKey) ?? 0) >= FS_MAX_IN_FLIGHT_PER_CALLER || inFlightAll >= FS_MAX_IN_FLIGHT) {
      await record({ outcome: 'denied', error: 'rate-limited', status: 429 });
      return fsError('rate-limited', 'too many filesystem operations at once; retry when one has finished');
    }
    const gated = async (): Promise<Response> => {
    const perms = fsPermissionsFor(req);
    if (caller && !(await deps.holds(caller.appId, [TERMINAL_FS_PREREQUISITE, ...perms]))) {
      await record({ outcome: 'denied', error: 'not-granted', status: 403 });
      return fsError('not-granted', `${caller.appId} was not granted ${[TERMINAL_FS_PREREQUISITE, ...perms].join(' and ')}`, {
        hint: FS_GRANT_HINT(caller.appId, perms), permission: perms[perms.length - 1],
      });
    }
    if (!id || !instanceId) {
      await record({ outcome: 'denied', error: 'bad-session-id', status: 400 });
      return fsError('bad-session-id', 'id must name a Terminal session');
    }
    // D69: another user's Terminal answers as if it were not running.
    if (!(await deps.owns(request, instanceId))) {
      await record({ outcome: 'denied', error: 'instance-not-running', status: 404 });
      return fsError('instance-not-running', `${instanceId} is not a running Terminal instance`);
    }
    try {
      const ids = await deps.listed(instanceId);
      if (!ids) {
        await record({ outcome: 'denied', error: 'instance-not-running', status: 404 });
        return fsError('instance-not-running', `${instanceId} is not a running Terminal instance`);
      }
      if (!ids.includes(id)) {
        await record({ outcome: 'denied', error: 'unknown-session', status: 404 });
        return fsError('unknown-session', `${id} is not a session of ${instanceId}`);
      }

      // §3.11: which environment this session's ops run in. Fail closed; never a fallback.
      const resolved = resolveFsContext(instanceId, id, deps.jumpSessions(instanceId), { jumpSupported: !!deps.executeJump });
      if ('refused' in resolved) {
        await record({ outcome: 'denied', error: resolved.refused, status: 409 });
        return fsError(resolved.refused, resolved.message);
      }
      context = resolved.context;
      if (req.expectContext && req.expectContext !== resolved.context) {
        await record({ outcome: 'denied', error: 'context-changed', status: 409 });
        return fsError('context-changed', `the session's context is ${resolved.context}, not ${req.expectContext}`, { context: resolved.context });
      }

      const jump = 'session' in resolved ? resolved.session : null;
      const run = (r: Record<string, unknown>): Promise<FsHelperAnswer | null> =>
        // A jump: re-checked at each execution (after the plan and approval awaits) to be still bound to this session.
        jump ? deps.executeJump!(jump.sessionId, r, { terminalInstance: instanceId, terminalSession: id }) : deps.execute(instanceId, id, r);
      const helperReq: Record<string, unknown> = { ...req };
      delete helperReq['expectContext'];
      let approvalId: string | undefined;
      const cls = destructiveClassOf(req);
      if (cls) {
        const principal = await deps.principal(request);
        if (!principal) return fsError('caller-invalid', 'no verified caller to ask the owner for');
        // §3.10: no alpha caller meets it: no shell-owned file UI mints the single-use user-action nonce,
        // so those two facts are false here and every destructive op is approved.
        const human = directHumanInitiation({
          principalKind: principal.kind as 'user', viaLoginCookie: false, appIdentity: who.app !== null,
          shellSameOrigin: false, userActionNonceBindsThisOp: false,
        });
        const planned = await run({ ...helperReq, plan: true });
        if (!planned) {
          await record({ outcome: 'failed', error: 'instance-not-running', status: 404 });
          return fsError('instance-not-running', `${instanceId} is not a running Terminal instance`);
        }
        if (!planned.ok) {
          const res = helperError(planned);
          await record({ outcome: 'failed', error: planned.error, status: res.status });
          return res;
        }
        const plan = planned.value as FsPlan;
        if (!human) {
          const payload = fsApprovalPayload(plan, {
            principal: systemTerminal ? `system-terminal:${who.app!.instanceId ?? who.app!.appId}` : caller ? `app:${caller.appId}/${caller.instanceId ?? ''}` : who.key,
            userId: deps.instanceUser(instanceId),
          }, {
            terminalInstance: instanceId, terminalSession: id, context: resolved.context,
            // Stage B: bound to the jump session's record (its id is random: a new session never matches).
            ...(jump ? { jump: { sessionId: jump.sessionId, instanceId: jump.instanceId, uid: jump.uid ?? -1, home: jump.home ?? 'unknown' } } : {}),
          }, fsRequestBinding(req));
          const summary = fsApprovalSummary(payload);
          const asked = await deps.approve(principal, request, {
            payload,
            display: (requestedBy) => ({
              title: summary.title,
              details: [
                ...(systemTerminal ? ['Asked by an agent or program through the System Terminal (MCP or API)'] : []),
                ...summary.details,
              ],
              requestedBy,
            }),
          });
          if (asked) {
            await record({ outcome: 'denied', error: asked.status === 202 ? 'needs-approval' : 'approval-refused', status: asked.status });
            return asked;
          }
          approvalId = request.headers.get('x-aura-approval')?.trim() || undefined;
        }
        helperReq['expect'] = plan;
      }

      const answer = await run(helperReq);
      if (!answer) {
        // Review F9: also after an approval was consumed.
        await record({ outcome: 'failed', error: 'instance-not-running', status: 404, ...(approvalId ? { approvalId } : {}) });
        return fsError('instance-not-running', `${instanceId} is not a running Terminal instance`);
      }
      if (!answer.ok) {
        const res = helperError(answer);
        await record({ outcome: 'failed', error: answer.error, status: res.status, ...(approvalId ? { approvalId } : {}) });
        return res;
      }
      const value = (answer.value && typeof answer.value === 'object' ? answer.value : {}) as Record<string, unknown>;
      await record({
        outcome: 'ok', status: 200, ...(approvalId ? { approvalId } : {}),
        ...(typeof value['bytes'] === 'number' ? { bytes: value['bytes'] } : typeof value['size'] === 'number' && req.op === 'write' ? { bytes: value['size'] } : {}),
        ...(typeof value['deleted'] === 'number' ? { entries: value['deleted'] } : {}),
      });
      // Review F10: the helper's value never overrides the gate's own fields (a jump's helper runs in another app).
      return json({ ...value, ok: true, context: resolved.context, instanceId });
    } catch (err) {
      await record({ outcome: 'failed', error: 'instance-unreachable', status: 502 });
      // D105: the answer never carries the raw error text (only its name is logged).
      console.warn(`[terminal-fs] ${instanceId} unreachable: ${(err as Error)?.name ?? 'error'}`);
      return fsError('instance-unreachable', `${instanceId} did not answer`);
    }
    };
    inFlight.set(rateKey, (inFlight.get(rateKey) ?? 0) + 1); inFlightAll++;
    try { return await gated(); } finally {
      inFlightAll--;
      const n = (inFlight.get(rateKey) ?? 1) - 1;
      if (n > 0) inFlight.set(rateKey, n); else inFlight.delete(rateKey);
    }
  };
}

/** For the route: what `FsRequest` an approval display reads. Re-exported for tests. */
export type { FsRequest };
