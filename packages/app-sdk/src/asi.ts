/**
 * `osClient.asi`: facts about the operating system this desktop runs on,
 * through the Aura System Interface (ASI, ADR 0043). Read-only.
 *
 *   const d = await osClient.asi.describe();
 *   if (d.available) {
 *     const info = await osClient.asi.osInfo();   // { prettyName, kernelRelease, hostname, … }
 *   }
 *
 * Needs `asi.os.read` in app.manifest.json `permissions` (declaring it is
 * enough). Each call asks AuraOS for a single-use ticket through the page's
 * App Host gateway (`POST /_aura/os/api/os/asi/ticket/<operation>`); the
 * kernel decides for this app instance. The page then hands the ticket to the
 * desktop Shell (AuraChannel `aura.asi.request`), which checks it belongs to
 * this window's app and asks the native host.
 *
 * Absence is normal: in an ordinary browser, outside an App Host page, or
 * when the Shell does not answer within the timeout (an older Shell),
 * `describe()` resolves `{ available: false, code: 'provider-unavailable' }`
 * and `osInfo()` rejects with that code. Nothing throws at import, and
 * nothing waits forever.
 *
 * Capability is not permission: `describe()` says what the host offers;
 * a missing permission is the code `permission-denied`. Refusals are
 * `AsiError`s (an `OsError`) with a stable ASI `code` and `category`; read the
 * code, never the message.
 */
import {
  asAsiDescribe, asAsiOsInfo, asAsiRefusal, asiRefusal,
  type AsiDescribe, type AsiOperation, type AsiOsInfo, type AsiRefusal, type AsiRefusalCode, type AsiErrorCategory,
} from '@aura/core/asi';
import { isFromShell, postToShell } from './channel.js';
import { appHostRuntime, isBrowser, osAuthHeaders, osBase } from './os-auth.js';
import { OsError } from './errors.js';

export type { AsiDescribe, AsiOsInfo, AsiRefusalCode, AsiErrorCategory } from '@aura/core/asi';
export type { AsiAvailability, AsiModule, AsiProvider, AsiTarget } from '@aura/core/asi';

/** How long the Shell may take to answer one request before it counts as `provider-unavailable`. */
export const ASI_SHELL_TIMEOUT_MS = 8_000;

/** An ASI refusal. `code` is the stable ASI code; `category` what the app may do about it. */
export class AsiError extends OsError {
  declare readonly code: AsiRefusalCode;
  readonly asiCategory: AsiErrorCategory;
  constructor(refusal: AsiRefusal, status = 0) {
    super(status, refusal.code, refusal.message || refusal.code);
    this.name = 'AsiError';
    this.asiCategory = refusal.category;
  }
}

export type AsiDescribeResult =
  | ({ available: true } & AsiDescribe)
  | { available: false; code: AsiRefusalCode };

export interface AsiOptions {
  /** Default `ASI_SHELL_TIMEOUT_MS`. */
  timeoutMs?: number;
}

type Answer = { ok: true; value: unknown } | { ok: false; refusal: AsiRefusal };

function requestId(): string {
  const c = globalThis.crypto;
  return c?.randomUUID ? c.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

const unavailable = (why: string): Answer => ({ ok: false, refusal: asiRefusal('provider-unavailable', why) });

/** The kernel's ticket for `operation`, or the refusal. */
async function ticketFor(operation: AsiOperation): Promise<{ ticket: string } | Answer> {
  const url = `${osBase({ mode: 'relative' })}/api/os/asi/ticket/${encodeURIComponent(operation)}`;
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...osAuthHeaders(url) }, body: '{}' });
  } catch {
    return unavailable('AuraOS did not answer');
  }
  const body = await res.json().catch(() => null) as { ticket?: unknown; error?: unknown; message?: unknown } | null;
  if (res.ok && typeof body?.ticket === 'string') return { ticket: body.ticket };
  const message = typeof body?.message === 'string' ? body.message : '';
  // The edge (`gateway-denied`) and the kernel (`permission-denied`) refuse the same way for the app.
  if (res.status === 403) return { ok: false, refusal: asiRefusal('permission-denied', message || 'asi permission missing') };
  if (res.status === 404) return { ok: false, refusal: asiRefusal('unsupported-operation', message || `${operation} is not available to apps`) };
  return unavailable(message || `ticket refused (${res.status})`);
}

/** Hand the ticket to the Shell and wait for its one answer, at most `timeoutMs`. */
function askShell(operation: AsiOperation, ticket: string, timeoutMs: number): Promise<Answer> {
  const id = requestId();
  return new Promise((resolve) => {
    let done = false;
    const finish = (a: Answer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(a);
    };
    const onMessage = (ev: MessageEvent) => {
      if (!isFromShell(ev)) return;
      const d = ev.data as { type?: unknown; requestId?: unknown; ok?: unknown; value?: unknown; refusal?: unknown } | null;
      if (!d || d.type !== 'aura.asi.result' || d.requestId !== id) return;
      if (d.ok === true) finish({ ok: true, value: d.value });
      else finish({ ok: false, refusal: asAsiRefusal(d.refusal) ?? asiRefusal('provider-unavailable', 'malformed answer') });
    };
    const timer = setTimeout(() => finish(unavailable('the Shell did not answer')), timeoutMs);
    window.addEventListener('message', onMessage);
    postToShell({ type: 'aura.asi.request', requestId: id, operation, params: {}, ticket });
  });
}

async function call(operation: AsiOperation, opts: AsiOptions): Promise<Answer> {
  if (!isBrowser() || !appHostRuntime()) return unavailable('ASI needs an App Host page inside AuraOS');
  const t = await ticketFor(operation);
  if (!('ticket' in t)) return t;
  return askShell(operation, t.ticket, opts.timeoutMs ?? ASI_SHELL_TIMEOUT_MS);
}

export class AsiApi {
  /**
   * What the host's ASI provider offers: its modules and each operation's
   * availability. Never rejects: `{ available: false, code }` when there is
   * no provider, the Shell does not answer, or the app may not ask
   * (`permission-denied`).
   */
  async describe(opts: AsiOptions = {}): Promise<AsiDescribeResult> {
    const a = await call('describe', opts);
    if (!a.ok) return { available: false, code: a.refusal.code };
    const d = asAsiDescribe(a.value);
    return d ? { available: true, ...d } : { available: false, code: 'invalid-request' };
  }

  /** `os.info` of the host. Rejects with an `AsiError` (stable `code`). */
  async osInfo(opts: AsiOptions = {}): Promise<AsiOsInfo> {
    const a = await call('os.info', opts);
    if (!a.ok) throw new AsiError(a.refusal);
    const v = a.value as { target?: { id?: unknown } } | null;
    const info = asAsiOsInfo(a.value, typeof v?.target?.id === 'string' ? v.target.id : '');
    if (!info) throw new AsiError(asiRefusal('invalid-request', 'malformed os.info answer'));
    return info;
  }
}
