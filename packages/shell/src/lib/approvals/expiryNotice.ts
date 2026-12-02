/**
 * Owner decision 2026-12-02 ("leave a notification when something like that
 * was expired with the infos of the approve dialog"): the one notification
 * for a request that expired undecided.
 *
 * The lifetimes stay (APPROVAL_TTL_MS, HOLD_TTL_MS once held, D102). A request
 * that was pending or held when its deadline passed gets exactly one notice
 * (core `ValkeyApprovalStore.drainExpired`: written by the compare-and-set
 * that marks it, claimed once, also after the shell was down); an approved,
 * denied, cancelled or consumed one never does.
 *
 * Built like the hold notice (holdNotice.ts): AuraOS's own item
 * (SYSTEM_CALLER), `private` with a public title, server data only. Unlike
 * it, it is informational: `simple` (the owner dismisses it), normal
 * priority, no lifetime, and no context or component, so nothing in it can
 * answer, reopen or approve anything; the requester has to ask again. A held
 * request's hold notice is removed first (replaced, never stacked).
 *
 * What it shows is what the owner dialog showed: title, details, high-risk
 * items, the D112 choices offered, the verified requester and app, action,
 * level and times, and the requester's own words labelled as such. Never a
 * password, a secret, a payload or anything the dialog did not show (D56);
 * the diff and the requester's explanation are left out (long, and
 * unverified), only named.
 */
import * as core from '@aura/core';
import type { ApprovalRecord } from '@aura/core';
import { EXPIRY_LABELS } from './dialogClient.ts';

export const EXPIRED_NOTICE_PUBLIC_TITLE = 'A request expired without a decision';

function timeText(at: number): string {
  try {
    return new Date(at).toLocaleString('en-GB', { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short', year: 'numeric' });
  } catch {
    return new Date(at).toISOString();
  }
}

/** The create input for a record that expired undecided. Server data only, no payload. */
export function expiredNoticeInput(record: ApprovalRecord): Record<string, unknown> {
  const d = record.display;
  const appId = core.requesterAppId(record.requester);
  const lines = [
    `Expired without a decision. Nothing was approved; to do this, the requester has to ask again.`,
    `Requested by ${d.requestedBy}${appId ? ` (app ${appId})` : ''}.`,
    `Action: ${record.action} · level: ${record.level}${record.heldAt !== undefined ? ' · was on hold' : ''}.`,
    `Asked ${timeText(record.createdAt)} · expired ${timeText(record.expiresAt)}.`,
  ];
  if (d.highRisk?.length) {
    lines.push('High risk:');
    for (const r of d.highRisk) lines.push(`- ${r.item}: ${r.why}${r.added ? ' (new)' : ''}`);
  }
  if (d.details.length) {
    lines.push('Details:');
    for (const line of d.details) lines.push(`- ${line}`);
  }
  const c = d.choices;
  if (c?.items?.length) lines.push(`Offered: ${c.items.map((i) => i.hint ? `${i.label} (${i.hint})` : i.label).join(', ')}.`);
  if (c?.expiry) {
    lines.push(`Expiry options: ${c.expiry.options.map((o) => EXPIRY_LABELS[o] ?? o).join(', ')} (preselected: ${EXPIRY_LABELS[c.expiry.default] ?? c.expiry.default}).`);
  }
  if (d.diff) lines.push('The request also showed a diff (not repeated here).');
  if (d.explanation) lines.push('The request also carried an explanation by the requester (not repeated here).');
  if (d.reason) lines.push(`In the requester's own words (not verified): ${d.reason}`);
  return {
    type: 'simple',
    title: `Expired: ${d.title}`.slice(0, 200),
    text: lines.join('\n').slice(0, 4000),
    priority: 'medium',
    visibility: 'private',
    publicTitle: EXPIRED_NOTICE_PUBLIC_TITLE,
  };
}
