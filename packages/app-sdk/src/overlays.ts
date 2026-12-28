import { isBrowser, osAuthHeaders, osBase } from './os-auth.js';
import { OsError, statusCode } from './errors.js';
import { postToShell } from './channel.js';
import { parseSse } from './notifications.js';
import { SHELL_ANCHORS, type ShellAnchorId } from './anchors.js';

/**
 * `osClient.shell.overlays`: the Shell Overlay API (owner, 2026-12-23). Ask
 * the shell to draw a highlight, spotlight, arrow, popover, banner or custom
 * box over the desktop, attached to a public shell anchor
 * (`osClient.shell.anchors.ids`), a rect or a side of the screen.
 *
 *   const { overlay } = await os.shell.overlays.create({
 *     type: 'popover',
 *     position: { anchor: 'shell.launcher', placement: 'top' },
 *     content: { mode: 'native', title: 'Start here', body: 'Open the **launcher** to find apps.',
 *                buttons: [{ id: 'next', label: 'Next', primary: true }], step: { index: 1, total: 3 } },
 *     group: 'tour',
 *   });
 *   const r = await os.shell.overlays.waitForInteraction(overlay.id, { timeoutMs: 120_000 });
 *   if (r.status === 'interaction' && r.interaction?.kind === 'button') { … }
 *
 * Requirements: `"permissions": ["shell.overlays"]` in app.manifest.json AND
 * the owner's grant (`aura grant notif-perms <app> shell.overlays`). Anchor
 * ids need nothing extra. The permission grants no flight, DOM,
 * introspection or interaction right.
 *
 * The shell decides the rest: it places and sizes the overlay, draws your
 * app's name and a close control on it, keeps it below every AuraOS dialog
 * and the lock screen (it hides while one is up), and removes it when you
 * remove it, the user closes it (Esc closes a `dismissible` one), its `ttlMs`
 * passes, your instance stops, your app is removed or disabled, or the owner
 * revokes the permission. Titles that claim to be AuraOS or the system are
 * refused. Limits: 8 live overlays per instance, native text 4 KB, HTML
 * 32 KB, frames 120 to 640 px, 30 changes per 10 s.
 *
 * Content modes: `native` (title, markdown body, buttons, a step counter;
 * recommended), `html` (passive HTML, sanitized by the shell: no script, no
 * event handler, no form; links open in a new tab through the shell), and
 * `frame` (a page of your own App Host in a sandboxed frame; inside it,
 * `os.shell.overlays.current()` resizes, closes and sends actions).
 *
 * Identity as in `notifications.ts`: the instance token on the server, the
 * App Host gateway in the browser. Overlays belong to the instance that
 * created them; another app's id answers 404.
 */

// Types (mirror @aura/core presentation/overlays.ts; local so the SDK has no runtime dependency on core).

export type OverlayType = 'highlight' | 'spotlight' | 'popover' | 'arrow' | 'banner' | 'custom';
export type OverlayPlacement =
  | 'top' | 'top-start' | 'top-end' | 'bottom' | 'bottom-start' | 'bottom-end' | 'left' | 'right' | 'center';
export type OverlayOffset = number | { x?: number; y?: number };

export type OverlayPosition =
  /** Next to a public shell anchor. While it is not visible: `fallback` (a viewport placement) or hidden (default). */
  | { anchor: ShellAnchorId; placement?: OverlayPlacement; offset?: OverlayOffset; fallback?: OverlayPlacement | 'hidden' }
  /** A rect in viewport CSS px. */
  | { absolute: { x: number; y: number; w: number; h: number }; placement?: OverlayPlacement; offset?: OverlayOffset }
  /** A side of the screen. */
  | { viewport: OverlayPlacement; offset?: OverlayOffset };

export type OverlayContent =
  | { mode: 'native'; title?: string; body?: string; buttons?: Array<{ id: string; label: string; primary?: boolean }>; step?: { index: number; total: number } }
  | { mode: 'html'; html: string }
  /** `path` on your own App Host, no query or fragment. */
  | { mode: 'frame'; path: string; width: number; height: number };

export interface OverlaySpec {
  type: OverlayType;
  position: OverlayPosition;
  /** Required for popover, banner and custom. */
  content?: OverlayContent;
  /** Esc closes it too (default true). The close control on the shell's chip is always there. */
  dismissible?: boolean;
  /** Spotlight only: clicks outside the hole do not reach the desktop (default false). */
  blockOutside?: boolean;
  /** Removed after this long (1 s to 1 h). */
  ttlMs?: number;
  /** A name for related overlays (the steps of a tour): `removeAll({ group })`. */
  group?: string;
}

export type OverlayPatch = Partial<Omit<OverlaySpec, 'type' | 'content' | 'ttlMs' | 'group'>> & {
  content?: OverlayContent | null;
  ttlMs?: number | null;
  group?: string | null;
};

export type OverlayInteraction =
  | { kind: 'button'; id: string; at: number }
  | { kind: 'action'; id: string; data?: unknown; at: number }
  | { kind: 'anchor-unavailable'; at: number }
  | { kind: 'anchor-available'; at: number };

export type OverlayRemoveReason =
  | 'removed' | 'dismissed' | 'force-hidden' | 'expired' | 'instance-stopped' | 'app-removed' | 'app-disabled' | 'permission-revoked';

export interface Overlay {
  id: string;
  appId: string;
  instanceId: string;
  spec: OverlaySpec & { dismissible: boolean; blockOutside: boolean };
  state: 'active' | 'removed';
  removedReason?: OverlayRemoveReason;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  lastInteraction?: OverlayInteraction;
}

export type OverlayEvent =
  | { type: 'overlay:changed'; id: string; change: 'created' | 'updated' | 'removed'; reason?: OverlayRemoveReason; overlay: Overlay | null }
  | { type: 'overlay:interacted'; id: string; interaction: OverlayInteraction; overlay: Overlay | null };

export interface OverlayWaitResult {
  status: 'interaction' | 'removed' | 'pending';
  overlay: Overlay;
  interaction?: OverlayInteraction;
}

/** Inside an overlay's own frame: talk to the shell about this overlay. */
export interface OverlayFrameHandle {
  readonly id: string;
  /** Ask for a new size (clamped to 120 to 640 px by the shell). */
  resize(width: number, height: number): void;
  /** Close this overlay (as the user closing it). */
  close(): void;
  /** Tell your app something happened (`overlay:interacted` with `kind: 'action'`). `data`: small JSON, at most 2 KB. */
  action(id: string, data?: unknown): void;
}

export class OverlaysError extends OsError {
  constructor(status: number, message: string, details?: unknown, code: string = statusCode(status)) {
    super(status, code, message, details !== undefined ? { details } : {});
    this.name = 'OverlaysError';
  }
}

export interface OverlaysOptions {
  base?: string;
  token?: string;
  fetch?: typeof fetch;
}

const LONG_POLL_S = 25;
/** The frame name the shell gives an overlay's frame. */
export const OVERLAY_FRAME_NAME_PREFIX = 'aura-overlay:';

export class OverlaysApi {
  constructor(private readonly opts: OverlaysOptions = {}) {}

  private base(): string {
    return (this.opts.base ?? osBase()).replace(/\/+$/, '');
  }

  private async call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<{ data: T; res: Response }> {
    const url = `${this.base()}${path}`;
    const res = await (this.opts.fetch ?? fetch)(url, {
      method,
      headers: {
        ...osAuthHeaders(url, { base: this.base(), ...(this.opts.token !== undefined ? { token: this.opts.token } : {}) }),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });
    const text = await res.text();
    let data: unknown;
    try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }
    if (!res.ok) {
      const d = data as { error?: string; message?: string; details?: unknown } | undefined;
      throw new OverlaysError(res.status, `overlays: ${method} ${path} -> ${res.status}: ${d?.message ?? d?.error ?? text}`, d?.details,
        typeof d?.error === 'string' ? d.error : statusCode(res.status));
    }
    return { data: data as T, res };
  }

  /** Draw an overlay. Needs `shell.overlays` (owner-granted). */
  async create(spec: OverlaySpec): Promise<{ overlay: Overlay }> {
    return (await this.call<{ overlay: Overlay }>('POST', '/api/overlays', spec)).data;
  }

  /** Change your overlay (position, content, ...; `null` clears an optional field). */
  async update(id: string, patch: OverlayPatch): Promise<{ overlay: Overlay }> {
    return (await this.call<{ overlay: Overlay }>('PATCH', `/api/overlays/${encodeURIComponent(id)}`, patch)).data;
  }

  /** Remove your overlay. */
  async remove(id: string): Promise<Overlay> {
    return (await this.call<{ overlay: Overlay }>('DELETE', `/api/overlays/${encodeURIComponent(id)}`)).data.overlay;
  }

  /** Remove all your overlays, or one group's. Returns how many went. */
  async removeAll(filter: { group?: string } = {}): Promise<number> {
    const q = filter.group ? `?group=${encodeURIComponent(filter.group)}` : '';
    return (await this.call<{ removed: number }>('DELETE', `/api/overlays${q}`)).data.removed;
  }

  /** Your live overlays. */
  async list(): Promise<Overlay[]> {
    return (await this.call<{ items: Overlay[] }>('GET', '/api/overlays')).data.items;
  }

  /** One of your overlays (for a minute after it went too, with `removedReason`), or null. */
  async get(id: string): Promise<Overlay | null> {
    try {
      return (await this.call<Overlay>('GET', `/api/overlays/${encodeURIComponent(id)}`)).data;
    } catch (err) {
      if (err instanceof OverlaysError && err.status === 404) return null;
      throw err;
    }
  }

  /**
   * Wait for the next interaction (a button, a frame action, the anchor going
   * out of sight or coming back) or for the overlay to go, up to `timeoutMs`
   * (default 60 s). Pass the `at` of the interaction you handled last as
   * `after`, so none in between is missed.
   */
  async waitForInteraction(id: string, opts: { after?: number; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<OverlayWaitResult> {
    const deadline = Date.now() + Math.max(0, opts.timeoutMs ?? 60_000);
    let after = opts.after;
    for (;;) {
      const t = Math.min(LONG_POLL_S, Math.ceil(Math.max(0, deadline - Date.now()) / 1000));
      const qs = `waitFor=interaction&timeout=${t}${after !== undefined ? `&after=${after}` : ''}`;
      const { data, res } = await this.call<Overlay>('GET', `/api/overlays/${encodeURIComponent(id)}?${qs}`, undefined, opts.signal);
      if (data.state !== 'active') return { status: 'removed', overlay: data };
      const li = data.lastInteraction;
      const reason = res.headers.get('X-Aura-Wait-Reason');
      if (li && (after !== undefined ? li.at > after : reason === 'interaction')) return { status: 'interaction', overlay: data, interaction: li };
      if (after === undefined) after = li?.at ?? 0;
      if (Date.now() >= deadline || opts.signal?.aborted) return { status: 'pending', overlay: data };
    }
  }

  /**
   * Live events of your overlays (created, updated, removed with the reason,
   * interactions). Live only: after a reconnect, `list()` again. Returns an
   * unsubscribe function.
   */
  subscribe(handler: (ev: OverlayEvent) => void, opts: { onError?: (err: Error) => void } = {}): () => void {
    let closed = false;
    const url = `${this.base()}/api/overlays/stream`;
    const deliver = (data: string) => {
      try {
        const ev = JSON.parse(data) as OverlayEvent;
        if (typeof ev.type === 'string') handler(ev);
      } catch { /* malformed frame */ }
    };
    if (isBrowser() && typeof EventSource !== 'undefined') {
      const es = new EventSource(url);
      es.onmessage = (e) => deliver(e.data);
      return () => { closed = true; es.close(); };
    }
    let controller: AbortController | null = null;
    let backoff = 500;
    const run = async () => {
      while (!closed) {
        controller = new AbortController();
        try {
          const res = await (this.opts.fetch ?? fetch)(url, {
            headers: { Accept: 'text/event-stream', ...osAuthHeaders(url, { base: this.base(), ...(this.opts.token !== undefined ? { token: this.opts.token } : {}) }) },
            signal: controller.signal,
          });
          if (!res.ok || !res.body) {
            opts.onError?.(new OverlaysError(res.status, `overlays: stream -> ${res.status}`));
            if (res.status === 401 || res.status === 403 || res.status === 503) return;
          } else {
            backoff = 500;
            await parseSse(res.body, (data) => deliver(data));
          }
        } catch (err) {
          if (closed) return;
          opts.onError?.(err as Error);
        }
        if (closed) return;
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 10_000);
      }
    };
    void run();
    return () => { closed = true; controller?.abort(); };
  }

  /**
   * Inside an overlay's own frame (`content.mode: 'frame'`): the handle for
   * this overlay, or null anywhere else. The shell names the overlay from the
   * frame that sends, so a handle can only ever act on its own overlay.
   */
  current(): OverlayFrameHandle | null {
    if (typeof window === 'undefined') return null;
    let name = '';
    try { name = window.name; } catch { return null; }
    if (!name.startsWith(OVERLAY_FRAME_NAME_PREFIX) || window.top === window) return null;
    const id = name.slice(OVERLAY_FRAME_NAME_PREFIX.length);
    return {
      id,
      resize: (width, height) => postToShell({ type: 'aura.overlay.resize', width, height }),
      close: () => postToShell({ type: 'aura.overlay.close' }),
      action: (actionId, data) => postToShell({ type: 'aura.overlay.action', id: actionId, ...(data !== undefined ? { data } : {}) }),
    };
  }
}

/** `osClient.shell`: the shell's public UI contract for apps. */
export class ShellApi {
  readonly overlays: OverlaysApi;
  /** The public shell anchor ids (no permission needed to point at one). */
  readonly anchors: { readonly ids: readonly ShellAnchorId[]; readonly list: typeof SHELL_ANCHORS };

  constructor(opts: OverlaysOptions = {}) {
    this.overlays = new OverlaysApi(opts);
    this.anchors = Object.freeze({ ids: Object.freeze(SHELL_ANCHORS.map((a) => a.id)), list: SHELL_ANCHORS });
  }
}
