/**
 * The workspaces documents of a user's shell sessions (D163), for the server
 * layer: the KV route, the desktop session (restore remap, member sweep), the
 * placement after an app restart and the shell delete route.
 *
 *   default shell   user/<uid>/prefs:workspaces (read falls back to the
 *                   shared os:workspaces from before D46, as always)
 *   other shells    user/<uid>/prefs:workspaces/<shellSessionId>
 *
 * Which shells a user has is the kernel's record (core
 * `auth/ShellSessions.ts`); this module never decides that a shell exists,
 * it only lists them (`shellIdsOf`) and reads and writes their documents.
 *
 * `write` tells the browsers like a KV PUT always has: `kv:changed`
 * (`os`/`workspaces`), `workspaces:changed` (summaries) and, when the caller
 * passes the previous value and the active workspace moved,
 * `workspace:activated`. Every event names `userId` and `shellSessionId`.
 */
import * as core from '@aura/core';
import type { KvValue } from '@aura/kv-store';
import { sharedKv } from './sharedKv.js';
import { serializedKvWrite } from './kvWriteQueue.js';

/** The KV calls the documents need (`KvClient` has them). */
export interface ShellDocsKv {
  get<T = unknown>(ns: string, key: string): Promise<KvValue<T> | null>;
  set<T = unknown>(ns: string, key: string, value: T): Promise<KvValue<T>>;
  del(ns: string, key: string): Promise<boolean>;
}

export interface ShellWorkspacesDeps {
  kv: () => ShellDocsKv;
  /** The kernel's shell sessions; null when the running core has none yet (only the default shell). */
  shells: () => Pick<core.ShellSessionStore, 'list'> | null;
}

export interface ShellWorkspaces {
  /** The user's shell ids, `default` first. Only `default` when the kernel can't say. */
  shellIdsOf(userId: string): Promise<string[]>;
  read<T = unknown>(userId: string, shellSessionId: string): Promise<KvValue<T> | null>;
  write<T = unknown>(userId: string, shellSessionId: string, value: T, opts?: { previous?: unknown }): Promise<KvValue<T>>;
  /** Delete a created shell's document (never the default one's). */
  remove(userId: string, shellSessionId: string): Promise<boolean>;
  /** Run `fn` in the write queue of this shell's document (the KV route's queue). */
  serialized<T>(userId: string, shellSessionId: string, fn: () => Promise<T>): Promise<T>;
}

interface WorkspaceDocShape {
  workspaces?:        Array<{ id?: unknown; name?: unknown; layoutId?: unknown; members?: unknown[] }>;
  activeWorkspaceId?: unknown;
}

function docKey(shellSessionId: string): string {
  const key = core.shellWorkspacesKey(shellSessionId);
  if (!key) throw new Error(`invalid shell session id: ${shellSessionId}`);
  return key;
}

/** The KV route's queue id for a document: `<namespace>:<key>`, as stored. */
export const shellDocQueueId = (userId: string, shellSessionId: string): string =>
  `${core.userPrefsNamespace(userId)}:${docKey(shellSessionId)}`;

/** The same events a browser-side PUT of `os/workspaces` has always caused, plus whose shell it is. */
export function emitWorkspacesWrite(userId: string, shellSessionId: string, value: unknown, previous?: unknown): void {
  const scope = { userId, shellSessionId };
  core.OsEventBus.emit('kv:changed', { namespace: 'os', key: 'workspaces', value, ...scope });
  if (!value || typeof value !== 'object') return;
  const n = value as WorkspaceDocShape;
  if (!Array.isArray(n.workspaces) || typeof n.activeWorkspaceId !== 'string') return;
  core.OsEventBus.emit('workspaces:changed', {
    workspaces: n.workspaces.map((w) => ({
      id:          String(w.id ?? ''),
      name:        String(w.name ?? ''),
      layoutId:    String(w.layoutId ?? 'tiling'),
      memberCount: Array.isArray(w.members) ? w.members.length : 0,
    })),
    activeWorkspaceId: n.activeWorkspaceId,
    ...scope,
  });
  const prevActive = previous && typeof previous === 'object' ? (previous as WorkspaceDocShape).activeWorkspaceId : undefined;
  if (prevActive !== undefined && prevActive !== n.activeWorkspaceId) {
    core.OsEventBus.emit('workspace:activated', { workspaceId: n.activeWorkspaceId, ...scope });
  }
}

export function createShellWorkspaces(deps: ShellWorkspacesDeps): ShellWorkspaces {
  return {
    async shellIdsOf(userId) {
      try {
        const store = deps.shells();
        if (!store) return [core.DEFAULT_SHELL_SESSION_ID];
        const ids = (await store.list(userId)).map((r) => r.id).filter((id) => id !== core.DEFAULT_SHELL_SESSION_ID);
        return [core.DEFAULT_SHELL_SESSION_ID, ...ids];
      } catch {
        return [core.DEFAULT_SHELL_SESSION_ID];
      }
    },
    read(userId, shellSessionId) {
      return core.readShellWorkspaces(deps.kv(), userId, shellSessionId);
    },
    async write(userId, shellSessionId, value, opts = {}) {
      const stored = await core.writeShellWorkspaces(deps.kv(), userId, shellSessionId, value);
      emitWorkspacesWrite(userId, shellSessionId, stored.value, opts.previous);
      return stored;
    },
    async remove(userId, shellSessionId) {
      const removed = await core.deleteShellWorkspaces(deps.kv(), userId, shellSessionId);
      if (removed) core.OsEventBus.emit('kv:changed', { namespace: 'os', key: 'workspaces', value: null, userId, shellSessionId });
      return removed;
    },
    serialized(userId, shellSessionId, fn) {
      return serializedKvWrite(shellDocQueueId(userId, shellSessionId), fn);
    },
  };
}

/** The running shell's documents: the shared KV client and the kernel's shell sessions. */
export const shellWorkspaces: ShellWorkspaces = createShellWorkspaces({
  kv: () => sharedKv() as unknown as ShellDocsKv,
  shells: () => (core.getAuthServices() as { shellSessions?: core.ShellSessionStore }).shellSessions ?? null,
});
