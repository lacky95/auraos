/**
 * The dock's model: the user's pinned apps (per-user pref `dock-pins`, D4)
 * and the recently used ones (pref `app-mru`, written by the server on every
 * launch and announced with `app:mruChanged`).
 *
 *   • Pins are app ids in dock order. Ids of apps that are disabled or gone
 *     stay in the list (they come back with the app); the views skip them.
 *   • Recent = the most recently used apps that are not pinned, newest first,
 *     at most RECENT_MAX.
 *   • First run (no `dock-pins` yet): the SSR seeds the pins from the top MRU
 *     apps, what the dock showed before pins existed, and the first write
 *     stores them.
 *
 * Shared by the dock and the launcher (Pin / Unpin), so both change one list.
 * Boot data comes from the Dock's SSR blob `#dock-state` (DockBoot).
 */
import { osEvents } from './osEvents.ts';
import { putUserPref, watchUserPref } from './userPrefSync.ts';

export const DOCK_PINS_PREF = 'dock-pins';
export const RECENT_MAX = 4;

export interface DockBoot {
  pins: string[];
  /** True when `pins` is the first-run seed, not a stored value. */
  seeded: boolean;
  mru: Record<string, number>;
  userId: string | null;
}

type Listener = () => void;
const listeners = new Set<Listener>();
let pins: string[] = [];
let mru: Record<string, number> = {};
let started = false;

const notify = () => { for (const fn of listeners) fn(); };
const cleanList = (v: unknown): string[] | null =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x.length > 0))] : null;

function readBoot(): DockBoot | null {
  const el = document.getElementById('dock-state');
  if (!el?.textContent) return null;
  try { return JSON.parse(el.textContent) as DockBoot; } catch { return null; }
}

function start(): void {
  if (started) return;
  started = true;
  const boot = readBoot();
  pins = cleanList(boot?.pins) ?? [];
  mru = boot?.mru && typeof boot.mru === 'object' ? { ...boot.mru } : {};
  // The seed becomes the user's pins, so they stay put when the MRU moves on.
  if (boot?.seeded) void putUserPref(DOCK_PINS_PREF, pins);
  watchUserPref(DOCK_PINS_PREF, boot?.userId ?? null, (value) => {
    const next = cleanList(value);
    if (!next || next.join('\n') === pins.join('\n')) return;
    pins = next;
    notify();
  });
  osEvents?.subscribe('app:mruChanged', (ev) => {
    const { appId, at } = ev as { appId?: unknown; at?: unknown };
    if (typeof appId !== 'string') return;
    mru[appId] = typeof at === 'number' ? at : Date.now();
    notify();
  });
}

function save(next: string[]): void {
  if (next.join('\n') === pins.join('\n')) return;
  pins = next;
  notify();
  void putUserPref(DOCK_PINS_PREF, pins);
}

export function getPins(): readonly string[] {
  start();
  return pins;
}

export function isPinned(id: string): boolean {
  start();
  return pins.includes(id);
}

export function setPinned(id: string, on: boolean): void {
  start();
  if (on) { if (!pins.includes(id)) save([...pins, id]); return; }
  if (!pins.includes(id)) return;
  // An unpinned app stays at hand: the newest recent one (this page only;
  // the server's MRU moves with the next launch).
  mru[id] = Date.now();
  save(pins.filter((p) => p !== id));
}

/** Moves a pin one step left (-1) or right (+1) in `visible` order (pins the views show). */
export function movePin(id: string, dir: -1 | 1, visible: readonly string[] = pins): void {
  start();
  const i = visible.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= visible.length) return;
  const order = [...visible];
  [order[i], order[j]] = [order[j]!, order[i]!];
  setPinOrder(order);
}

/** New order for the given pins; pins not named keep their place at the end. */
export function setPinOrder(order: readonly string[]): void {
  start();
  const known = order.filter((id) => pins.includes(id));
  save([...new Set([...known, ...pins.filter((p) => !known.includes(p))])]);
}

/** The recent apps: newest first, not pinned, only those `shown` accepts. */
export function recentIds(shown: (id: string) => boolean, max = RECENT_MAX): string[] {
  start();
  return Object.entries(mru)
    .filter(([id, at]) => at > 0 && !pins.includes(id) && shown(id))
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([id]) => id);
}

/** Calls `fn` on every change of pins or recency. Returns an unsubscribe. */
export function onDockPins(fn: Listener): () => void {
  start();
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
