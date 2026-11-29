import type { APIRoute } from 'astro';
import * as core from '@aura/core';
import { terminalCaller } from '../../../../lib/terminalCaller.ts';
import { createTranscriptRoute, type SessionAgent } from '../../../../lib/terminalTranscript.ts';
import {
  fetchTerminal, isSystemTerminal, mayReadTranscripts, terminalSessionInstance,
} from '../../../../../server/terminal-embed.mjs';

/**
 * The raw Claude Code transcript of a listed Terminal session's agent, for an
 * app holding `terminal.sessions.list` and `terminal.agent.transcript.read`.
 * The shell finds the file in the owner's home; the caller never names a
 * path. The rules and the reasons: lib/terminalTranscript.ts.
 */

const TIMEOUT_MS = 10_000;

const handle = createTranscriptRoute({
  caller: terminalCaller,
  isSystemTerminal,
  mayReadTranscripts,
  sessionInstance: (id) => terminalSessionInstance(id) ?? null,
  sessions: async (instanceId) => {
    const res = await fetchTerminal(core.getAppManager(), instanceId, '/api/sessions', {}, TIMEOUT_MS);
    if (!res) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const r = await res.json() as { sessions?: Array<{ id?: unknown; agent?: unknown }> };
    return (r.sessions ?? [])
      .filter((s): s is { id: string; agent?: unknown } => typeof s.id === 'string')
      .map((s) => ({ id: s.id, agent: s.agent && typeof s.agent === 'object' ? s.agent as SessionAgent : null }));
  },
  // The home every app container (the Terminal too) mounts at /home/aura
  // (ContainerRunner/ProotRunner: userHomeSubpath(), the default user).
  ownerHome: () => core.userHomeDir(core.getAppManager().getDataDir()),
  terminalHome: core.SHARED_HOME_PATH,
  audit: (e) => core.getAuthServices().audit.record({
    by: { kind: 'system' },
    action: 'terminal.agent.transcript.read',
    target: `terminal-session:${e.session}`,
    detail: { caller: e.caller, app: e.app, agentSessionId: e.agentSessionId, reads: e.reads, bytes: e.bytes },
  }),
});

export const GET: APIRoute = ({ request }) => handle(request);
