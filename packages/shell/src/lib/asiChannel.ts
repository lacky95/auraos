/**
 * The Shell's ASI handler for apps (ADR 0043): AuraChannel
 * `aura.asi.request {requestId, operation, params, ticket}` from an app window
 * → `aura.asi.result {requestId, ok, value | refusal}`.
 *
 *   1. `operation` must be in the ASI contract leaf's permission table (the
 *      only list; lib/asiTickets.ts `isTicketableOperation`);
 *   2. the desktop session redeems the ticket server-side
 *      (`POST /api/os/asi/redeem`): it must exist, be unspent and unexpired;
 *   3. the ticket must name the sending window's app (`approvalBelongsToSender`,
 *      D49: the frame's app, never one the message claims) and this operation;
 *   4. the Shell sends the request with `interface: 'asi'` fixed
 *      (nativeConnectors `asiCall`): ADI presentation and the development
 *      launcher are not reachable from here.
 * `auraChannelShell.ts` already admits this type only from an App Host window
 * itself (APP_WINDOW_ONLY). Every refusal is a stable ASI code: a ticket that
 * fails 2 or 3 is `permission-denied`; no host is `provider-unavailable`.
 */
import { asiRefusal, type AsiRefusal } from '@aura/core/asi';
import { approvalBelongsToSender, onAuraChannel, replyTo, type AuraChannelEvent, type ChannelSender } from './auraChannelShell.ts';
import { asiCall, type AsiCallResult } from './nativeConnectors.ts';
import { isTicketableOperation } from './asiTickets.ts';

export interface AsiTicketView {
  appId: string;
  instanceId: string;
  operation: string;
}

export interface AsiChannelDeps {
  redeem(ticket: string): Promise<AsiTicketView | null>;
  call: typeof asiCall;
}

type Answer = { ok: true; value: unknown } | { ok: false; refusal: AsiRefusal };

const MAX_ID = 128;

/** The answer for one verified `aura.asi.request` from `sender`. */
export async function answerAsiRequest(
  data: Record<string, unknown>, sender: ChannelSender<unknown>, deps: AsiChannelDeps,
): Promise<Answer> {
  const { operation, ticket, params } = data;
  if (!isTicketableOperation(operation)) return { ok: false, refusal: asiRefusal('unsupported-operation', 'not an operation apps can reach') };
  if (typeof ticket !== 'string' || !ticket || ticket.length > 256) return { ok: false, refusal: asiRefusal('permission-denied', 'no ticket') };
  if (params !== undefined && (!params || typeof params !== 'object' || Array.isArray(params))) {
    return { ok: false, refusal: asiRefusal('invalid-request', 'params must be an object') };
  }
  const view = await deps.redeem(ticket).catch(() => null);
  if (!view || !approvalBelongsToSender(sender, view.appId) || view.operation !== operation) {
    return { ok: false, refusal: asiRefusal('permission-denied', 'the ticket is not this app\'s for this operation, or it was used or expired') };
  }
  let target: string | undefined;
  if (operation !== 'describe') {
    const t = (params as { target?: unknown } | undefined)?.target;
    if (t !== undefined && typeof t !== 'string') return { ok: false, refusal: asiRefusal('invalid-request', 'target must be a string') };
    if (typeof t === 'string') target = t;
    else {
      // The provider serves one target; without one named, the one it describes.
      const d = await deps.call('describe', undefined);
      if (!d.ok) return d;
      target = d.value.target.id;
    }
  }
  const r: AsiCallResult = await deps.call(operation, target);
  return r;
}

async function liveRedeem(ticket: string): Promise<AsiTicketView | null> {
  const r = await fetch('/api/os/asi/redeem', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket }),
  }).catch(() => null);
  if (!r?.ok) return null;
  const b = await r.json().catch(() => null) as Partial<AsiTicketView> | null;
  return b && typeof b.appId === 'string' && typeof b.instanceId === 'string' && typeof b.operation === 'string'
    ? { appId: b.appId, instanceId: b.instanceId, operation: b.operation } : null;
}

let installed = false;

/** Answer `aura.asi.request` from app windows. Once per desktop. */
export function installAsiChannel(deps: AsiChannelDeps = { redeem: liveRedeem, call: asiCall }): void {
  if (installed) return;
  installed = true;
  onAuraChannel('aura.asi.request', (ev: AuraChannelEvent) => {
    const requestId = ev.data['requestId'];
    if (typeof requestId !== 'string' || !requestId || requestId.length > MAX_ID) return;
    void answerAsiRequest(ev.data, ev.sender, deps)
      .catch(() => ({ ok: false as const, refusal: asiRefusal('provider-unavailable', 'the request failed') }))
      .then((a) => replyTo(ev, { type: 'aura.asi.result', requestId, ...a }));
  });
}
