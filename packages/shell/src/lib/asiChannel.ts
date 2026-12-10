/**
 * The Shell's ASI handler for apps (ADR 0043): AuraChannel
 * `aura.asi.request {requestId, operation, params, ticket}` from an app window
 * → `aura.asi.result {requestId, ok, value | refusal}`.
 *
 *   1. `operation` must be in the ASI contract leaf's permission table (the
 *      only list; lib/asiTickets.ts `isTicketableOperation`);
 *   2. the sending window must be an App Host frame whose app and instance the
 *      Shell knows (from the frame, never from the message);
 *   3. the desktop session redeems the ticket server-side
 *      (`POST /api/os/asi/redeem`), naming that app, instance and operation:
 *      the kernel spends it only when it is theirs, unspent and unexpired, so
 *      a ticket sent from the wrong window is neither used nor burnt;
 *   4. the Shell sends the request with `interface: 'asi'` fixed
 *      (nativeConnectors `asiCall`): ANDI presentation and the development
 *      launcher are not reachable from here.
 * `auraChannelShell.ts` already admits this type only from an App Host window
 * itself (APP_WINDOW_ONLY). Every refusal is a stable ASI code: a ticket that
 * fails 2 or 3 is `permission-denied`; no host is `provider-unavailable`.
 *
 * Time: the whole chain (redeem, then at most a `describe` and the call) is
 * bounded by `ASI_CHAIN_BUDGET_MS`, well inside the SDK's own deadline, so an
 * app gets this answer rather than its timeout. The target the provider
 * described is kept for this Shell page (a reload starts afresh) and dropped
 * when the provider stops answering or no longer knows it (a new provider).
 */
import { asiRefusal, type AsiDescribe, type AsiRefusal } from '@aura/core/asi';
import { approvalBelongsToSender, onAuraChannel, replyTo, type AuraChannelEvent, type ChannelSender } from './auraChannelShell.ts';
import { asiCall, type AsiCallResult } from './nativeConnectors.ts';
import { isTicketableOperation } from './asiTickets.ts';

export interface AsiTicketView {
  appId: string;
  instanceId: string;
  operation: string;
}

/** Who must own a ticket for it to be spent: the sending window's app and instance, and the operation. */
export interface AsiTicketExpectation {
  appId: string;
  instanceId: string;
  operation: string;
}

export interface AsiChannelDeps {
  redeem(ticket: string, expected: AsiTicketExpectation, timeoutMs: number): Promise<AsiTicketView | null>;
  call(operation: Parameters<typeof asiCall>[0], target: string | undefined, timeoutMs: number): Promise<AsiCallResult>;
  /** The target id the provider last described; `id: null` asks again. One per Shell page. */
  targetCache: { id: string | null };
  now?(): number;
}

type Answer = { ok: true; value: unknown } | { ok: false; refusal: AsiRefusal };

const MAX_ID = 128;
/** The longest target id an app may name (the same bound as a ticket's subject). */
export const MAX_ASI_TARGET_LENGTH = 128;
/** The whole Shell chain for one request: redeem, at most one `describe`, the call (SDK deadline: 8 s). */
export const ASI_CHAIN_BUDGET_MS = 5_500;
/** The redeem's share of the budget. */
export const ASI_REDEEM_TIMEOUT_MS = 2_000;

const timedOut = (): Answer => ({ ok: false, refusal: asiRefusal('provider-unavailable', 'no answer in time') });
const denied = (): Answer => ({
  ok: false, refusal: asiRefusal('permission-denied', 'the ticket is not this app window\'s for this operation, or it was used or expired'),
});

/** The answer for one verified `aura.asi.request` from `sender`. */
export async function answerAsiRequest(
  data: Record<string, unknown>, sender: ChannelSender<unknown>, deps: AsiChannelDeps,
): Promise<Answer> {
  const now = deps.now ?? Date.now;
  const deadline = now() + ASI_CHAIN_BUDGET_MS;
  const left = () => deadline - now();
  const { operation, ticket, params } = data;
  if (!isTicketableOperation(operation)) return { ok: false, refusal: asiRefusal('unsupported-operation', 'not an operation apps can reach') };
  if (typeof ticket !== 'string' || !ticket || ticket.length > 256) return { ok: false, refusal: asiRefusal('permission-denied', 'no ticket') };
  if (params !== undefined && (!params || typeof params !== 'object' || Array.isArray(params))) {
    return { ok: false, refusal: asiRefusal('invalid-request', 'params must be an object') };
  }
  let target: string | undefined;
  if (operation !== 'describe') {
    const t = (params as { target?: unknown } | undefined)?.target;
    if (t !== undefined && (typeof t !== 'string' || !t || t.length > MAX_ASI_TARGET_LENGTH)) {
      return { ok: false, refusal: asiRefusal('invalid-request', `target must be a string of 1 to ${MAX_ASI_TARGET_LENGTH} characters`) };
    }
    target = t;
  }
  // The window's own app and instance (the frame's, set by the Shell), never ones the message names.
  const appId = sender.direct ? sender.frame?.appId : null;
  const instanceId = sender.direct ? sender.frame?.instanceId : null;
  if (!appId || !instanceId) return denied();
  const view = await deps.redeem(ticket, { appId, instanceId, operation }, Math.min(ASI_REDEEM_TIMEOUT_MS, left())).catch(() => null);
  if (!view || !approvalBelongsToSender(sender, view.appId) || view.appId !== appId || view.instanceId !== instanceId || view.operation !== operation) return denied();

  const cache = deps.targetCache;
  const call = async (op: typeof operation, tgt: string | undefined): Promise<AsiCallResult | null> => {
    const ms = left();
    if (ms <= 0) return null;
    const r = await deps.call(op, tgt, ms);
    if (op === 'describe' && r.ok) cache.id = (r.value as AsiDescribe).target.id;
    if (!r.ok && r.refusal.code === 'provider-unavailable') cache.id = null;
    return r;
  };
  if (operation === 'describe' || target !== undefined) return (await call(operation, target)) ?? timedOut();
  // No target named: the one the provider serves, as it described it (kept for this page).
  for (let attempt = 0; attempt < 2; attempt++) {
    const cached = cache.id;
    if (cached === null) {
      const d = await call('describe', undefined);
      if (!d) return timedOut();
      if (!d.ok) return d;
    }
    const id = cache.id;
    if (id === null) return timedOut();
    const r = await call(operation, id);
    if (!r) return timedOut();
    // A cached target the provider no longer knows (a new provider): describe again, once.
    if (!r.ok && r.refusal.code === 'unknown-target' && cached !== null) {
      cache.id = null;
      continue;
    }
    return r;
  }
  return timedOut();
}

/** The live redeem: `POST /api/os/asi/redeem`, aborted after `timeoutMs`; null on any failure. */
export async function liveRedeem(ticket: string, expected: AsiTicketExpectation, timeoutMs: number): Promise<AsiTicketView | null> {
  if (timeoutMs <= 0) return null;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const r = await fetch('/api/os/asi/redeem', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket, ...expected }),
      signal: abort.signal,
    }).catch(() => null);
    if (!r?.ok) return null;
    const b = await r.json().catch(() => null) as Partial<AsiTicketView> | null;
    return b && typeof b.appId === 'string' && typeof b.instanceId === 'string' && typeof b.operation === 'string'
      ? { appId: b.appId, instanceId: b.instanceId, operation: b.operation } : null;
  } finally {
    clearTimeout(timer);
  }
}

let installed = false;

/** Answer `aura.asi.request` from app windows. Once per desktop. */
export function installAsiChannel(deps: AsiChannelDeps = { redeem: liveRedeem, call: asiCall, targetCache: { id: null } }): void {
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
