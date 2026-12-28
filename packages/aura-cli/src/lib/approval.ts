/**
 * Owner approvals from the CLI (5.10, D18, D31, D50). In an app sandbox the
 * CLI asks with its instance token and waits while the owner decides in the
 * desktop: installs (commands/nexus.ts) and every owner-management call
 * (grants, API keys, the audit trail, manifest edits; lib/client.ts). On the
 * host the operator is the owner's stand-in: its one-time ticket lets it act
 * directly, and an operator code (a ticket file only the host can write)
 * vouches for one exact install.
 *
 * D102: the owner may put a deferrable request on hold ("Later" in the
 * desktop). It stays pending and authorizes nothing for up to 24 hours.
 *   - interactive (a TTY): the CLI says so once and keeps waiting until the
 *     request is approved, denied, expired or cancelled (Ctrl-C withdraws it);
 *   - non-interactive (an agent): it prints a structured `on_hold` result
 *     (request id, deadline, how to resume) and exits with code 75
 *     (EX_TEMPFAIL); `AURA_WAIT_ON_HOLD=1` waits instead.
 * Running the same command again resumes the original request (the server
 * answers with it): no duplicate request, no second notification. Every
 * outcome other than approved is printed as one JSON line on stdout when
 * stdout is not a terminal (`{"approval": {"outcome": …}}`), with the
 * owner's denial feedback when they gave any. An approval with the owner's
 * feedback (owner, 2026-12-23) prints it on stderr before the command goes on.
 */
import { APPROVAL_REFUSAL_TEXT } from '@aura/core';
import { hostShellCommand } from '@aura/core/runtime-master';
import type { Command } from 'commander';
import { issueSetupCode } from './setup-ticket.js';
import { shellFetch } from './identity.js';

export type ApprovalState = 'pending' | 'approved' | 'denied' | 'consumed' | 'expired' | 'cancelled';

export interface ApprovalView {
  id: string;
  action: string;
  level: 'session' | 'fresh';
  state: ApprovalState;
  expiresAt: number;
  display: {
    title: string; details: string[]; requestedBy: string; reason?: string;
    /** The server's high-risk review (shell lib/approvals/display.ts), printed first. */
    highRisk?: Array<{ item: string; why: string; added?: boolean }>;
    /** D109 AF2: the requester's summary (Markdown), printed as text under its label. */
    explanation?: { format: 'markdown'; text: string };
  };
  /** D102: `deferrable` requests may be put on hold by the owner. */
  class?: 'forced' | 'deferrable';
  /** D102: set while the owner has put it on hold (still pending). */
  heldAt?: number;
  /** D102: the owner's words with a denial. */
  feedback?: string;
  /** D102: `requester` (withdrawn) or `system` (no longer valid). */
  cancelledBy?: 'requester' | 'system';
}

export const APPROVAL_HEADER = 'X-Aura-Approval';
export const POLL_MS = 2_000;
/** D102: a non-interactive caller whose request is on hold exits with this (EX_TEMPFAIL). */
export const EXIT_ON_HOLD = 75;

// ── the requester's note (owner, 2026-12-23) ────────────────────────────────

/**
 * `--purpose <text>`: the caller's own words for the approval dialog, what it
 * asks for and why. Every call of the command sends it in this header; a
 * route that asks the owner shows it as the request's labelled reason
 * (shell lib/approvals/service.ts `presentedPurpose`), never as AuraOS's
 * text. The same name `aura secret ask` and `aura grant iface` used first.
 */
export const PURPOSE_HEADER = 'X-Aura-Approval-Purpose';
export const PURPOSE_FLAGS = '--purpose <text>';
export const PURPOSE_HELP = 'why you need this, shown in the approval dialog as your note (keep it short: what and why)';
/** The server keeps at most this much (shell lib/approvals/display.ts `requesterReason`). */
const MAX_PURPOSE = 300;

/**
 * The commands that can raise an approval dialog (from a Terminal, any call
 * of theirs a route answers with needs-approval): each takes `--purpose`.
 * test/purpose.test.ts checks every one exists.
 */
export const PURPOSE_COMMANDS: readonly string[] = [
  // kubectl verbs (owner views such as `get perms`, grants, installs, deletes, an OS restart)
  'get', 'describe', 'grant', 'revoke', 'install', 'delete', 'restart',
  'mount', 'mount add', 'mount rm',
  'cap install', 'cap update', 'cap doctor', 'cap remove', 'cap grant', 'cap revoke', 'cap registry add', 'cap registry remove',
  'nexus app install', 'nexus app update', 'nexus install', 'nexus update',
  'dev new', 'dev clone', 'dev origin', 'dev checkout', 'dev open', 'dev patch activate', 'dev update', 'dev rebuild', 'dev restart',
  'admin grants', 'admin grant', 'admin revoke', 'admin dev system-decision', 'admin notif release',
  'admin access-report', 'admin contract-report', 'admin audit', 'admin security list', 'admin security set',
  'admin homes plan', 'admin homes ownership', 'admin homes import-report', 'admin homes import', 'admin homes reset',
  'admin identity check', 'admin apps privileges', 'admin apps run-as',
  'update', 'shell mode', 'mode', 'secret ask', 'secret ls', 'secret rm', 'apikey create', 'apikey ls', 'apikey revoke',
  'runtime set', 'runtime enable', 'runtime disable', 'runtime default', 'runtime override set', 'runtime override rm', 'runtime migrate',
  'jump', 'master', 'master ls', 'master end', 'root', 'root ls', 'root end',
  'admin app set-type-review', 'admin apps execution-seal report', 'admin context-key reinit', 'admin security reset', 'admin security reconfirm',
  'admin infra apply', 'admin infra doctor', 'admin infra credential set', 'admin infra credential rm', 'admin overlay apply', 'admin overlay report',
  'admin release-mounts', 'admin user-id report', 'admin user-id migrate', 'admin user-id rollback', 'admin user-id finalize', 'system patch activate',
  'app remove', 'app perm grant', 'app perm revoke',
];

let approvalPurpose: string | null = null;

/**
 * Keep the note for this process's calls: one line, bounded. A command
 * re-dispatched without the option (`aura grant caps` runs `cap grant`)
 * keeps it; `null` clears it.
 */
export function setApprovalPurpose(text: unknown): void {
  if (text === null) { approvalPurpose = null; return; }
  if (typeof text !== 'string') return;
  const s = text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim().slice(0, MAX_PURPOSE);
  if (s) approvalPurpose = s;
}

/** The header that carries the note, percent-encoded (a header value is bytes); none without one. */
export function purposeHeaders(): Record<string, string> {
  return approvalPurpose ? { [PURPOSE_HEADER]: encodeURIComponent(approvalPurpose) } : {};
}

/** Give every command in PURPOSE_COMMANDS the one `--purpose` option, and keep its value for the calls. */
export function addPurposeOption(program: Command): void {
  for (const path of PURPOSE_COMMANDS) {
    let cmd: Command | undefined = program;
    for (const name of path.split(' ')) cmd = cmd?.commands.find((c) => c.name() === name);
    if (cmd && !cmd.options.some((o) => o.long === '--purpose')) cmd.option(PURPOSE_FLAGS, PURPOSE_HELP);
  }
  // A parent that takes it too (`mount`, `root`) parses it wherever it stands on the line: look up the chain.
  program.hook('preAction', (_root, action) => {
    for (let c: Command | null = action; c; c = c.parent) {
      if (c.opts()['purpose'] !== undefined) { setApprovalPurpose(c.opts()['purpose']); return; }
    }
  });
}

/** How a wait ended. `on_hold`: the owner put it on hold and this caller does not wait for it. */
export type ApprovalOutcome = 'approved' | 'denied' | 'expired' | 'cancelled' | 'on_hold' | 'unknown';

export interface WaitResult {
  outcome: ApprovalOutcome;
  /** The last view read, when there was one. */
  view?: Partial<ApprovalView>;
}

/** Whether this process waits for a held request: on a terminal, or when asked to (D102). */
export function waitsOnHold(): boolean {
  if (process.env['AURA_WAIT_ON_HOLD'] === '1') return true;
  return !!process.stdin.isTTY && !!process.stdout.isTTY;
}

function outcomeOfState(state: string | undefined): ApprovalOutcome | null {
  switch (state) {
    case 'pending': return null;
    case 'approved': case 'consumed': return 'approved';
    case 'denied': return 'denied';
    case 'expired': return 'expired';
    case 'cancelled': return 'cancelled';
    default: return 'unknown';
  }
}

const heldUntil = (v: Partial<ApprovalView>): string =>
  typeof v.expiresAt === 'number' ? new Date(v.expiresAt).toISOString() : 'up to 24 hours';

/** The structured result for a caller that reads it (an agent): one JSON line on stdout, not on a terminal. */
export function printApprovalResult(id: string, r: WaitResult, resume?: string): void {
  if (process.stdout.isTTY) return;
  const v = r.view ?? {};
  const out: Record<string, unknown> = { outcome: r.outcome, approvalId: id };
  if (v.action) out['action'] = v.action;
  if (v.display?.title) out['title'] = v.display.title;
  if (r.outcome === 'on_hold') {
    out['heldUntil'] = heldUntil(v);
    out['resume'] = resume ?? 'Run the same command again (in this same app instance) to continue: it resumes this request, it does not ask again.';
  }
  if (r.outcome === 'denied' && v.feedback) out['feedback'] = v.feedback;
  if (r.outcome === 'cancelled' && v.cancelledBy) out['cancelledBy'] = v.cancelledBy;
  process.stdout.write(`${JSON.stringify({ approval: out })}\n`);
}

/** The human line for an outcome other than approved. */
export function outcomeText(r: WaitResult): string {
  const v = r.view ?? {};
  switch (r.outcome) {
    case 'denied': return v.feedback ? `denied by the owner: ${v.feedback}` : 'denied by the owner';
    case 'expired': return 'the request expired without an answer: run the command again to ask again';
    case 'cancelled': return v.cancelledBy === 'system' ? 'the request is no longer valid and was cancelled' : 'the request was withdrawn';
    case 'on_hold': return `on hold in the AuraOS desktop until ${heldUntil(v)}`;
    default: return 'the request is unknown';
  }
}

/**
 * D102: the request is on hold and this caller does not wait: say how to
 * resume, print the structured result, exit 75. `resume`: the command that
 * continues it, when that is not the same command again (`aura app setup
 * <app> --resume`).
 */
export function exitOnHold(
  id: string, view: Partial<ApprovalView>, print: (line: string) => void = (l) => process.stderr.write(`${l}\n`), resume?: string,
): never {
  print(`On hold in the AuraOS desktop until ${heldUntil(view)} (request ${id}). ${resume ?? 'Run the same command again later to continue; it resumes this request.'}`);
  printApprovalResult(id, { outcome: 'on_hold', view }, resume);
  process.exit(EXIT_ON_HOLD);
}

/** D102: withdraw this process's own open request (Ctrl-C). Best effort. */
export async function withdrawApproval(id: string): Promise<boolean> {
  try {
    const res = await shellFetch(`/api/approvals/${encodeURIComponent(id)}/cancel`, {
      method: 'POST', intent: 'self', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** POST JSON and read the JSON answer whatever the status (202 needs-approval, 4xx errors). */
export async function postJson<T>(path: string, body: unknown, opts: { approvalId?: string; waitUpTo?: number } = {}): Promise<T> {
  const res = await shellFetch(path, {
    method: 'POST',
    intent: 'self',
    ...(opts.waitUpTo ? { waitUpTo: opts.waitUpTo } : {}),
    headers: { 'Content-Type': 'application/json', ...purposeHeaders(), ...(opts.approvalId ? { [APPROVAL_HEADER]: opts.approvalId } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    return { error: `HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}` } as T;
  }
}

/**
 * Poll an approval this process asked for until the owner decides, it
 * expires or is cancelled. D102: a held request returns `on_hold` unless
 * `waitOnHold` (default: `waitsOnHold()`); waiting, `onHold` is told once.
 * Ctrl-C while waiting withdraws the request (`withdraw: false` keeps it).
 */
export async function waitForApproval(
  id: string,
  opts: {
    pollMs?: number; sleep?: (ms: number) => Promise<void>;
    waitOnHold?: boolean; onHold?: (view: Partial<ApprovalView>) => void; withdraw?: boolean;
  } = {},
): Promise<WaitResult> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waitOnHold = opts.waitOnHold ?? waitsOnHold();
  let told = false;
  const onSigint = () => {
    void withdrawApproval(id).finally(() => {
      process.stderr.write(`\nWithdrew request ${id}.\n`);
      printApprovalResult(id, { outcome: 'cancelled', view: { cancelledBy: 'requester' } });
      process.exit(130);
    });
  };
  if (opts.withdraw !== false) process.once('SIGINT', onSigint);
  try {
    for (;;) {
      const res = await shellFetch(`/api/approvals/${encodeURIComponent(id)}`, { intent: 'self' });
      if (res.status === 404) return { outcome: 'unknown' };
      const view = await res.json().catch(() => null) as Partial<ApprovalView> | null;
      const outcome = outcomeOfState(view?.state);
      if (outcome) return { outcome, ...(view ? { view } : {}) };
      if (!res.ok && res.status !== 202) return { outcome: 'unknown' };
      if (view && typeof view.heldAt === 'number') {
        if (!waitOnHold) return { outcome: 'on_hold', view };
        if (!told) { told = true; opts.onHold?.(view); }
      }
      await sleep(opts.pollMs ?? POLL_MS);
    }
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

/** A one-time operator code for `subject`. Refused inside an app sandbox (SetupCodeRefused). */
export async function operatorCode(subject: string): Promise<string> {
  return (await issueSetupCode({ purpose: 'operator', subject })).code;
}

/** At most this many summary lines in a terminal; the desktop dialog shows all of it. */
const MAX_EXPLANATION_LINES = 40;

/**
 * D109 AF2: the requester's summary as plain terminal text, under its label.
 * Every control character (escape sequences included) and bidi or zero-width
 * character goes, so the text cannot move the cursor, recolour or hide lines.
 */
export function explanationLines(e: { text?: unknown } | undefined): string[] {
  if (!e || typeof e.text !== 'string' || !e.text.trim()) return [];
  // eslint-disable-next-line no-control-regex
  const clean = e.text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '');
  const lines = clean.split('\n');
  return [
    '  The requester\'s summary (not checked by AuraOS):',
    ...lines.slice(0, MAX_EXPLANATION_LINES).map((l) => `  | ${l}`),
    ...(lines.length > MAX_EXPLANATION_LINES ? [`  | … ${lines.length - MAX_EXPLANATION_LINES} more lines: open the AuraOS desktop to read all of it`] : []),
  ];
}

/** The lines the CLI prints for an approval: what the server built, the requester's words labelled. */
export function approvalLines(v: Pick<ApprovalView, 'display' | 'level'>): string[] {
  const risks = v.display.highRisk ?? [];
  return [
    v.display.title,
    ...(risks.length ? ['  HIGH RISK:', ...risks.flatMap((r) => [`    ${r.added ? 'NEW: ' : ''}${r.item}`, `      ${r.why}`])] : []),
    ...v.display.details.map((d) => `  ${d}`),
    `  Requested by: ${v.display.requestedBy}`,
    ...(v.display.reason ? [`  In the requester's own words (not verified): ${v.display.reason}`] : []),
    ...explanationLines(v.display.explanation),
    ...(v.level === 'fresh' ? ['  Level: fresh (password or host operator)'] : []),
  ];
}

/** A route's 202 needs-approval answer (shell lib/approvals). */
export interface NeedsApproval {
  needsApproval: true;
  approvalId?: string;
  level?: 'session' | 'fresh';
  display?: ApprovalView['display'];
  /** D102: the request's state, class and hold (a resumed request may already be held or approved). */
  state?: ApprovalState;
  class?: 'forced' | 'deferrable';
  heldAt?: number;
  expiresAt?: number;
  /** D102: the server answered with this requester's earlier request for the same thing. */
  resumed?: boolean;
  /** No requester identity: only the host operator can confirm it. */
  operatorOnly?: boolean;
  /** Why an approval this request presented was not taken (`mismatch`, `expired`, …). */
  refused?: string;
}

/** The needs-approval answer in a response body, if it is one. */
export function needsApprovalOf(status: number, text: string): NeedsApproval | null {
  if (status !== 202) return null;
  try {
    const body = JSON.parse(text) as Partial<NeedsApproval> | null;
    return body?.needsApproval === true ? body as NeedsApproval : null;
  } catch {
    return null;
  }
}

/**
 * Show what the server asks the owner, then wait for the decision in the
 * desktop (or `aura approve <id>` on the host). The approval id once
 * approved; null when it was denied, expired or cannot be asked for here.
 */
export async function askOwner(
  asked: NeedsApproval,
  opts: { print?: (line: string) => void; wait?: typeof waitForApproval } = {},
): Promise<{ approvalId: string } | { refused: string; outcome?: ApprovalOutcome; feedback?: string }> {
  const print = opts.print ?? ((line: string) => process.stderr.write(`${line}\n`));
  if (!asked.approvalId) {
    if (asked.operatorOnly) return { refused: `only the host operator can confirm this: run the same command on the host (${hostShellCommand('aura …')})` };
    return { refused: asked.refused ? `no approval was offered: ${presentedRefusal(asked.refused)}` : 'no approval was offered for this request (it cannot be approved from here)' };
  }
  const id = asked.approvalId;
  // The approval this request presented was not taken: say why before asking again (202 `refused`).
  if (asked.refused) print(`The approval this request presented was not taken: ${presentedRefusal(asked.refused)}`);
  if (asked.display) for (const line of approvalLines({ display: asked.display, level: asked.level ?? 'session' })) print(line);
  if (asked.resumed) print(`Continuing your earlier request ${id}.`);
  // D102: held already (a resumed request): an agent gets the structured answer at once.
  if (typeof asked.heldAt === 'number' && asked.state !== 'approved' && !waitsOnHold()) {
    exitOnHold(id, { expiresAt: asked.expiresAt, ...(asked.display ? { display: asked.display } : {}) }, print);
  }
  if (asked.state !== 'approved') {
    print(`Approve in the AuraOS desktop${asked.level === 'fresh' ? ' (with your password)' : ''}, or on the host: ${hostShellCommand(`aura approve ${id}`)}. Waiting… (Ctrl-C withdraws the request)`);
  }
  const r = await (opts.wait ?? waitForApproval)(id, {
    onHold: (v) => print(`On hold in the AuraOS desktop until ${heldUntil(v)}. Still waiting; Ctrl-C withdraws it.`),
  });
  if (r.outcome === 'approved') {
    if (r.view?.feedback) print(`Approved, with the owner's note: ${r.view.feedback}`);
    return { approvalId: id };
  }
  if (r.outcome === 'on_hold') exitOnHold(id, r.view ?? {}, print);
  printApprovalResult(id, r);
  return { refused: `not approved: ${outcomeText(r)}`, outcome: r.outcome, ...(r.view?.feedback ? { feedback: r.view.feedback } : {}) };
}

/** Why a presented approval was not taken, from core's one table (D105 Pass B, review row 27). */
function presentedRefusal(code: string): string {
  const text = (APPROVAL_REFUSAL_TEXT as Readonly<Record<string, { message: string; hint?: string }>>)[code];
  return text ? `${text.message}${text.hint ? ` ${text.hint}` : ''}` : code;
}
