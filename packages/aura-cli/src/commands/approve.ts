/**
 * `aura approve <id>`: the host operator decides a pending approval (D18),
 * e.g. a `fresh` one over HTTP when the owner requires HTTPS for password
 * confirmations (D63), where the desktop then does not take the password. Host only: it proves itself with an operator code, a one-time
 * ticket file that no app sandbox can write.
 *
 *   aura approve <id>            show the request, ask, approve
 *   aura approve <id> --deny     deny it
 *   aura approve <id> -y         approve without asking
 *   aura approve <id> --tools a,b --expires 7d
 *                                an approval with choices (D112 interface grant):
 *                                only these of the requested tools, this expiry
 *                                (default: every requested tool, 24h); the server
 *                                validates them against the request again
 *   aura approve --unblock <app> lift "Deny and block requests from this app"
 */
import type { Command } from 'commander';
import { EXPIRY_OPTIONS, type ApprovalChoice, type ExpiryOption } from '@aura/core';
import { approvalLines, operatorCode, postJson, type ApprovalView } from '../lib/approval.js';
import { color, fail, info, ok } from '../lib/format.js';
import { promptConfirm, PromptCancelled } from '../lib/prompts.js';
import { SetupCodeRefused } from '../lib/setup-ticket.js';
import { shellFetch } from '../lib/identity.js';

const APPROVAL_ID_RE = /^apr_[A-Za-z0-9_-]{22}$/;

async function code(subject: string): Promise<string> {
  try {
    return await operatorCode(subject);
  } catch (err) {
    if (err instanceof SetupCodeRefused) fail(`aura approve ${err.message}`);
    throw err;
  }
}

/**
 * `--tools` / `--expires` → the approve body's `choice` (core `ApprovalChoice`),
 * or undefined when neither is given. `--expires`: an option (15m … 90d, never)
 * or a date and time (custom).
 */
export function choiceOf(o: { tools?: string; expires?: string }, now = Date.now()): ApprovalChoice | undefined {
  if (o.tools === undefined && o.expires === undefined) return undefined;
  const choice: ApprovalChoice = {};
  if (o.tools !== undefined) {
    const items = [...new Set(o.tools.split(',').map((t) => t.trim()).filter(Boolean))];
    if (items.length === 0) fail('--tools needs at least one of the requested tools (a,b)');
    choice.items = items;
  }
  if (o.expires !== undefined) {
    const v = o.expires.trim();
    if ((EXPIRY_OPTIONS as readonly string[]).includes(v) && v !== 'custom') {
      choice.expiry = { option: v as ExpiryOption };
    } else {
      const at = Date.parse(v);
      if (!Number.isFinite(at)) fail(`--expires: ${EXPIRY_OPTIONS.filter((x) => x !== 'custom').join(', ')}, or a date and time (2026-12-31T18:00Z)`);
      if (at <= now) fail('--expires: that time has passed');
      choice.expiry = { option: 'custom', at };
    }
  }
  return choice;
}

/** What the dialog would offer (`display.choices`), as lines. */
function choiceLines(view: { display?: { choices?: { items?: Array<{ id: string; label?: string }>; expiry?: { options: string[]; default: string } } } }): string[] {
  const c = view.display?.choices;
  if (!c) return [];
  return [
    ...(c.items?.length ? [`  Tools requested (--tools narrows): ${c.items.map((i) => i.id).join(', ')}`] : []),
    ...(c.expiry ? [`  Expiry (--expires): ${c.expiry.options.join(', ')}; default ${c.expiry.default}`] : []),
  ];
}

export function registerApprove(program: Command): void {
  program
    .command('approve [id]')
    .description('Approve (or --deny) a pending owner approval as the host operator. Host only.')
    .option('--deny', 'deny it instead')
    .option('-y, --yes', 'do not ask')
    .option('--unblock <appId>', 'let this app ask for approvals again')
    .option('--tools <names>', 'interface grants: approve only these of the requested tools')
    .option('--expires <when>', 'interface grants: 15m, 1h, 24h, 7d, 30d, 90d, never, or a date and time')
    .action(async (id: string | undefined, o: { deny?: boolean; yes?: boolean; unblock?: string; tools?: string; expires?: string }) => {
      if (o.unblock) {
        const operator = await code(`unblock:${o.unblock}`);
        const res = await shellFetch(`/api/approvals/blocked/${encodeURIComponent(o.unblock)}`, {
          method: 'DELETE', intent: 'self', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operatorCode: operator }),
        });
        const out = await res.json().catch(() => ({})) as { removed?: boolean; error?: string };
        if (!res.ok) fail(out.error ?? `HTTP ${res.status}`);
        ok(out.removed ? `${o.unblock} may ask for approvals again` : `${o.unblock} was not blocked`);
        return;
      }
      if (!id || !APPROVAL_ID_RE.test(id)) fail('aura approve <id>   (the id looks like apr_…, as the requester printed it)');
      const decision = o.deny ? 'deny' : 'approve';
      const choice = choiceOf(o);
      if (choice && o.deny) fail('--tools / --expires apply to approving only');
      const path = `/api/approvals/${encodeURIComponent(id!)}/${decision}`;
      const operator = await code(`${decision}:${id}`);

      const view = await postJson<ApprovalView & { error?: string; message?: string }>(path, { operatorCode: operator, preview: true });
      if (view.error) fail(view.message ?? view.error);
      for (const line of approvalLines(view)) info(line);
      for (const line of choiceLines(view as never)) info(line);
      if (view.state !== 'pending') fail(`it is ${view.state}`);
      if (choice && !(view.display as { choices?: unknown } | undefined)?.choices) fail('this request offers no choices: approve it without --tools / --expires');
      if (!o.yes) {
        if (!process.stdin.isTTY) fail(`pass -y to ${decision} without a prompt`);
        try {
          if (await promptConfirm(`${decision === 'approve' ? 'Approve' : 'Deny'} this?`, false) !== true) { info('nothing changed'); return; }
        } catch (err) {
          if (err instanceof PromptCancelled) { info('nothing changed'); return; }
          throw err;
        }
      }
      const res = await postJson<{ ok?: boolean; state?: string; error?: string; message?: string }>(path, { operatorCode: operator, ...(choice ? { choice } : {}) });
      if (!res.ok) fail(res.message ?? res.error ?? 'failed');
      ok(`${color.cyan(id!)} ${res.state}`);
    });
}
