/**
 * Which shell session places a window an app opened (D163), for the server
 * layer.
 *
 * Before shell sessions every tab claimed an `activity:opened` for its
 * active workspace. With more than one shell that would put the window in
 * every shell a tab shows, so the tabs stop claiming on `activity:opened`
 * and wait for `shell:claim {userId, shellSessionId, viewId}` instead; only
 * the tabs of that shell add the window to their active workspace (and only
 * when their document does not hold it yet). A launch inside a tab keeps
 * claiming into its own document, as before.
 *
 *   only the default shell   `shell:claim(default)` at once (today's
 *                            behaviour: every tab of the user claims)
 *   more than one shell      after `CLAIM_GRACE_MS`, unless a shell's
 *                            document already holds the window (the tab that
 *                            launched it claimed it meanwhile):
 *                              1. the shell holding the stack parent (with a
 *                                 live tab; several: the most recently focused)
 *                              2. the shell of the user's most recently
 *                                 focused live tab (core ClientSessions)
 *                              3. the default shell
 *
 * Skipped, as the tabs skipped them before: restored activities (the boot
 * restore remaps the documents itself) and flights (the flight layer's). A
 * flight that lands (`activity:flightChanged`, `land`) is placed like a new
 * window. The user is the instance's owner, else the local owner.
 *
 * The documents are only read here; the tabs write them (lib/workspaceClient.ts).
 * With no tab open the window stays hidden, as before.
 */
import * as core from '@aura/core';
import type { ClientSessionRecord, ClientSessionStore } from '@aura/core';
import { localOwnerId } from './userContext.js';
import { shellWorkspaces, type ShellWorkspaces } from './shellWorkspaces.js';

/** How long a tab's own launch has to claim the window before the server picks a shell. */
export const CLAIM_GRACE_MS = 1_000;

/** The part of `activity:opened` / `activity:flightChanged` placement reads. */
export interface PlacementEvent {
  activityId: string;
  parentInstanceId: string;
  stackParentId?: string;
  restored?: boolean;
  presentation?: 'window' | 'flight';
}

export interface ShellPlacementDeps {
  workspaces: Pick<ShellWorkspaces, 'shellIdsOf' | 'read'>;
  /** The kernel's client sessions (the tabs' attachments); null when the running core has none. */
  clients: () => Pick<ClientSessionStore, 'listByUser'> | null;
  /** The user an instance belongs to; undefined when it names none. */
  ownerOf: (instanceId: string) => string | undefined;
  emit: (ev: { userId: string; shellSessionId: string; viewId: string }) => void;
  /** Wait `ms`; tests resolve it by hand. */
  wait?: (ms: number) => Promise<void>;
  graceMs?: number;
}

export interface ShellPlacement {
  /** Place one opened (or landed) window. Resolves with the shell it chose, or null (skipped, already held). */
  place(ev: PlacementEvent): Promise<string | null>;
}

interface DocShape { workspaces?: Array<{ members?: unknown[] }> }

function holds(doc: unknown, viewId: string): boolean {
  const ws = (doc as DocShape | null)?.workspaces;
  return Array.isArray(ws) && ws.some((w) => Array.isArray(w.members) && w.members.includes(viewId));
}

/** Most recently focused first; a tab that never reported focus by its last heartbeat. */
const recency = (c: ClientSessionRecord): number => c.focusedAt ?? 0;
const byRecency = (a: ClientSessionRecord, b: ClientSessionRecord): number =>
  recency(b) - recency(a) || b.lastSeen - a.lastSeen;
const shellOfClient = (c: ClientSessionRecord): string => c.shellSessionId ?? core.DEFAULT_SHELL_SESSION_ID;

/**
 * The shell that places `viewId`, from the documents and the live tabs (a
 * pure function). Null when a document already holds the window.
 */
export function chooseShell(input: {
  viewId: string;
  stackParentId?: string;
  shellIds: string[];
  docs: Map<string, unknown>;
  clients: ClientSessionRecord[];
}): string | null {
  const { viewId, stackParentId, shellIds, docs } = input;
  if (shellIds.some((id) => holds(docs.get(id), viewId))) return null;
  const live = input.clients.filter((c) => shellIds.includes(shellOfClient(c))).sort(byRecency);
  const attached = new Set(live.map(shellOfClient));
  if (stackParentId) {
    const parents = shellIds.filter((id) => attached.has(id) && holds(docs.get(id), stackParentId));
    if (parents.length === 1) return parents[0]!;
    if (parents.length > 1) return shellOfClient(live.find((c) => parents.includes(shellOfClient(c)))!);
  }
  if (live.length) return shellOfClient(live[0]!);
  return core.DEFAULT_SHELL_SESSION_ID;
}

export function createShellPlacement(deps: ShellPlacementDeps): ShellPlacement {
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const grace = deps.graceMs ?? CLAIM_GRACE_MS;
  return {
    async place(ev) {
      if (ev.restored || ev.presentation === 'flight' || !ev.activityId) return null;
      const userId = deps.ownerOf(ev.parentInstanceId) ?? localOwnerId();
      const viewId = ev.activityId;
      if ((await deps.workspaces.shellIdsOf(userId)).length <= 1) {
        deps.emit({ userId, shellSessionId: core.DEFAULT_SHELL_SESSION_ID, viewId });
        return core.DEFAULT_SHELL_SESSION_ID;
      }
      await wait(grace);
      // Read the shells again: one deleted during the grace is no candidate.
      const shellIds = await deps.workspaces.shellIdsOf(userId);
      const docs = new Map<string, unknown>();
      for (const id of shellIds) docs.set(id, (await deps.workspaces.read(userId, id).catch(() => null))?.value ?? null);
      const clients = (await deps.clients()?.listByUser(userId).catch(() => [])) ?? [];
      const shellSessionId = chooseShell({ viewId, ...(ev.stackParentId ? { stackParentId: ev.stackParentId } : {}), shellIds, docs, clients });
      if (shellSessionId) deps.emit({ userId, shellSessionId, viewId });
      return shellSessionId;
    },
  };
}

let started = false;

/**
 * Subscribe the running shell's placement to the bus (idempotent). Called
 * from the desktop session start (lib/desktopSession.ts), before the boot
 * restore re-opens anything.
 */
export function startShellPlacement(): void {
  if (started) return;
  started = true;
  const placement = createShellPlacement({
    workspaces: shellWorkspaces,
    clients: () => (core.getAuthServices() as { clientSessions?: ClientSessionStore }).clientSessions ?? null,
    ownerOf: (instanceId) => {
      try { return (core.getAppManager().getInstance(instanceId) as { owner?: string } | undefined)?.owner; } catch { return undefined; }
    },
    emit: (ev) => core.OsEventBus.emit('shell:claim', ev),
  });
  const bus = core.OsEventBus as unknown as { on(e: string, fn: (ev: unknown) => void): void };
  const run = (ev: PlacementEvent) => {
    placement.place(ev).catch((err) => console.warn(`[shell-placement] ${ev.activityId}: ${(err as Error).message}`));
  };
  bus.on('activity:opened', (ev) => run(ev as PlacementEvent));
  bus.on('activity:flightChanged', (ev) => {
    const f = ev as PlacementEvent & { change?: string };
    if (f.change === 'land') run({ ...f, presentation: 'window' });
  });
}
