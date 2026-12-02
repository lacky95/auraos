/**
 * Native connectors — optional discovery of the ADI and ASI providers a
 * native host offers to the Web Shell.
 *
 * Aura Native (a native C++/CEF host) can expose an Aura Desktop Interface
 * (ADI, one graphical session) and an Aura System Interface (ASI, one
 * operating-system instance) provider. The host injects one query function,
 * `window.auraNativeQuery`, into top-level documents (never into frames). Its
 * presence says nothing about trust: the host checks every request itself
 * (caller browser, main frame, exact trusted origin). In an ordinary
 * browser the function does not exist: `isSupported()` is false and nothing
 * here sends a request or renders anything.
 *
 * The two interfaces are discovered and used independently: one may be
 * missing or refuse while the other works. Capability support says what a
 * provider can do, never what this caller may do; the host decides that per
 * request. The contracts (shapes, codes, categories) are the leaf files
 * `@aura/core/adi` and `@aura/core/asi`; this module only transports them.
 */
import {
  ADI_INTERFACE, ADI_VERSION, adiRefusal, asAdiDescribe, asAdiRefusal,
  type AdiDescribe, type AdiRefusal, type AdiSessionInfo,
} from '@aura/core/adi';
import {
  ASI_INTERFACE, ASI_VERSION, asiRefusal, asAsiDescribe, asAsiRefusal,
  type AsiDescribe, type AsiOsInfo, type AsiRefusal,
} from '@aura/core/asi';

/** How long one request may take before it counts as `provider-unavailable`. */
export const NATIVE_QUERY_TIMEOUT_MS = 3000;

interface QueryArgs {
  request: string;
  onSuccess: (response: string) => void;
  onFailure: (errorCode: number, errorMessage: string) => void;
}
type QueryFn = (args: QueryArgs) => number;
type CancelFn = (id: number) => void;

function queryFn(): QueryFn | null {
  if (typeof window === 'undefined') return null;
  const q = (window as { auraNativeQuery?: unknown }).auraNativeQuery;
  return typeof q === 'function' ? (q as QueryFn) : null;
}

/** True when this document runs in a native host that offers connectors. */
export function isSupported(): boolean {
  return queryFn() !== null;
}

type Answer = { ok: true; value: unknown } | { ok: false; code: number; text: string };

/** One request over the host bridge; never throws, never waits past the timeout. */
function send(request: Record<string, unknown>, timeoutMs: number): Promise<Answer> {
  const q = queryFn();
  if (!q) return Promise.resolve({ ok: false, code: -1, text: '' });
  return new Promise((resolve) => {
    let done = false;
    let id = 0;
    const finish = (a: Answer) => { if (!done) { done = true; clearTimeout(timer); resolve(a); } };
    const timer = setTimeout(() => {
      const cancel = (window as { auraNativeQueryCancel?: unknown }).auraNativeQueryCancel;
      if (typeof cancel === 'function' && id) (cancel as CancelFn)(id);
      finish({ ok: false, code: -1, text: '' });
    }, timeoutMs);
    try {
      id = q({
        request: JSON.stringify(request),
        onSuccess: (response) => {
          try { finish({ ok: true, value: JSON.parse(response) }); } catch { finish({ ok: false, code: -1, text: '' }); }
        },
        onFailure: (code, text) => finish({ ok: false, code, text }),
      });
    } catch {
      finish({ ok: false, code: -1, text: '' });
    }
  });
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

/** The state of one interface after discovery. */
export type ProviderState<D, R> =
  | { status: 'absent' }
  | { status: 'available'; describe: D }
  | { status: 'refused'; refusal: R };

export interface NativeConnectors {
  adi: ProviderState<AdiDescribe, AdiRefusal>;
  asi: ProviderState<AsiDescribe, AsiRefusal>;
}

const TIMED_OUT = 'no answer from the native host';

async function describeAdi(timeoutMs: number): Promise<NativeConnectors['adi']> {
  const a = await send({ interface: ADI_INTERFACE, version: ADI_VERSION, operation: 'describe' }, timeoutMs);
  if (a.ok) {
    const d = asAdiDescribe(a.value);
    return d ? { status: 'available', describe: d } : { status: 'refused', refusal: adiRefusal('invalid-request', 'malformed describe answer') };
  }
  const r = asAdiRefusal(parseJson(a.text));
  return { status: 'refused', refusal: r ?? adiRefusal('provider-unavailable', a.text || TIMED_OUT) };
}

async function describeAsi(timeoutMs: number): Promise<NativeConnectors['asi']> {
  const a = await send({ interface: ASI_INTERFACE, version: ASI_VERSION, operation: 'describe' }, timeoutMs);
  if (a.ok) {
    const d = asAsiDescribe(a.value);
    return d ? { status: 'available', describe: d } : { status: 'refused', refusal: asiRefusal('invalid-request', 'malformed describe answer') };
  }
  const r = asAsiRefusal(parseJson(a.text));
  return { status: 'refused', refusal: r ?? asiRefusal('provider-unavailable', a.text || TIMED_OUT) };
}

/**
 * Asks the host for both providers, independently. In an ordinary browser it
 * returns `absent` for both without sending anything.
 */
export async function discover(timeoutMs = NATIVE_QUERY_TIMEOUT_MS): Promise<NativeConnectors> {
  if (!isSupported()) return { adi: { status: 'absent' }, asi: { status: 'absent' } };
  const [adi, asi] = await Promise.all([describeAdi(timeoutMs), describeAsi(timeoutMs)]);
  return { adi, asi };
}

/** `session.info` for the ADI target named by `describe`; null when refused or malformed. */
export async function adiSessionInfo(target: string, timeoutMs = NATIVE_QUERY_TIMEOUT_MS): Promise<AdiSessionInfo | null> {
  const a = await send({ interface: ADI_INTERFACE, version: ADI_VERSION, operation: 'session.info', target }, timeoutMs);
  if (!a.ok || !a.value || typeof a.value !== 'object') return null;
  const v = a.value as Partial<AdiSessionInfo>;
  if (v.target?.id !== target || typeof v.sessionType !== 'string' || !Array.isArray(v.outputs)) return null;
  return v as AdiSessionInfo;
}

/** `os.info` for the ASI target named by `describe`; null when refused or malformed. */
export async function asiOsInfo(target: string, timeoutMs = NATIVE_QUERY_TIMEOUT_MS): Promise<AsiOsInfo | null> {
  const a = await send({ interface: ASI_INTERFACE, version: ASI_VERSION, operation: 'os.info', target }, timeoutMs);
  if (!a.ok || !a.value || typeof a.value !== 'object') return null;
  const v = a.value as Partial<AsiOsInfo>;
  if (v.target?.id !== target || typeof v.prettyName !== 'string' || typeof v.kernelRelease !== 'string') return null;
  return v as AsiOsInfo;
}
