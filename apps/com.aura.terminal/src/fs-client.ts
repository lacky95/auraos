/**
 * The Terminal's MCP `fs_*` tools reach files ONLY through the shell's one
 * gate, `POST /api/terminal/sessions/fs` (D115 G1), as this instance (its
 * instance token: an automated caller, never exempt from approvals, §3.10).
 * They never call this server's own `/api/sessions/fs`, which only the shell
 * may reach. A destructive op answers 202 with an approvalId; the agent asks
 * the user to approve it in the desktop and retries with `approval_id`.
 */
import { osAuthHeaders } from '@aura/app-sdk';
import { OS_BASE } from './session-router.ts';

export interface GateAnswer { status: number; body: Record<string, unknown> }

export async function shellFs(sessionId: string, request: Record<string, unknown>, approvalId?: string): Promise<GateAnswer> {
  const url = `${OS_BASE}/api/terminal/sessions/fs?id=${encodeURIComponent(sessionId)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(approvalId ? { 'x-aura-approval': approvalId } : {}),
      ...osAuthHeaders(url),
    },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(75_000),
  });
  let body: Record<string, unknown> = {};
  try { body = await res.json() as Record<string, unknown>; } catch { body = { error: 'bad-answer', message: `HTTP ${res.status} without a JSON body` }; }
  return { status: res.status, body };
}
