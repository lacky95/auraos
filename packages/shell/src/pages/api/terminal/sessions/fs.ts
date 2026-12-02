import type { APIRoute } from 'astro';
import * as core from '@aura/core';
import { resolveCaller } from '../../../../lib/auth.ts';
import { callerOwnsTerminal, terminalCaller } from '../../../../lib/terminalCaller.ts';
import { createFsRoute } from '../../../../lib/terminalFs.ts';
import { approvedOrAsk, liveApprovalDeps } from '../../../../lib/approvals/service.ts';
import { liveInstanceOwner } from '../../../../lib/access/decide.ts';
import { fetchTerminal, holdsAll, isSystemTerminal, terminalSessionInstance } from '../../../../../server/terminal-embed.mjs';

/**
 * The Terminal filesystem API's one gate (D115 Stage A + B): one filesystem op in
 * a listed Terminal session, as its user, in its environment (the Terminal, or the jump session it hosts), for an app
 * holding `terminal.sessions.list` and the op's `terminal.fs.*` grant (the
 * System Terminal needs no grant); every destructive op is approved by the
 * owner, once. The rules and the reasons: lib/terminalFs.ts.
 */

const LIST_TIMEOUT_MS = 15_000;
const OP_TIMEOUT_MS = 75_000;

const handle = createFsRoute({
  caller: terminalCaller,
  principal: async (request) => {
    const r = await resolveCaller(request);
    return r.rejected ? null : r.principal;
  },
  owns: callerOwnsTerminal,
  instanceUser: liveInstanceOwner,
  isSystemTerminal,
  holds: holdsAll,
  sessionInstance: (id) => terminalSessionInstance(id) ?? null,
  listed: async (instanceId) => {
    const res = await fetchTerminal(core.getAppManager(), instanceId, '/api/sessions', {}, LIST_TIMEOUT_MS);
    if (!res) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const r = await res.json() as { sessions?: Array<{ id?: unknown }> };
    return (r.sessions ?? []).map((s) => s.id).filter((id): id is string => typeof id === 'string');
  },
  jumpSessions: (instanceId) => core.getAppManager().execBridge.interactiveSessionsOf(instanceId),
  execute: async (instanceId, sessionId, request) => {
    const res = await fetchTerminal(core.getAppManager(), instanceId, `/api/sessions/fs?id=${encodeURIComponent(sessionId)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
    }, OP_TIMEOUT_MS);
    if (!res) return null;
    const body = await res.json().catch(() => null) as core.FsHelperAnswer | null;
    if (!body || typeof body !== 'object' || typeof (body as { ok?: unknown }).ok !== 'boolean') {
      return { ok: false, error: 'helper-failed' };
    }
    return body;
  },
  // D115 Stage B: the op in the jump session itself (the session broker; the runtime refuses what it cannot do).
  executeJump: (jumpSessionId, request, binding) => core.getAppManager().execBridge.fsOp(jumpSessionId, request, binding),
  approve: (principal, request, ask) => approvedOrAsk(liveApprovalDeps(), principal, request, {
    action: core.TERMINAL_FS_APPROVAL_ACTION, payload: ask.payload, level: 'session', display: ask.display,
  }),
  audit: (e) => core.getAuthServices().audit.record({
    by: { kind: 'system' },
    action: e.action,
    target: e.session ? `terminal-session:${e.session}` : undefined,
    outcome: e.outcome,
    detail: {
      caller: e.caller, app: e.app, instance: e.instance, context: e.context, paths: e.paths, status: e.status,
      ...(e.bytes !== undefined ? { bytes: e.bytes } : {}), ...(e.entries !== undefined ? { entries: e.entries } : {}),
      ...(e.recursive ? { recursive: true } : {}), ...(e.approvalId ? { approvalId: e.approvalId } : {}), ...(e.error ? { error: e.error } : {}),
      ...(e.folded ? { folded: e.folded } : {}),
    },
  }),
});

export const POST: APIRoute = ({ request }) => handle(request);
