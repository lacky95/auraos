import type { APIRoute } from 'astro';
import * as core from '@aura/core';
import { callerOwnsTerminal, grantedAppCaller } from '../../../../lib/terminalCaller.ts';
import { createSessionEventsRoute } from '../../../../lib/terminalEvents.ts';
import { fetchTerminal, holdsListGrant } from '../../../../../server/terminal-embed.mjs';

/**
 * A Terminal instance's session events as SSE (an opaque relay), for an app
 * holding `terminal.sessions.list`. Rules: lib/terminalEvents.ts.
 */
const handle = createSessionEventsRoute({
  caller: grantedAppCaller,
  holdsListGrant,
  owns: callerOwnsTerminal,
  open: (instanceId, signal) => fetchTerminal(core.getAppManager(), instanceId, '/api/sessions/events?stream=1', { signal }, null),
});

export const GET: APIRoute = ({ request }) => handle(request);
