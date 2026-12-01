import type { APIRoute } from 'astro';
import * as core from '@aura/core';
import { jsonResponse } from '../../../lib/appResponse.js';
import { ownerAction } from '../../../lib/approvals/admin.ts';
import { unwrittenCallAudits } from '../../../lib/access/mcpDelegation.ts';

/**
 * The audit trails, newest first.
 *
 *   GET ?limit=<1–1000, default 100>[&before=<entry id>]
 *     → { entries: AuditEntry[] }                                  the admin trail (`audit:admin`)
 *   GET ?stream=interface&limit=…[&before=<entry id>]
 *     → { stream: 'interface', entries: AuditEntry[],
 *         retention: { key, cap, written, retained, trimmed, oldest }, unwritten }
 *   GET ?stream=interface-refusals&limit=…[&before=<entry id>]
 *     → the same shape for `audit:interface:refused` (owner F6): refused delegated
 *       requests, one entry per caller, target, reason and tool per minute, with
 *       `count`, `firstAt`, `lastAt` (and `aggregated: varied|overflow` for folds)
 *
 * D112 (owner decision 9 A): delegated interface calls and refusals
 * (`interface.call`, `interface.refused`) are the execution trail
 * `audit:interface`, kept to its own cap; every entry written is counted,
 * so `retention.trimmed` shows how many the cap removed, and `unwritten`
 * how many this shell could not write since it started. Owner changes
 * (approvals, grants, revokes, expiry, first use) stay in the admin trail.
 * Neither holds tool arguments or results.
 *
 * An owner view (D50, lib/approvals/admin.ts): the owner, the host operator
 * and Settings read it directly; an app asks the owner for one click. Each
 * entry names the owner `user:<id>`, the `operator`, `system` or `anonymous`
 * (entries from before D50 may name "admin (shared credential)").
 */
export const GET: APIRoute = async (ctx) => {
  const limit = Number(ctx.url.searchParams.get('limit') ?? 100);
  const before = ctx.url.searchParams.get('before') ?? undefined;
  const stream = ctx.url.searchParams.get('stream') ?? 'admin';
  if (stream !== 'admin' && stream !== 'interface' && stream !== 'interface-refusals') {
    return jsonResponse({ error: 'unknown-stream', message: 'stream is admin (default), interface or interface-refusals' }, 400);
  }
  const actor = await ownerAction(ctx, {
    action: 'admin.read', payload: { view: 'audit', stream, limit }, level: 'session',
    title: stream === 'admin' ? 'Show the audit trail' : stream === 'interface' ? 'Show the interface call trail (calls through interface grants)'
      : 'Show the refused interface requests (calls through interface grants)',
  });
  if (actor instanceof Response) return actor;
  const svc = core.getAuthServices();
  if (stream === 'admin') return jsonResponse({ entries: await svc.audit.list(limit, { before }) });
  const trail = stream === 'interface' ? svc.interfaceAudit : svc.interfaceRefusalAudit;
  const [entries, retention] = await Promise.all([trail.list(limit, { before }), trail.retention()]);
  return jsonResponse({ stream, entries, retention, unwritten: unwrittenCallAudits() });
};
