/**
 * The app overlay layer: draws the overlays apps asked for (owner, 2026-12-23:
 * the Shell Overlay API; the server half is lib/overlays/service.ts).
 *
 * The shell keeps control here: it places every overlay itself (place.ts,
 * following its anchor live), draws the attribution chip with the app's name
 * and a close control on every overlay, decides visibility and dismissal, and
 * registers each overlay with the presentation arbiter as class `app`
 * (`overlay:<appId>:<id>`), so it hides and goes inert while a security,
 * system or lock surface is up. It never takes the focus itself, and never
 * while the arbiter blocks app surfaces. Its layer is `appOverlay` (z 1300),
 * below the system modals and the lock screen; it never enters the top layer
 * where the owner dialog lives, and it never uses the owner dialog's or the
 * system modal's frame.
 *
 * Content:
 *   native  the notification markdown renderer (MarkdownField `renderMarkdown`)
 *           and the shared `aura-ctl-btn` buttons; a button is reported to
 *           `…/interact`;
 *   html    sanitized again here (sanitize.ts) and put into a closed shadow
 *           root, so neither the shell's styles nor its DOM are reachable;
 *           links open through the shell (`openExternalTab`), never navigate;
 *   frame   an iframe on the app's own App Host (appFrame `setAppFrameUrl`,
 *           the overlay sandbox), which talks only through `aura.overlay.*`
 *           (auraChannelShell OVERLAY_FRAME_ONLY), named `aura-overlay:<id>`
 *           so the SDK in it knows it is an overlay.
 *
 * Esc closes the topmost dismissible overlay; the protected force-hide
 * shortcut (Ctrl+Alt+Shift+Esc, as for app system modals) hides every app
 * overlay. Both only while app surfaces are not paused.
 * Web Shell sector: no server imports.
 */
import { register, mayTakeFocus, type SurfaceHandle } from '../arbiter.ts';
import { isVisible, observeLayout, rect, watchAnchor, type AnchorRect } from '../anchors.ts';
import { placeBanner, placeBox, ringRect, spotlightPath, type PRect, type PSize, type Side } from './place.ts';
import { sanitizeOverlayHtml } from './sanitize.ts';
import type { OverlayPlacementName, OverlayView } from './types.ts';

export interface OverlayLayerDeps {
  fetch?: typeof fetch;
  /** The shell's event channel (lib/osEvents.ts). */
  events?: { subscribe(p: string | string[], fn: (ev: { type: string; [k: string]: unknown }) => void): () => void; onReconnect?(fn: () => void): () => void };
  /** Verified `aura.overlay.*` messages (lib/auraChannelShell.ts `onAuraChannel`). */
  channel?: (types: string[], fn: (ev: { type: string; data: Record<string, unknown>; sender: { frame: { element: unknown } | null } }) => void) => () => void;
  /** Body-local coordinates (lib/keyboard/floatGesture.ts). */
  toLocal?: (x: number, y: number) => { x: number; y: number; scale: number };
  viewport?: () => PSize;
  renderMarkdown?: (src: string) => DocumentFragment;
  openExternal?: (href: string) => boolean;
  /** Point a frame at an App Host page (appFrame `setAppFrameUrl` with the overlay sandbox). */
  loadFrame?: (frame: HTMLIFrameElement, o: OverlayView) => void;
  isForceHide?: (e: KeyboardEvent) => boolean;
}

interface Mounted {
  view: OverlayView;
  json: string;
  el: HTMLElement;
  box: HTMLElement | null;
  ring: HTMLElement | null;
  spot: SVGSVGElement | null;
  arrow: HTMLElement | null;
  frame: HTMLIFrameElement | null;
  frameSize: PSize | null;
  surface: SurfaceHandle;
  unwatch: () => void;
  ro: ResizeObserver | null;
  /** The anchor was visible at the last layout (null: not known yet / no anchor). */
  anchorShown: boolean | null;
  paused: boolean;
}

const API = '/api/overlays';
const FRAME_MIN = 120;
const FRAME_MAX = 640;
const ARROW = 28;
const TRANSITION_FOLLOW_MS = 400;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Two letters for the attribution glyph, from the app's name (as the flight glyph). */
export function appGlyph(name: string): string {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  const g = words.length >= 2 ? words[0]![0]! + words[1]![0]! : (words[0] ?? '?').slice(0, 2);
  return g.toUpperCase();
}

const clampFrame = (n: unknown): number => Math.min(FRAME_MAX, Math.max(FRAME_MIN, Math.round(Number(n) || FRAME_MIN)));

/** The styles inside an HTML overlay's shadow root: theme tokens inherit, the shell's own styles do not. */
const SHADOW_CSS = `:host{all:initial;display:block;color:var(--aura-color-text);font:13px/1.45 var(--aura-font-sans,system-ui,sans-serif)}
*{box-sizing:border-box;max-width:100%}a{color:var(--aura-color-primary)}img{height:auto}
p,ul,ol,pre,blockquote,table{margin:0 0 8px}h1,h2,h3,h4,h5,h6{margin:0 0 6px;line-height:1.25}
code,pre,kbd{font-family:var(--aura-font-mono,monospace);font-size:12px}pre{white-space:pre-wrap}
table{border-collapse:collapse}td,th{border:1px solid var(--aura-border);padding:2px 6px}`;

export class OverlayLayer {
  private readonly mounted = new Map<string, Mounted>();
  private readonly offs: Array<() => void> = [];
  private refetching: Promise<void> | null = null;
  private again = false;
  private followUntil = 0;
  private raf = 0;
  private readonly deps: Required<Pick<OverlayLayerDeps, 'fetch'>> & OverlayLayerDeps;

  constructor(readonly root: HTMLElement, deps: OverlayLayerDeps = {}) {
    this.deps = { fetch: deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a)), ...deps };
  }

  start(): void {
    const ev = this.deps.events;
    if (ev) {
      this.offs.push(ev.subscribe('overlay:changed', (e) => {
        if (e['change'] === 'removed' && typeof e['id'] === 'string') this.unmount(e['id']);
        void this.refresh();
      }));
      if (ev.onReconnect) this.offs.push(ev.onReconnect(() => void this.refresh()));
    }
    if (this.deps.channel) {
      this.offs.push(this.deps.channel(['aura.overlay.resize', 'aura.overlay.close', 'aura.overlay.action'], (m) => this.onFrameMessage(m)));
    }
    if (typeof window !== 'undefined') {
      const layout = observeLayout(() => this.layoutAll(true));
      this.offs.push(() => layout.dispose());
      const onKey = (e: KeyboardEvent) => this.onKey(e);
      window.addEventListener('keydown', onKey, { capture: true });
      this.offs.push(() => window.removeEventListener('keydown', onKey, { capture: true }));
    }
    void this.refresh();
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) { try { off(); } catch { /* gone */ } }
    for (const id of [...this.mounted.keys()]) this.unmount(id);
    if (this.raf) cancelAnimationFrame(this.raf);
  }

  /** The ids drawn now (tests, introspection). */
  ids(): string[] { return [...this.mounted.keys()]; }

  // ── data ─────────────────────────────────────────────────────────────────

  /** Fetch the overlays this desktop draws and reconcile (coalesced). */
  refresh(): Promise<void> {
    if (this.refetching) { this.again = true; return this.refetching; }
    this.refetching = (async () => {
      do {
        this.again = false;
        try {
          const res = await this.deps.fetch(API, { credentials: 'same-origin', headers: { accept: 'application/json' } });
          if (!res.ok) continue;
          const body = await res.json() as { items?: OverlayView[] };
          this.reconcile(Array.isArray(body.items) ? body.items : []);
        } catch { /* offline: the next event or reconnect refetches */ }
      } while (this.again);
    })().finally(() => { this.refetching = null; });
    return this.refetching;
  }

  reconcile(items: OverlayView[]): void {
    const seen = new Set<string>();
    for (const v of items) {
      if (!v || typeof v.id !== 'string' || !v.spec) continue;
      seen.add(v.id);
      const json = JSON.stringify(v);
      const cur = this.mounted.get(v.id);
      if (cur && cur.json === json) continue;
      if (cur && this.sameBody(cur.view, v)) { this.reposition(cur, v, json); continue; }
      if (cur) this.unmount(v.id);
      this.mount(v, json);
    }
    for (const id of [...this.mounted.keys()]) if (!seen.has(id)) this.unmount(id);
    this.layoutAll(false);
  }

  /** Same type, content and flags: only the position moved (a frame keeps its page). */
  private sameBody(a: OverlayView, b: OverlayView): boolean {
    const body = (v: OverlayView) => JSON.stringify([v.appName, v.spec.type, v.spec.content ?? null, v.spec.dismissible, v.spec.blockOutside]);
    return body(a) === body(b);
  }

  private reposition(m: Mounted, v: OverlayView, json: string): void {
    const before = 'anchor' in m.view.spec.position ? m.view.spec.position.anchor : null;
    const after = 'anchor' in v.spec.position ? v.spec.position.anchor : null;
    m.view = v;
    m.json = json;
    if (before !== after) {
      try { m.unwatch(); } catch { /* gone */ }
      m.unwatch = () => {};
      m.anchorShown = null;
      if (after) m.unwatch = watchAnchor(after, () => this.layout(m), { layout: true });
    }
    const caret = !!v.spec.content && v.spec.type !== 'banner' && ('anchor' in v.spec.position || 'absolute' in v.spec.position);
    if (m.box) { if (caret) m.box.dataset['caret'] = '1'; else delete m.box.dataset['caret']; }
  }

  private post(path: string, init: RequestInit): void {
    void this.deps.fetch(path, { credentials: 'same-origin', ...init }).catch(() => undefined);
  }

  private interact(id: string, body: Record<string, unknown>): void {
    this.post(`${API}/${encodeURIComponent(id)}/interact`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  /** The user closes one overlay (the chip's control, Esc, its frame's close). */
  dismiss(id: string): void {
    if (!this.mounted.has(id)) return;
    this.unmount(id);
    this.post(`${API}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /** The force-hide shortcut: every app overlay goes. */
  forceHideAll(): void {
    if (!this.mounted.size) return;
    for (const id of [...this.mounted.keys()]) this.unmount(id);
    this.post(`${API}?reason=force-hidden`, { method: 'DELETE' });
  }

  // ── DOM ──────────────────────────────────────────────────────────────────

  private mount(v: OverlayView, json: string): void {
    const spec = v.spec;
    const wrap = el('div', 'aura-ovl');
    wrap.dataset['overlayId'] = v.id;
    wrap.dataset['type'] = spec.type;
    wrap.dataset['appId'] = v.appId;
    wrap.hidden = true;

    let spot: SVGSVGElement | null = null;
    if (spec.type === 'spotlight') {
      spot = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      spot.setAttribute('class', 'aura-ovl-spot');
      spot.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('fill-rule', 'evenodd');
      spot.appendChild(path);
      if (spec.blockOutside) spot.dataset['block'] = '1';
      wrap.appendChild(spot);
    }
    const ring = spec.type === 'highlight' || spec.type === 'spotlight' ? el('div', 'aura-ovl-ring') : null;
    if (ring) { ring.setAttribute('aria-hidden', 'true'); wrap.appendChild(ring); }
    const arrow = spec.type === 'arrow' ? el('div', 'aura-ovl-arrow') : null;
    if (arrow) { arrow.setAttribute('aria-hidden', 'true'); wrap.appendChild(arrow); }

    // Every overlay shows who asked for it and can be closed, also one without content.
    const box = el('div', 'aura-ovl-box');
    box.setAttribute('role', spec.type === 'banner' ? 'status' : 'dialog');
    box.setAttribute('aria-label', `${v.appName}: overlay`);
    const head = el('div', 'aura-ovl-head');
    const glyph = el('span', 'aura-ovl-glyph', appGlyph(v.appName));
    glyph.setAttribute('aria-hidden', 'true');
    const name = el('span', 'aura-ovl-app', v.appName);
    name.title = `Shown by ${v.appName} (${v.appId})`;
    const close = el('button', 'aura-ovl-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', `Close this overlay from ${v.appName}`);
    close.addEventListener('click', (e) => { e.stopPropagation(); this.dismiss(v.id); });
    head.append(glyph, name, close);
    box.appendChild(head);
    let frame: HTMLIFrameElement | null = null;
    let frameSize: PSize | null = null;
    const c = spec.content;
    if (c) {
      const body = el('div', 'aura-ovl-body');
      if (c.mode === 'native') this.renderNative(v, c, body);
      else if (c.mode === 'html') this.renderHtml(c.html, body);
      else {
        frameSize = { width: clampFrame(c.width), height: clampFrame(c.height) };
        frame = el('iframe', 'overlay-frame');
        frame.name = `aura-overlay:${v.id}`;
        frame.title = `${v.appName} overlay`;
        frame.style.width = `${frameSize.width}px`;
        frame.style.height = `${frameSize.height}px`;
        body.appendChild(frame);
      }
      box.appendChild(body);
    } else {
      box.classList.add('is-chip-only');
    }
    if (c && spec.type !== 'banner' && ('anchor' in spec.position || 'absolute' in spec.position)) box.dataset['caret'] = '1';
    wrap.appendChild(box);
    this.root.appendChild(wrap);
    // The frame gets its App Host only once it is in the page, sandbox first (appFrame).
    if (frame) this.deps.loadFrame?.(frame, v);

    const m: Mounted = {
      view: v, json, el: wrap, box, ring, spot, arrow, frame, frameSize,
      surface: null as unknown as SurfaceHandle, unwatch: () => {}, ro: null, anchorShown: null, paused: false,
    };
    m.surface = register({
      id: `overlay:${v.appId}:${v.id}`,
      cls: 'app',
      element: () => wrap,
      label: 'appOverlay',
      modal: spec.type === 'spotlight' && spec.blockOutside,
      meta: { appId: v.appId, overlayId: v.id },
      onPause: (p) => { m.paused = p; this.applyPause(m); },
    });
    m.paused = m.surface.paused;
    const pos = spec.position;
    if ('anchor' in pos) m.unwatch = watchAnchor(pos.anchor, () => this.layout(m), { layout: true });
    if (typeof ResizeObserver !== 'undefined') {
      m.ro = new ResizeObserver(() => this.layout(m));
      m.ro.observe(box);
    }
    this.mounted.set(v.id, m);
    this.applyPause(m);
  }

  private renderNative(v: OverlayView, c: Extract<NonNullable<OverlayView['spec']['content']>, { mode: 'native' }>, body: HTMLElement): void {
    if (c.step) body.appendChild(el('div', 'aura-ovl-step', `Step ${c.step.index} of ${c.step.total}`));
    if (c.title) body.appendChild(el('div', 'aura-ovl-title', c.title));
    if (c.body) {
      const md = el('div', 'aura-ovl-md');
      md.appendChild(this.deps.renderMarkdown ? this.deps.renderMarkdown(c.body) : document.createTextNode(c.body));
      // Links open through the shell, in a tab of their own.
      md.addEventListener('click', (e) => {
        const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
        if (!a) return;
        e.preventDefault();
        this.deps.openExternal?.(a.href);
      });
      body.appendChild(md);
    }
    if (c.buttons.length) {
      const row = el('div', 'aura-ovl-buttons');
      for (const b of c.buttons) {
        const btn = el('button', 'aura-ctl-btn', b.label);
        btn.type = 'button';
        btn.dataset['variant'] = b.primary ? 'primary' : 'secondary';
        btn.dataset['overlayButton'] = b.id;
        btn.addEventListener('click', (e) => { e.stopPropagation(); this.interact(v.id, { kind: 'button', id: b.id }); });
        row.appendChild(btn);
      }
      body.appendChild(row);
    }
  }

  private renderHtml(html: string, body: HTMLElement): void {
    const host = el('div', 'aura-ovl-html');
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = SHADOW_CSS;
    const content = document.createElement('div');
    // Sanitized on the server already; again here with the same allowlist (sanitize.ts).
    content.innerHTML = sanitizeOverlayHtml(html);
    shadow.append(style, content);
    shadow.addEventListener('click', (e) => {
      const a = e.composedPath().find((n) => (n as Element).tagName === 'A') as HTMLAnchorElement | undefined;
      if (!a) return;
      e.preventDefault();
      if (a.getAttribute('href')) this.deps.openExternal?.(a.href);
    });
    body.appendChild(host);
  }

  private unmount(id: string): void {
    const m = this.mounted.get(id);
    if (!m) return;
    this.mounted.delete(id);
    try { m.unwatch(); } catch { /* gone */ }
    m.ro?.disconnect();
    m.surface.unregister();
    m.el.remove();
  }

  private applyPause(m: Mounted): void {
    // Paused: hidden and inert while a security, system or lock surface is up (arbiter class `app`).
    m.el.toggleAttribute('inert', m.paused);
    m.el.classList.toggle('is-paused', m.paused);
    this.layout(m);
  }

  // ── placement ────────────────────────────────────────────────────────────

  private local(r: AnchorRect | { left: number; top: number; width: number; height: number }): PRect {
    const t = this.deps.toLocal;
    if (!t) return { left: r.left, top: r.top, width: r.width, height: r.height };
    const a = t(r.left, r.top);
    return { left: a.x, top: a.y, width: r.width / a.scale, height: r.height / a.scale };
  }

  private viewport(): PSize {
    return this.deps.viewport?.() ?? { width: this.root.clientWidth || window.innerWidth, height: this.root.clientHeight || window.innerHeight };
  }

  /** The Dock strip at the bottom and the status bar at the top, which app boxes keep clear of. */
  private insets(vp: PSize): { bottom: number; top: number } {
    let bottom = 0;
    let top = 0;
    if (isVisible('shell.dock')) {
      const d = rect('shell.dock');
      if (d) { const l = this.local(d); if (l.top > vp.height / 2) bottom = Math.max(0, vp.height - l.top); }
    }
    if (isVisible('shell.statusbar')) {
      const s = rect('shell.statusbar');
      if (s) { const l = this.local(s); if (l.top < vp.height / 2) top = Math.max(0, l.top + l.height); }
    }
    return { bottom, top };
  }

  private layoutAll(follow: boolean): void {
    for (const m of this.mounted.values()) this.layout(m);
    if (!follow || typeof requestAnimationFrame === 'undefined') return;
    // A panel sliding in moves its anchors without a resize: follow them for a moment.
    this.followUntil = Date.now() + TRANSITION_FOLLOW_MS;
    if (!this.raf) {
      const tick = () => {
        this.raf = 0;
        for (const m of this.mounted.values()) this.layout(m);
        if (Date.now() < this.followUntil) this.raf = requestAnimationFrame(tick);
      };
      this.raf = requestAnimationFrame(tick);
    }
  }

  /** Measure, place and show (or hide) one overlay. */
  layout(m: Mounted): void {
    const spec = m.view.spec;
    const pos = spec.position;
    const hide = () => { m.el.hidden = true; m.surface.setActive(false); };
    if (m.paused) { hide(); return; }
    const vp = this.viewport();
    const ins = this.insets(vp);

    let target: PRect | null = null;
    let placement: OverlayPlacementName | 'hidden' = 'center';
    if ('anchor' in pos) {
      const shown = isVisible(pos.anchor);
      const r = shown ? rect(pos.anchor) : null;
      const now = !!r;
      if (m.anchorShown !== now) {
        // Tell the app once per change (not on the first layout of a visible anchor).
        if (m.anchorShown !== null || !now) this.interact(m.view.id, { kind: now ? 'anchor-available' : 'anchor-unavailable' });
        m.anchorShown = now;
      }
      if (r) { target = this.local(r); placement = pos.placement; }
      else placement = pos.fallback ?? 'hidden';
    } else if ('absolute' in pos) {
      const a = pos.absolute;
      target = this.local({ left: a.x, top: a.y, width: a.w, height: a.h });
      placement = pos.placement ?? 'bottom';
    } else {
      placement = pos.viewport;
    }
    if (placement === 'hidden') { hide(); return; }

    m.el.hidden = false;
    m.surface.setActive(true);
    const ring = target ? ringRect(target, vp) : null;
    if (m.ring) {
      m.ring.hidden = !ring;
      if (ring) Object.assign(m.ring.style, { left: `${ring.left}px`, top: `${ring.top}px`, width: `${ring.width}px`, height: `${ring.height}px` });
    }
    if (m.spot) {
      m.spot.setAttribute('width', String(vp.width));
      m.spot.setAttribute('height', String(vp.height));
      m.spot.setAttribute('viewBox', `0 0 ${vp.width} ${vp.height}`);
      m.spot.firstElementChild?.setAttribute('d', spotlightPath(vp, ring));
    }

    let boxTarget = ring ?? target;
    if (m.arrow && target) {
      const a = placeBox({ target: ring ?? target, box: { width: ARROW, height: ARROW }, placement: placement === 'center' ? 'bottom' : placement, offset: 4, viewport: vp, bottomInset: 0 });
      m.arrow.dataset['side'] = a.side ?? 'top';
      Object.assign(m.arrow.style, { left: `${a.left}px`, top: `${a.top}px` });
      m.arrow.hidden = false;
      boxTarget = { left: a.left, top: a.top, width: ARROW, height: ARROW };
    } else if (m.arrow) {
      m.arrow.hidden = true;
    }

    const box = m.box!;
    if (spec.type === 'banner') {
      const h = box.offsetHeight || 48;
      const edge = String(placement).startsWith('bottom') ? 'bottom' : 'top';
      const b = placeBanner({ height: h, edge, viewport: vp, bottomInset: ins.bottom, topInset: ins.top });
      Object.assign(box.style, { left: `${b.left}px`, top: `${b.top}px`, width: `${b.width}px` });
      delete box.dataset['side'];
      return;
    }
    const size = { width: box.offsetWidth || 240, height: box.offsetHeight || 80 };
    const p = placeBox({
      target: boxTarget, box: size, placement: placement as OverlayPlacementName,
      offset: pos.offset, viewport: vp, bottomInset: ins.bottom, topInset: ins.top,
    });
    Object.assign(box.style, { left: `${p.left}px`, top: `${p.top}px` });
    if (p.side && box.dataset['caret'] && !m.arrow) {
      box.dataset['side'] = p.side satisfies Side;
      box.style.setProperty('--aura-ovl-caret', `${p.arrowAt}px`);
    } else {
      delete box.dataset['side'];
    }
  }

  // ── input ────────────────────────────────────────────────────────────────

  private topmostDismissible(): Mounted | null {
    let top: Mounted | null = null;
    for (const m of this.mounted.values()) {
      if (m.el.hidden || m.paused || !m.view.spec.dismissible) continue;
      if (!top || m.view.createdAt >= top.view.createdAt) top = m;
    }
    return top;
  }

  private onKey(e: KeyboardEvent): void {
    if (e.key !== 'Escape' || !this.mounted.size) return;
    // Never while app surfaces are paused: the dialog above owns the keys (and its own shortcut).
    if (!mayTakeFocus('app') || [...this.mounted.values()].every((m) => m.paused)) return;
    if (this.deps.isForceHide?.(e)) {
      e.preventDefault();
      e.stopPropagation();
      this.forceHideAll();
      return;
    }
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.defaultPrevented) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    const m = this.topmostDismissible();
    if (!m) return;
    e.preventDefault();
    e.stopPropagation();
    this.dismiss(m.view.id);
  }

  private onFrameMessage(msg: { type: string; data: Record<string, unknown>; sender: { frame: { element: unknown } | null } }): void {
    // The overlay is the one whose frame sent it, never one the message names.
    const element = msg.sender.frame?.element;
    const m = [...this.mounted.values()].find((x) => x.frame !== null && x.frame === element);
    if (!m || m.paused) return;
    if (msg.type === 'aura.overlay.close') { this.dismiss(m.view.id); return; }
    if (msg.type === 'aura.overlay.resize') {
      m.frameSize = { width: clampFrame(msg.data['width'] ?? m.frameSize?.width), height: clampFrame(msg.data['height'] ?? m.frameSize?.height) };
      m.frame!.style.width = `${m.frameSize.width}px`;
      m.frame!.style.height = `${m.frameSize.height}px`;
      this.layout(m);
      return;
    }
    if (msg.type === 'aura.overlay.action') {
      const id = typeof msg.data['id'] === 'string' ? msg.data['id'] : '';
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id)) return;
      this.interact(m.view.id, { kind: 'action', id, ...(msg.data['data'] !== undefined ? { data: msg.data['data'] } : {}) });
    }
  }
}

/** Start the desktop's overlay layer. */
export function initOverlayLayer(root: HTMLElement, deps: OverlayLayerDeps = {}): OverlayLayer {
  const layer = new OverlayLayer(root, deps);
  layer.start();
  return layer;
}
