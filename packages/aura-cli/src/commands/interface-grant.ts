/**
 * D112 per-app interface grants from the CLI:
 *
 *   aura grant iface <app> <provider>/<interface> [--tools a,b] [--purpose …]
 *   aura revoke iface <app> <provider>/<interface>
 *   aura get grants                      (lib/resources.ts)
 *
 * `grant` asks the owner, like `aura secret ask`: the System Terminal (an
 * owner agent) names the consuming app (`for`), AuraOS checks that the app
 * declares the interface in `consumes[]` and that the provider lets apps use
 * it (`provides[].delegation`), and its own dialog shows the requested tools
 * as checkboxes and an expiry. The owner approves with the password; the CLI
 * only waits and prints what was approved. `--tools` is a request: the owner
 * may untick some, never add. Nothing here decides authorization (the
 * kernel does), and no token is ever printed.
 *
 * `revoke` is the owner's DELETE /api/admin/grants (one click in the
 * desktop, as Settings' Revoke); open delegated connections end with it.
 */
import {
  approvalLines, exitOnHold, outcomeText, postJson, printApprovalResult, waitForApproval, waitsOnHold,
  type ApprovalView,
} from '../lib/approval.js';
import { api } from '../lib/client.js';
import { color, fail, info, ok } from '../lib/format.js';
import { fmtTime } from './admin.js';

const APP_ID_RE = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
const IFACE_NAME_RE = /^[a-z][a-z0-9-]{0,127}$/;
const TOOL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export interface InterfaceRef { provider: string; name: string }

/** `com.aura.aurashelld/shell` → { provider, name }; null when it is not one. */
export function parseInterfaceRef(ref: string): InterfaceRef | null {
  const slash = ref.lastIndexOf('/');
  if (slash <= 0) return null;
  const provider = ref.slice(0, slash);
  const name = ref.slice(slash + 1);
  return APP_ID_RE.test(provider) && IFACE_NAME_RE.test(name) ? { provider, name } : null;
}

/** `--tools a,b` → ['a', 'b'] (unique); a malformed name fails. */
export function parseTools(v: string | undefined): string[] | undefined {
  if (v === undefined) return undefined;
  const tools = [...new Set(v.split(',').map((t) => t.trim()).filter(Boolean))];
  if (tools.length === 0) fail('--tools needs at least one tool name (a,b,c)');
  const bad = tools.filter((t) => !TOOL_RE.test(t));
  if (bad.length) fail(`not a tool name: ${bad.join(', ')}`);
  return tools;
}

/** `interface.use:<provider>/<interface>`, as core `interfaceUsePermission`. */
export const interfaceUsePermission = (r: InterfaceRef): string => `interface.use:${r.provider}/${r.name}`;

/** "Never", or the time and how far away it is. */
export function expiryText(expiresAt: number | null | undefined, now = Date.now()): string {
  if (expiresAt === null || expiresAt === undefined) return 'never';
  const left = expiresAt - now;
  if (left <= 0) return `${fmtTime(expiresAt)} (expired)`;
  const mins = Math.round(left / 60_000);
  const rel = mins < 60 ? `${mins} min` : mins < 48 * 60 ? `${Math.round(mins / 60)} h` : `${Math.round(mins / 1440)} d`;
  return `${fmtTime(expiresAt)} (in ${rel})`;
}

function refOrFail(verb: string, app: string | undefined, names: string[]): { app: string; ref: InterfaceRef } {
  const usage = `aura ${verb} iface <app> <provider>/<interface>   (e.g. aura ${verb} iface io.example.chat com.aura.aurashelld/shell)`;
  if (!app || names.length !== 1) fail(usage);
  if (!APP_ID_RE.test(app)) fail(`invalid app id '${app}' — ${usage}`);
  const ref = parseInterfaceRef(names[0]!);
  if (!ref) fail(`'${names[0]}' is not <provider app id>/<interface name> — ${usage}`);
  if (ref.provider === app) fail(`${app} is the provider of ${names[0]}: an app needs no grant for its own interface`);
  return { app, ref };
}

interface Asked extends Partial<ApprovalView> {
  approvalId?: string; needsApproval?: boolean; error?: string; message?: string; hint?: string;
}

export async function grantInterfaceCmd(app: string | undefined, names: string[], opts: { tools?: string; purpose?: string }): Promise<void> {
  const { app: consumer, ref } = refOrFail('grant', app, names);
  const tools = parseTools(opts.tools);
  const target = { for: consumer, appId: ref.provider, name: ref.name };
  const asked = await postJson<Asked>('/api/interfaces/grants/requests', {
    ...target, ...(tools ? { tools } : {}), ...(opts.purpose ? { purpose: opts.purpose } : {}),
  });
  const id = asked.id ?? asked.approvalId;
  if (asked.error || !id) fail(`${asked.message ?? asked.error ?? 'the request was refused'}${asked.hint ? ` — ${asked.hint}` : ''}`);
  if (asked.display) for (const line of approvalLines({ display: asked.display, level: asked.level ?? 'fresh' })) info(line);
  // D102: asked before and put on hold: an agent gets the structured answer at once.
  if (asked.state === 'pending' && typeof asked.heldAt === 'number' && !waitsOnHold()) exitOnHold(id, asked, info);
  if (asked.state !== 'approved' && asked.state !== 'consumed') {
    info('Approve in the AuraOS desktop with your password: tick the tools and choose the expiry there. Waiting… (Ctrl-C withdraws the request)');
  }
  const r = await waitForApproval(id, {
    onHold: (v) => info(`On hold in the AuraOS desktop until ${typeof v.expiresAt === 'number' ? new Date(v.expiresAt).toISOString() : 'later'}. Still waiting.`),
  });
  if (r.outcome === 'on_hold') exitOnHold(id, r.view ?? asked, info);
  if (r.outcome !== 'approved') {
    printApprovalResult(id, r);
    fail(`not granted: ${outcomeText(r)}`);
  }
  const got = await postJson<{ ok?: boolean; tools?: string[]; expiresAt?: number | null; error?: string; message?: string }>(
    `/api/interfaces/grants/requests/${encodeURIComponent(id)}`, target,
  );
  if (got.ok !== true || !Array.isArray(got.tools)) fail(got.message ?? got.error ?? 'the grant was not stored');
  ok(`${color.bold(consumer)} may use ${color.bold(`${ref.provider}/${ref.name}`)}: ${got.tools.join(', ')}`);
  info(`  expires: ${expiryText(got.expiresAt ?? null)} · revoke: aura revoke iface ${consumer} ${ref.provider}/${ref.name}`);
}

export async function revokeInterfaceCmd(app: string | undefined, names: string[]): Promise<void> {
  const { app: consumer, ref } = refOrFail('revoke', app, names);
  const q = new URLSearchParams({ subjectKind: 'app', subjectId: consumer, permission: interfaceUsePermission(ref) });
  const r = await api.del<{ changed?: boolean }>(`/api/admin/grants?${q}`);
  if (r.changed) ok(`revoked ${color.bold(`${ref.provider}/${ref.name}`)} from ${color.bold(consumer)}`);
  else info(`nothing to revoke: ${consumer} holds no grant of ${ref.provider}/${ref.name}`);
}
