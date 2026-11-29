import type { APIRoute } from 'astro';
import * as core from '@aura/core';
import { callerOwnsTerminal, terminalCaller } from '../../../../lib/terminalCaller.ts';
import { createInputRoute } from '../../../../lib/terminalInput.ts';
import {
  fetchTerminal, isSystemTerminal, maySendInput, terminalSessionInstance,
} from '../../../../../server/terminal-embed.mjs';

/**
 * Type into a listed Terminal session, for an app holding
 * `terminal.sessions.list` and `terminal.sessions.input` (5.16). Forwards to
 * the instance's own `/api/sessions/input`; audited. The rules and the
 * reasons: lib/terminalInput.ts.
 */

const TIMEOUT_MS = 15_000;

const handle = createInputRoute({
  caller: terminalCaller,
  owns: callerOwnsTerminal,
  isSystemTerminal,
  maySendInput,
  sessionInstance: (id) => terminalSessionInstance(id) ?? null,
  listed: async (instanceId) => {
    const res = await fetchTerminal(core.getAppManager(), instanceId, '/api/sessions', {}, TIMEOUT_MS);
    if (!res) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const r = await res.json() as { sessions?: Array<{ id?: unknown }> };
    return (r.sessions ?? []).map((s) => s.id).filter((id): id is string => typeof id === 'string');
  },
  forward: async (instanceId, sessionId, body) => {
    const res = await fetchTerminal(core.getAppManager(), instanceId, `/api/sessions/input?id=${encodeURIComponent(sessionId)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
    }, TIMEOUT_MS);
    if (!res) return null;
    return { status: res.status, body: await res.text(), contentType: res.headers.get('content-type') ?? 'application/json' };
  },
  audit: (e) => core.getAuthServices().audit.record({
    by: { kind: 'system' },
    action: 'terminal.sessions.input',
    target: e.session ? `terminal-session:${e.session}` : undefined,
    outcome: e.outcome,
    detail: { caller: e.caller, app: e.app, instance: e.instance, bytes: e.bytes, keys: e.keys, paste: e.paste, status: e.status },
  }),
});

export const POST: APIRoute = ({ request }) => handle(request);
