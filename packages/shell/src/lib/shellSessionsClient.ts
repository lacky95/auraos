/**
 * The tab's shell session (D163), browser side.
 *
 * A tab shows one shell session of the signed-in user. The choice lives in
 * the URL, `/?shell=<id>` (bare `/` is the default shell, so a tab that never
 * chose stays exactly as before), and in sessionStorage
 * `aura.shellSession {id, mode}`, so a reload, or a navigation that drops the
 * query (the launcher's "back to `/`"), keeps the shell. A duplicated tab
 * copies both and is simply a second client of the same shell (mirrored).
 *
 *   mirrored      the tab attached to a shell that exists (also the default)
 *   independent   the tab created a new shell for itself
 *   new           reserved (New Session, D163 phase 5); never set here
 *
 * The server checks everything (index.astro SSR validates `?shell=` against
 * the kernel's records; `/api/kv/os/workspaces?shell=` and
 * `/api/os/clients` refuse another user's or a deleted shell); this module
 * only remembers the choice, talks to `/api/os/shells` and decides which
 * shell events concern this tab (`isOwnShellEvent`, `isOwnClaim`).
 *
 * A notice (the requested shell was unknown or got deleted, so the tab is
 * back on the default shell) is kept in `shellNotice()` and announced as
 * `aura:shell-notice` on `window`; the user menu shows it.
 *
 * The functions on `/api/os/shells` and `switchTo` / `createIndependent`
 * are what the user menu calls (`shellSessionsClient` in the D163 menu port).
 */

export const DEFAULT_SHELL_SESSION_ID = 'default';
export const SHELL_STORAGE_KEY = 'aura.shellSession';
/** A notice that has to survive the navigation back to the default shell. */
export const SHELL_NOTICE_KEY = 'aura.shellSessionNotice';
export const SHELL_NOTICE_EVENT = 'aura:shell-notice';
export const SHELL_CHANGE_EVENT = 'aura:shell-session';

export type ShellSessionMode = 'mirrored' | 'independent' | 'new';

export interface TabShell {
  id: string;
  mode: ShellSessionMode;
}

/** What index.astro SSR rendered (`#aura-initial-shell`). */
export interface InitialShell {
  /** The shell this page shows (validated by the server). */
  id: string;
  userId: string;
  name?: string;
  /** The `?shell=` the request named, when the page fell back from it. */
  requested?: string;
  notice?: 'not-found';
}

export interface ShellNotice {
  kind: 'not-found' | 'deleted';
  shellSessionId: string;
}

/** A shell as `GET /api/os/shells` lists it. */
export interface ShellSummary {
  id: string;
  userId: string;
  osSessionId: string;
  name?: string;
  createdAt: number;
  lastAttachedAt: number;
  /** Live tabs showing it (this one included). */
  attachedClients: number;
}

export class ShellSessionsError extends Error {
  constructor(public readonly status: number, public readonly code: string | undefined, message: string) {
    super(message);
    this.name = 'ShellSessionsError';
  }
}

// ── pure parts (tested) ─────────────────────────────────────────────────────

/** The page of a shell: bare `/` for the default one. */
export function shellUrl(shellSessionId: string): string {
  return shellSessionId === DEFAULT_SHELL_SESSION_ID ? '/' : `/?shell=${encodeURIComponent(shellSessionId)}`;
}

export function parseStoredShell(raw: string | null): TabShell | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<TabShell> | null;
    if (!v || typeof v.id !== 'string' || !v.id) return null;
    return { id: v.id, mode: v.mode === 'independent' || v.mode === 'new' ? v.mode : 'mirrored' };
  } catch { return null; }
}

export type BootDecision =
  | { action: 'stay'; tab: TabShell }
  | { action: 'redirect'; url: string }
  | { action: 'fallback'; tab: TabShell; notice: ShellNotice };

/**
 * What a tab does at boot, from the page's shell, the remembered one and
 * whether the URL named a shell:
 *   • the server fell back (unknown or foreign id): the default shell plus a notice;
 *   • bare `/` while the tab remembers another shell: go to that shell's page
 *     (the server checks it again);
 *   • otherwise stay, keeping the remembered mode for the same shell.
 */
export function bootDecision(initial: InitialShell, stored: TabShell | null, urlNamesShell: boolean): BootDecision {
  if (initial.notice) {
    return {
      action: 'fallback',
      tab: { id: DEFAULT_SHELL_SESSION_ID, mode: 'mirrored' },
      notice: { kind: initial.notice, shellSessionId: initial.requested ?? '' },
    };
  }
  if (!urlNamesShell && stored && stored.id !== DEFAULT_SHELL_SESSION_ID && initial.id === DEFAULT_SHELL_SESSION_ID) {
    return { action: 'redirect', url: shellUrl(stored.id) };
  }
  return { action: 'stay', tab: { id: initial.id, mode: stored?.id === initial.id ? stored.mode : 'mirrored' } };
}

type ScopedEvent = { type?: unknown; userId?: unknown; shellSessionId?: unknown; namespace?: unknown; key?: unknown };

/**
 * Should this tab reload its workspaces for `ev`? `workspaces:changed`,
 * `workspace:activated` and `kv:changed` of `os/workspaces`, only when the
 * event's user (when it names one) is the tab's and its shell (absent: the
 * default shell, as older emitters send it) is the tab's.
 */
export function isOwnShellEvent(ev: ScopedEvent, own: { userId: string; shellSessionId: string }): boolean {
  if (ev.type === 'kv:changed') {
    if (ev.namespace !== 'os' || ev.key !== 'workspaces') return false;
  } else if (ev.type !== 'workspaces:changed' && ev.type !== 'workspace:activated') {
    return false;
  }
  if (typeof ev.userId === 'string' && own.userId && ev.userId !== own.userId) return false;
  const shell = typeof ev.shellSessionId === 'string' && ev.shellSessionId ? ev.shellSessionId : DEFAULT_SHELL_SESSION_ID;
  return shell === own.shellSessionId;
}

/** A `shell:claim` (lib/shellPlacement.ts) for this tab's user and shell. */
export function isOwnClaim(ev: ScopedEvent & { viewId?: unknown }, own: { userId: string; shellSessionId: string }): boolean {
  return ev.type === 'shell:claim' && typeof ev.viewId === 'string' && !!ev.viewId
    && ev.userId === own.userId && ev.shellSessionId === own.shellSessionId;
}

/** A `shell:sessionsChanged` saying this tab's shell was deleted. */
export function isOwnShellDeleted(ev: ScopedEvent & { change?: unknown }, own: { userId: string; shellSessionId: string }): boolean {
  return ev.type === 'shell:sessionsChanged' && ev.change === 'deleted'
    && ev.userId === own.userId && ev.shellSessionId === own.shellSessionId;
}

// ── the tab (browser) ───────────────────────────────────────────────────────

let tab: TabShell = { id: DEFAULT_SHELL_SESSION_ID, mode: 'mirrored' };
let tabUserId = '';
let notice: ShellNotice | null = null;

function session(): Storage | null {
  try { return typeof sessionStorage !== 'undefined' ? sessionStorage : null; } catch { return null; }
}

function remember(next: TabShell): void {
  tab = next;
  try { session()?.setItem(SHELL_STORAGE_KEY, JSON.stringify(next)); } catch { /* private mode */ }
}

function announce(name: string, detail: unknown): void {
  try { window.dispatchEvent(new CustomEvent(name, { detail })); } catch { /* no window */ }
}

function setNotice(n: ShellNotice): void {
  notice = n;
  console.info(`[shell-sessions] back on the default shell: shell ${n.shellSessionId || '(unknown)'} ${n.kind === 'deleted' ? 'was deleted' : 'is not available'}`);
  announce(SHELL_NOTICE_EVENT, n);
}

/**
 * Read the page's shell and act on it (see `bootDecision`). Returns the
 * tab's shell, or null when the page is about to load another shell's page.
 */
export function bootTabShell(doc: Document = document): (TabShell & { userId: string }) | null {
  let initial: InitialShell = { id: DEFAULT_SHELL_SESSION_ID, userId: '' };
  try {
    const parsed = JSON.parse(doc.getElementById('aura-initial-shell')?.textContent ?? 'null') as InitialShell | null;
    if (parsed && typeof parsed.id === 'string') initial = parsed;
  } catch { /* the default shell */ }
  tabUserId = initial.userId ?? '';
  const url = new URL(location.href);
  const stored = parseStoredShell(session()?.getItem(SHELL_STORAGE_KEY) ?? null);
  const decision = bootDecision(initial, stored, url.searchParams.has('shell'));
  if (decision.action === 'redirect') {
    location.replace(decision.url);
    return null;
  }
  remember(decision.tab);
  if (decision.action === 'fallback') {
    // The URL keeps no shell the server refused: a reload is the default shell, quietly.
    url.searchParams.delete('shell');
    try { history.replaceState(history.state, '', url.pathname + url.search + url.hash); } catch { /* ignore */ }
    setNotice(decision.notice);
  } else {
    const carried = session()?.getItem(SHELL_NOTICE_KEY);
    if (carried) {
      try { session()?.removeItem(SHELL_NOTICE_KEY); } catch { /* ignore */ }
      try {
        const n = JSON.parse(carried) as ShellNotice;
        if (n && (n.kind === 'deleted' || n.kind === 'not-found')) setNotice(n);
      } catch { /* ignore */ }
    }
  }
  return { ...tab, userId: tabUserId };
}

/** The tab's shell, its mode and the user it belongs to. */
export function currentShell(): TabShell & { userId: string } {
  return { ...tab, userId: tabUserId };
}

/** The notice of this page load, if the tab fell back to the default shell. */
export function shellNotice(): ShellNotice | null {
  return notice;
}

/**
 * The tab's shell is gone (deleted elsewhere, or the server refused it): go
 * to the default shell's page; the notice comes along.
 */
export function leaveToDefault(kind: ShellNotice['kind'], shellSessionId: string = tab.id): void {
  if (tab.id === DEFAULT_SHELL_SESSION_ID) return;
  remember({ id: DEFAULT_SHELL_SESSION_ID, mode: 'mirrored' });
  try { session()?.setItem(SHELL_NOTICE_KEY, JSON.stringify({ kind, shellSessionId } satisfies ShellNotice)); } catch { /* ignore */ }
  location.replace(shellUrl(DEFAULT_SHELL_SESSION_ID));
}

/**
 * Show shell `id` in this tab (`mode`: how the menu attached it). The same
 * shell only updates the mode; another one loads its page.
 */
export function switchTo(id: string, mode: ShellSessionMode = 'mirrored'): void {
  if (mode === 'new') throw new ShellSessionsError(400, 'OS_SESSION_UNSUPPORTED', 'New Session is not available yet');
  const same = id === tab.id;
  remember({ id, mode });
  if (same) {
    announce(SHELL_CHANGE_EVENT, currentShell());
    return;
  }
  location.assign(shellUrl(id));
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await res.json().catch(() => null) as ({ error?: string; code?: string } & T) | null;
  if (!res.ok) throw new ShellSessionsError(res.status, body?.code, body?.error ?? `HTTP ${res.status}`);
  return body as T;
}

/** The user's shells, the default one first, each with its live tab count. */
export async function listShells(): Promise<ShellSummary[]> {
  return (await api<{ shells: ShellSummary[] }>('/api/os/shells')).shells;
}

/** A new shell (its document starts like a fresh desktop). Does not switch to it. */
export function createShell(name?: string | null): Promise<Omit<ShellSummary, 'attachedClients'>> {
  return api('/api/os/shells', { method: 'POST', body: JSON.stringify(name === undefined ? {} : { name }) });
}

/** Set or clear (`null`) a shell's name; the default shell's too. */
export function renameShell(id: string, name: string | null): Promise<Omit<ShellSummary, 'attachedClients'>> {
  return api(`/api/os/shells/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ name }) });
}

/**
 * Delete a shell (never the default one). Its windows nobody else holds
 * move into one new workspace of the default shell; nothing is closed. The
 * tabs showing it go back to the default shell (`shell:sessionsChanged`).
 */
export function deleteShell(id: string): Promise<{ deleted: boolean; moved: string[]; workspaceId?: string }> {
  return api(`/api/os/shells/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** Independent: a new shell for this tab, then switch to it. */
export async function createIndependent(name?: string | null): Promise<Omit<ShellSummary, 'attachedClients'>> {
  const rec = await createShell(name);
  switchTo(rec.id, 'independent');
  return rec;
}
