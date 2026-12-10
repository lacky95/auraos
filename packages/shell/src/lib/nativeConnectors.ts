/**
 * Native connectors — optional discovery of the ANDI and ASI providers a
 * native host offers to the Web Shell.
 *
 * Aura Native (a native C++/CEF host) can expose an Aura Desktop Interface
 * (ANDI, one graphical session) and an Aura System Interface (ASI, one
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
 * `@aura/core/andi` and `@aura/core/asi`; this module only transports them.
 */
import {
  ANDI_INTERFACE, ANDI_OPERATION_SINCE, andiRefusal, andiSceneNeedsVersion3, asAndiAppearanceResult, asAndiDescribe, asAndiPresentationEvent, asAndiRefusal,
  type AndiAppearanceApplyRequest, type AndiAppearanceResult, type AndiDescribe, type AndiOperation, type AndiPresentationEvent, type AndiRefusal, type AndiScene, type AndiSessionInfo,
} from '@aura/core/andi';
import {
  ASI_INTERFACE, ASI_OPERATION_SINCE, ASI_VERSION, asiRefusal, asAsiDescribe, asAsiOsInfo, asAsiRefusal,
  type AsiDescribe, type AsiOperation, type AsiOsInfo, type AsiRefusal,
} from '@aura/core/asi';

/** How long one request may take before it counts as `provider-unavailable`. */
export const NATIVE_QUERY_TIMEOUT_MS = 3000;

interface QueryArgs {
  request: string;
  /** Keep the query open: `onSuccess` runs once per message until it is cancelled or fails. */
  persistent?: boolean;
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

/**
 * One request over the host bridge; never throws, never waits past the
 * timeout. Exported for the temporary development launcher
 * (lib/presentation/devLauncher.ts), which is not an ANDI/ASI interface.
 */
export function queryNative(request: Record<string, unknown>, timeoutMs = NATIVE_QUERY_TIMEOUT_MS): Promise<NativeAnswer> {
  return send(request, timeoutMs);
}
export type NativeAnswer = Answer;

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
  andi: ProviderState<AndiDescribe, AndiRefusal>;
  asi: ProviderState<AsiDescribe, AsiRefusal>;
}

const TIMED_OUT = 'no answer from the native host';

/** An ANDI request, sent with the version that introduced its operation (a version-1 provider keeps working). */
function andiRequest(operation: AndiOperation, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { interface: ANDI_INTERFACE, version: ANDI_OPERATION_SINCE[operation], operation, ...fields };
}

async function describeAndi(timeoutMs: number): Promise<NativeConnectors['andi']> {
  const a = await send(andiRequest('describe'), timeoutMs);
  if (a.ok) {
    const d = asAndiDescribe(a.value);
    return d ? { status: 'available', describe: d } : { status: 'refused', refusal: andiRefusal('invalid-request', 'malformed describe answer') };
  }
  const r = asAndiRefusal(parseJson(a.text));
  return { status: 'refused', refusal: r ?? andiRefusal('provider-unavailable', a.text || TIMED_OUT) };
}

/**
 * An ASI request sent with the version that introduced its operation, so a
 * version-1 host keeps answering the Shell's own About dialog. Apps get the
 * current version through `asiCall`.
 */
function asiRequest(operation: AsiOperation, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { interface: ASI_INTERFACE, version: ASI_OPERATION_SINCE[operation], operation, ...fields };
}

async function describeAsi(timeoutMs: number): Promise<NativeConnectors['asi']> {
  const a = await send(asiRequest('describe'), timeoutMs);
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
  if (!isSupported()) return { andi: { status: 'absent' }, asi: { status: 'absent' } };
  const [andi, asi] = await Promise.all([describeAndi(timeoutMs), describeAsi(timeoutMs)]);
  return { andi, asi };
}

/** `session.info` for the ANDI target named by `describe`; null when refused or malformed. */
export async function andiSessionInfo(target: string, timeoutMs = NATIVE_QUERY_TIMEOUT_MS): Promise<AndiSessionInfo | null> {
  const a = await send(andiRequest('session.info', { target }), timeoutMs);
  if (!a.ok || !a.value || typeof a.value !== 'object') return null;
  const v = a.value as Partial<AndiSessionInfo>;
  if (v.target?.id !== target || typeof v.sessionType !== 'string' || !Array.isArray(v.outputs)) return null;
  return v as AndiSessionInfo;
}

/** `os.info` for the ASI target named by `describe`; null when refused or malformed. */
export async function asiOsInfo(target: string, timeoutMs = NATIVE_QUERY_TIMEOUT_MS): Promise<AsiOsInfo | null> {
  const a = await send(asiRequest('os.info', { target }), timeoutMs);
  return a.ok ? asAsiOsInfo(a.value, target) : null;
}

export type AsiCallResult = { ok: true; value: AsiDescribe | AsiOsInfo } | { ok: false; refusal: AsiRefusal };

/**
 * One ASI operation at the current contract version, for an app (lib/asiChannel.ts).
 * The interface is fixed to `asi` and `operation` is one of the contract's;
 * nothing else can be sent through here. A host that only speaks an older
 * version (`unsupported-version`) is asked again at the operation's own
 * version; the answer is read by the contract's readers either way.
 * `timeoutMs` bounds the whole call, retry included (each request at most
 * `NATIVE_QUERY_TIMEOUT_MS`). Never throws; without a host, or without a
 * well-formed refusal, it refuses `provider-unavailable` with a fixed
 * message: the host's own failure text never reaches an app.
 */
export async function asiCall(
  operation: AsiOperation, target: string | undefined, timeoutMs = NATIVE_QUERY_TIMEOUT_MS,
): Promise<AsiCallResult> {
  if (!isSupported()) return { ok: false, refusal: asiRefusal('provider-unavailable', 'no native host') };
  const deadline = Date.now() + timeoutMs;
  const budget = () => Math.min(NATIVE_QUERY_TIMEOUT_MS, deadline - Date.now());
  const fields = target === undefined ? {} : { target };
  let a = await send({ interface: ASI_INTERFACE, version: ASI_VERSION, operation, ...fields }, Math.max(0, budget()));
  if (!a.ok && asAsiRefusal(parseJson(a.text))?.code === 'unsupported-version' && ASI_OPERATION_SINCE[operation] < ASI_VERSION) {
    const ms = budget();
    a = ms > 0 ? await send(asiRequest(operation, fields), ms) : { ok: false, code: -1, text: '' };
  }
  if (!a.ok) return { ok: false, refusal: asAsiRefusal(parseJson(a.text)) ?? asiRefusal('provider-unavailable', 'no ASI answer from the native host') };
  const value = operation === 'describe' ? asAsiDescribe(a.value) : asAsiOsInfo(a.value, target ?? '');
  return value ? { ok: true, value } : { ok: false, refusal: asiRefusal('invalid-request', `malformed ${operation} answer`) };
}

// ---- ANDI presentation (ANDI 2 and 3) ---------------------------------------
//
// Used by the Shell's scene publisher (lib/presentation). Only meaningful when
// `describe` reported the capabilities; `presentationSupport` reads them.

/** Which presentation capabilities the ANDI provider declared. */
export interface PresentationSupport {
  scene: boolean;
  /**
   * ANDI 3 native windows: the window events, `presentation.bindWindow` and
   * `presentation.windowState`, and scene surfaces with a full rect plus
   * `clip`. False for an ANDI 2 provider, which keeps getting clipped rects.
   */
  windows: boolean;
  /**
   * ANDI 4 window hierarchy (additive, `presentation.hierarchy`, Aura Native
   * ADR 0076): the provider sends `child-surfaces` (dialog and popup extents,
   * modal state) and the optional `opener` of `window-opened`. Only together
   * with `windows`.
   */
  hierarchy: boolean;
}

export function presentationSupport(andi: NativeConnectors['andi']): PresentationSupport {
  if (andi.status !== 'available') return { scene: false, windows: false, hierarchy: false };
  const caps = andi.describe.capabilities;
  const scene = caps['presentation.scene'] === 'supported';
  const windows = scene && andi.describe.version >= 3 && caps['presentation.windows'] === 'supported';
  const hierarchy = windows && andi.describe.version >= 4 && caps['presentation.hierarchy'] === 'supported';
  return { scene, windows, hierarchy };
}

export type PresentationResult<T> = { ok: true; value: T } | { ok: false; refusal: AndiRefusal };

function refusalOf(a: Extract<Answer, { ok: false }>): AndiRefusal {
  return asAndiRefusal(parseJson(a.text)) ?? andiRefusal('provider-unavailable', a.text || TIMED_OUT);
}

/**
 * `presentation.apply`: resolves once the provider reports the scene
 * applied. A scene with ANDI 3 fields (`clip`) is sent with version 3; the
 * caller only builds one for an ANDI 3 provider (`PresentationSupport.windows`).
 */
export async function presentationApply(target: string, scene: AndiScene, timeoutMs = NATIVE_QUERY_TIMEOUT_MS): Promise<PresentationResult<{ serial: number }>> {
  const request = andiRequest('presentation.apply', { target, scene });
  if (andiSceneNeedsVersion3(scene)) request['version'] = 3;
  const a = await send(request, timeoutMs);
  if (!a.ok) return { ok: false, refusal: refusalOf(a) };
  const serial = (a.value as { serial?: unknown } | null)?.serial;
  if (typeof serial !== 'number') return { ok: false, refusal: andiRefusal('invalid-request', 'malformed apply answer') };
  return { ok: true, value: { serial } };
}

/** `presentation.close`: asks the surface bound to `id` to close. */
export async function presentationClose(target: string, id: string, timeoutMs = NATIVE_QUERY_TIMEOUT_MS): Promise<PresentationResult<Record<string, never>>> {
  const a = await send(andiRequest('presentation.close', { target, id }), timeoutMs);
  return a.ok ? { ok: true, value: {} } : { ok: false, refusal: refusalOf(a) };
}

/** `presentation.bindWindow` (ANDI 3): make an announced independent window the main window of activity `id`. */
export async function presentationBindWindow(target: string, window: string, id: string, timeoutMs = NATIVE_QUERY_TIMEOUT_MS): Promise<PresentationResult<Record<string, never>>> {
  const a = await send(andiRequest('presentation.bindWindow', { target, window, id }), timeoutMs);
  return a.ok ? { ok: true, value: {} } : { ok: false, refusal: refusalOf(a) };
}

/** `presentation.windowState` (ANDI 3): how the Layout Manager shows activity `id` (its window's own controls follow). */
export async function presentationWindowState(
  target: string, id: string, state: { maximized: boolean; fullscreen: boolean }, timeoutMs = NATIVE_QUERY_TIMEOUT_MS,
): Promise<PresentationResult<Record<string, never>>> {
  const a = await send(andiRequest('presentation.windowState', { target, id, maximized: state.maximized, fullscreen: state.fullscreen }), timeoutMs);
  return a.ok ? { ok: true, value: {} } : { ok: false, refusal: refusalOf(a) };
}

/**
 * `presentation.subscribe`: one persistent query; `onEvent` runs for every
 * well-formed event (malformed ones are dropped), `onEnd` once when the
 * provider ends the stream or refuses it. Returns the cancel function. In an
 * ordinary browser it ends at once with `provider-unavailable`.
 */
export function presentationSubscribe(
  target: string,
  onEvent: (event: AndiPresentationEvent) => void,
  onEnd: (refusal: AndiRefusal) => void,
): () => void {
  const q = queryFn();
  if (!q) { onEnd(andiRefusal('provider-unavailable', 'no native host')); return () => undefined; }
  let ended = false;
  let id = 0;
  const end = (r: AndiRefusal) => { if (!ended) { ended = true; onEnd(r); } };
  try {
    id = q({
      request: JSON.stringify(andiRequest('presentation.subscribe', { target })),
      persistent: true,
      onSuccess: (response) => {
        if (ended) return;
        const ev = asAndiPresentationEvent(parseJson(response));
        if (ev) onEvent(ev);
      },
      onFailure: (code, text) => end(refusalOf({ ok: false, code, text })),
    });
  } catch {
    end(andiRefusal('provider-unavailable', 'the native host refused the subscription'));
  }
  return () => {
    if (ended) return;
    ended = true;
    const cancel = (window as { auraNativeQueryCancel?: unknown }).auraNativeQueryCancel;
    if (typeof cancel === 'function' && id) (cancel as CancelFn)(id);
  };
}

// ---- ANDI appearance (ANDI 4) ---------------------------------------------------
//
// Used by lib/nativeAppearance.ts, only when `describe` declared `appearance`.

/** True when the ANDI provider can apply the Aura appearance to native applications. */
export function appearanceSupported(andi: NativeConnectors['andi']): boolean {
  return andi.status === 'available' && andi.describe.version >= ANDI_OPERATION_SINCE['appearance.apply']
    && andi.describe.capabilities['appearance'] === 'supported';
}

type AppearanceFields = Omit<AndiAppearanceApplyRequest, 'interface' | 'version' | 'operation' | 'target'>;

function appearanceResult(a: Answer): PresentationResult<AndiAppearanceResult> {
  if (!a.ok) return { ok: false, refusal: refusalOf(a) };
  const r = asAndiAppearanceResult(a.value);
  return r ? { ok: true, value: r } : { ok: false, refusal: andiRefusal('invalid-request', 'malformed appearance answer') };
}

/** `appearance.apply` (ANDI 4): the full appearance; the answer says what applied live, after a restart, or not at all. */
export async function appearanceApply(target: string, fields: AppearanceFields, timeoutMs = NATIVE_QUERY_TIMEOUT_MS): Promise<PresentationResult<AndiAppearanceResult>> {
  return appearanceResult(await send(andiRequest('appearance.apply', { ...fields, target }), timeoutMs));
}

/** `appearance.reset` (ANDI 4): native applications return to their own defaults. */
export async function appearanceReset(target: string, timeoutMs = NATIVE_QUERY_TIMEOUT_MS): Promise<PresentationResult<AndiAppearanceResult>> {
  return appearanceResult(await send(andiRequest('appearance.reset', { target }), timeoutMs));
}
