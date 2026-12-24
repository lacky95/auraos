/**
 * A tap or click on an app's running dot (dock, drop-up, launcher) shows a
 * short hint about its state next to the dot: running, starting, or running
 * in the background without a window. The dot's hit area is a square in the
 * tile's corner, larger than the dot (styles/global.css `.app-run-dot::before`).
 * The tap only shows the hint; it doesn't launch the app. The hint goes after
 * a few seconds, on a press elsewhere, on Esc or when the page scrolls.
 */
import { runningInstances, runState } from './runningApps.ts';
import { catalogApp } from './appCatalog.ts';
import { localViewport, rectToLocal } from './keyboard/floatGesture.ts';

const HIDE_MS = 3000;
let hint: HTMLElement | null = null;
let hideTimer = 0;

function text(appId: string): string {
  const name = catalogApp(appId)?.name ?? appId;
  const n = runningInstances(appId).length;
  const count = n > 1 ? ` · ${n} instances` : '';
  switch (runState(appId)) {
    case 'loading': return `${name}: starting…${count}`;
    case 'background': return `${name}: running in the background, no window${count}`;
    case 'running': return `${name}: running${count}`;
    default: return `${name}: not running`;
  }
}

function hide(): void {
  clearTimeout(hideTimer);
  if (hint) hint.hidden = true;
}

function show(dot: HTMLElement, appId: string): void {
  if (!hint) {
    hint = document.createElement('div');
    hint.className = 'run-dot-hint';
    hint.setAttribute('role', 'status');
    hint.hidden = true;
    document.body.appendChild(hint);
  }
  hint.textContent = text(appId);
  hint.hidden = false;
  // Next to the dot, in body-local px (the body is zoomed with a transform),
  // above it in the dock (bottom of the screen), else below; kept on screen.
  const r = rectToLocal(dot.getBoundingClientRect());
  const vp = localViewport();
  const w = hint.offsetWidth;
  const h = hint.offsetHeight;
  const below = r.top + r.height + 6 + h <= vp.height - 8;
  hint.style.left = `${Math.max(8, Math.min(r.left - 4, vp.width - w - 8))}px`;
  hint.style.top = `${below ? r.top + r.height + 6 : Math.max(8, r.top - h - 6)}px`;
  clearTimeout(hideTimer);
  hideTimer = window.setTimeout(hide, HIDE_MS);
}

/** The dot under a press, when it's showing (its tile runs). */
function dotOf(e: Event): HTMLElement | null {
  const dot = (e.target as Element | null)?.closest?.<HTMLElement>('.app-run-dot');
  if (!dot) return null;
  const tile = dot.closest<HTMLElement>('[data-app-id]');
  return tile?.dataset['running'] === 'true' ? dot : null;
}

if (typeof window !== 'undefined') {
  // Capture on window: before the tile's own click (launch) and the dock's
  // and launcher's handlers, which never see this click.
  window.addEventListener('click', (e) => {
    const dot = dotOf(e);
    if (!dot) return;
    e.preventDefault();
    e.stopPropagation();
    const appId = dot.closest<HTMLElement>('[data-app-id]')!.dataset['appId']!;
    show(dot, appId);
  }, true);
  window.addEventListener('pointerdown', (e) => { if (hint && !hint.hidden && !dotOf(e)) hide(); }, true);
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') hide(); }, true);
  window.addEventListener('scroll', hide, { capture: true, passive: true });
}
