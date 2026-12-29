/**
 * `/api/os/shells` (D163): the signed-in user's shell sessions. The kernel
 * keeps the records and decides ownership (core `auth/ShellSessions.ts`);
 * this module translates HTTP and handles the shell's own content, the
 * per-shell workspaces documents (lib/shellWorkspaces.ts).
 *
 *   GET    /api/os/shells        → { shells: [record + attachedClients] }
 *   POST   /api/os/shells        {name?} → 201 record (its document seeded)
 *   PATCH  /api/os/shells/<id>   {name: string|null} → record
 *   DELETE /api/os/shells/<id>   → { deleted, moved, workspaceId? }
 *
 * Only a `user` principal (a login session) has shell sessions; anyone else
 * is refused (403). The user is always the verified caller's: an unknown id
 * and another user's id are both 404 `SHELL_SESSION_NOT_FOUND`.
 *
 * Deleting a shell never stops an instance or closes an activity: windows
 * found only in that shell's document move into one new workspace of the
 * default shell, named after the deleted shell. Then the record and the
 * document go, and `shell:sessionsChanged` tells the tabs.
 */
import * as core from '@aura/core';
import type { ShellSessionRecord, ShellSessionStore, ClientSessionStore } from '@aura/core';
import { authenticate } from './auth.js';
import { jsonResponse } from './appResponse.js';
import { readJson } from './notificationCaller.js';
import { shellWorkspaces, type ShellWorkspaces } from './shellWorkspaces.js';

export interface ShellSessionsApiDeps {
  /** The verified caller: its user and principal kind; null when the credential doesn't verify. */
  caller: (request: Request) => Promise<{ userId: string; kind: string } | null>;
  shells: () => Pick<ShellSessionStore, 'list' | 'get' | 'create' | 'rename' | 'delete'> | null;
  clients: () => Pick<ClientSessionStore, 'listByUser'> | null;
  workspaces: ShellWorkspaces;
}

const services = () => core.getAuthServices() as { shellSessions?: ShellSessionStore; clientSessions?: ClientSessionStore };

export const defaultShellSessionsApiDeps: ShellSessionsApiDeps = {
  caller: async (request) => {
    const p = await authenticate(request);
    if (p instanceof Response) return null;
    return p.kind === 'user' ? { userId: p.userId, kind: p.kind } : { userId: '', kind: p.kind };
  },
  shells: () => services().shellSessions ?? null,
  clients: () => services().clientSessions ?? null,
  workspaces: shellWorkspaces,
};

const err = (status: number, error: string, code?: string) => jsonResponse({ error, ...(code ? { code } : {}) }, status);
const notFound = () => err(404, 'Unknown shell session', core.SHELL_SESSION_ERROR_CODES.notFound);

/** The caller's user, or the refusal. */
async function userOf(request: Request, deps: ShellSessionsApiDeps): Promise<string | Response> {
  const caller = await deps.caller(request);
  if (caller === null) return err(401, 'invalid or expired credential');
  if (caller.kind !== 'user' || !caller.userId) return err(403, 'Shell sessions belong to a signed-in user');
  return caller.userId;
}

function storeOf(deps: ShellSessionsApiDeps): Pick<ShellSessionStore, 'list' | 'get' | 'create' | 'rename' | 'delete'> | Response {
  return deps.shells() ?? err(503, 'shell sessions are not available in the running core yet');
}

function fromError(e: unknown): Response {
  const x = e as { code?: unknown; status?: unknown; message?: unknown };
  if (typeof x?.code === 'string' && typeof x.status === 'number') return err(x.status, String(x.message), x.code);
  return err(500, `shell sessions: ${(e as Error)?.message ?? String(e)}`);
}

export async function listShells(request: Request, deps: ShellSessionsApiDeps = defaultShellSessionsApiDeps): Promise<Response> {
  const userId = await userOf(request, deps);
  if (userId instanceof Response) return userId;
  const store = storeOf(deps);
  if (store instanceof Response) return store;
  try {
    const shells = await store.list(userId);
    // A tab that names no shell shows the default one.
    const attached = new Map<string, number>();
    for (const c of (await deps.clients()?.listByUser(userId).catch(() => [])) ?? []) {
      const id = c.shellSessionId ?? core.DEFAULT_SHELL_SESSION_ID;
      attached.set(id, (attached.get(id) ?? 0) + 1);
    }
    return jsonResponse({ shells: shells.map((s) => ({ ...s, attachedClients: attached.get(s.id) ?? 0 })) });
  } catch (e) {
    return fromError(e);
  }
}

export async function createShell(request: Request, deps: ShellSessionsApiDeps = defaultShellSessionsApiDeps): Promise<Response> {
  const userId = await userOf(request, deps);
  if (userId instanceof Response) return userId;
  const store = storeOf(deps);
  if (store instanceof Response) return store;
  const body = await readJson(request);
  if (body instanceof Response) return body;
  const name = body['name'];
  if (name !== undefined && name !== null && typeof name !== 'string') return err(400, 'name must be a string or null', core.SHELL_SESSION_ERROR_CODES.invalidName);
  try {
    const rec = await store.create(userId, { ...(name !== undefined ? { name: name as string | null } : {}) });
    // A new shell starts like a fresh desktop.
    await deps.workspaces.write(userId, rec.id, core.DEFAULT_WORKSPACE_STATE);
    core.OsEventBus.emit('shell:sessionsChanged', { userId, shellSessionId: rec.id, change: 'created' });
    return jsonResponse(rec, 201);
  } catch (e) {
    return fromError(e);
  }
}

export async function renameShell(request: Request, id: string, deps: ShellSessionsApiDeps = defaultShellSessionsApiDeps): Promise<Response> {
  const userId = await userOf(request, deps);
  if (userId instanceof Response) return userId;
  const store = storeOf(deps);
  if (store instanceof Response) return store;
  const body = await readJson(request);
  if (body instanceof Response) return body;
  if (!('name' in body)) return err(400, 'PATCH body must be `{ "name": <string|null> }`', core.SHELL_SESSION_ERROR_CODES.invalidName);
  const name = body['name'];
  if (name !== null && typeof name !== 'string') return err(400, 'name must be a string or null', core.SHELL_SESSION_ERROR_CODES.invalidName);
  try {
    const rec = await store.rename(userId, id, name);
    if (!rec) return notFound();
    core.OsEventBus.emit('shell:sessionsChanged', { userId, shellSessionId: rec.id, change: 'renamed' });
    return jsonResponse(rec);
  } catch (e) {
    return fromError(e);
  }
}

export async function deleteShell(request: Request, id: string, deps: ShellSessionsApiDeps = defaultShellSessionsApiDeps): Promise<Response> {
  const userId = await userOf(request, deps);
  if (userId instanceof Response) return userId;
  const store = storeOf(deps);
  if (store instanceof Response) return store;
  if (id === core.DEFAULT_SHELL_SESSION_ID) {
    return err(409, 'the default shell cannot be deleted', core.SHELL_SESSION_ERROR_CODES.defaultProtected);
  }
  try {
    const rec = await store.get(userId, id);
    if (!rec) return notFound();
    // The record first: a write that waits for this document's queue finds the shell gone and writes nothing.
    if (!(await store.delete(userId, id))) return notFound();
    const ws = deps.workspaces;
    const result = await ws.serialized(userId, id, async () => {
      const doc = (await ws.read<WorkspaceDoc>(userId, id))?.value;
      const moved = doc ? await moveExclusiveWindows(userId, id, rec, doc, ws) : { moved: [] as string[] };
      await ws.remove(userId, id);
      return moved;
    });
    core.OsEventBus.emit('shell:sessionsChanged', { userId, shellSessionId: id, change: 'deleted' });
    return jsonResponse({ deleted: true, ...result });
  } catch (e) {
    return fromError(e);
  }
}

interface WorkspaceDoc {
  workspaces: Array<{ id: string; name?: string; layoutId?: string; members?: string[]; activities?: Record<string, unknown>; [k: string]: unknown }>;
  activeWorkspaceId: string;
  [k: string]: unknown;
}

const isDoc = (v: unknown): v is WorkspaceDoc =>
  !!v && typeof v === 'object' && Array.isArray((v as WorkspaceDoc).workspaces) && typeof (v as WorkspaceDoc).activeWorkspaceId === 'string';

const membersOf = (doc: WorkspaceDoc): string[] => doc.workspaces.flatMap((w) => (Array.isArray(w.members) ? w.members : []));

/** The windows of `doc` (in order, once each) that no other of `others` holds. */
export function exclusiveMembers(doc: WorkspaceDoc, others: WorkspaceDoc[]): string[] {
  const elsewhere = new Set(others.flatMap(membersOf));
  return [...new Set(membersOf(doc))].filter((m) => !elsewhere.has(m));
}

/**
 * Append one workspace named `name` holding `members` to `target` (its
 * active workspace stays). The members' per-window shell state
 * (`activities`) comes along from `source`. A pure function.
 */
export function withMovedWorkspace(target: WorkspaceDoc, source: WorkspaceDoc, members: string[], name: string): { doc: WorkspaceDoc; workspaceId: string } {
  let maxN = 0;
  for (const w of target.workspaces) {
    const m = /^ws-(\d+)$/.exec(w.id);
    if (m) maxN = Math.max(maxN, Number(m[1]));
  }
  const workspaceId = `ws-${maxN + 1}`;
  const activities: Record<string, unknown> = {};
  for (const w of source.workspaces) {
    for (const [k, v] of Object.entries(w.activities ?? {})) if (members.includes(k) && !(k in activities)) activities[k] = v;
  }
  const doc = structuredClone(target);
  doc.workspaces.push({
    id: workspaceId, name, layoutId: 'tiling', members: [...members],
    ...(Object.keys(activities).length ? { activities } : {}),
  });
  return { doc, workspaceId };
}

/** Move the windows only the deleted shell holds into the default shell. Nothing is stopped or closed. */
async function moveExclusiveWindows(
  userId: string, id: string, rec: ShellSessionRecord, doc: WorkspaceDoc, ws: ShellWorkspaces,
): Promise<{ moved: string[]; workspaceId?: string }> {
  if (!isDoc(doc)) return { moved: [] };
  const others: WorkspaceDoc[] = [];
  for (const shellId of await ws.shellIdsOf(userId)) {
    if (shellId === id) continue;
    const other = (await ws.read(userId, shellId))?.value;
    if (isDoc(other)) others.push(other);
  }
  const moved = exclusiveMembers(doc, others);
  if (!moved.length) return { moved };
  const name = rec.name ?? `Shell ${id.slice(3, 7)}`;
  return ws.serialized(userId, core.DEFAULT_SHELL_SESSION_ID, async () => {
    const entry = await ws.read(userId, core.DEFAULT_SHELL_SESSION_ID);
    const target = isDoc(entry?.value) ? entry.value : structuredClone(core.DEFAULT_WORKSPACE_STATE) as unknown as WorkspaceDoc;
    // Re-check against the default shell as it is now: a window a tab put there meanwhile stays where it is.
    const still = moved.filter((m) => !membersOf(target).includes(m));
    if (!still.length) return { moved: [] };
    const next = withMovedWorkspace(target, doc, still, name);
    await ws.write(userId, core.DEFAULT_SHELL_SESSION_ID, next.doc, { previous: entry?.value });
    return { moved: still, workspaceId: next.workspaceId };
  });
}

/** What the desktop page (index.astro) renders as `#aura-initial-shell`. */
export interface PageShell {
  id: string;
  name?: string;
  /** The refused `?shell=`, when the page fell back to the default shell. */
  requested?: string;
  notice?: 'not-found';
}

/**
 * The shell a desktop page request shows: `?shell=<id>` when it is the
 * signed-in user's own (the kernel's record), else the default shell plus a
 * notice. No `shell` (or `default`) is the default shell without asking the
 * kernel, so a page that names nothing renders exactly as before.
 */
export async function resolvePageShell(
  requested: string | null,
  caller: { userId: string; kind: string } | null,
  shells: () => Pick<ShellSessionStore, 'get'> | null = () => services().shellSessions ?? null,
): Promise<PageShell> {
  if (!requested || requested === core.DEFAULT_SHELL_SESSION_ID) return { id: core.DEFAULT_SHELL_SESSION_ID };
  const fallback: PageShell = { id: core.DEFAULT_SHELL_SESSION_ID, requested: requested.slice(0, 64), notice: 'not-found' };
  if (!caller || caller.kind !== 'user' || !core.isShellSessionId(requested)) return fallback;
  const rec = await shells()?.get(caller.userId, requested).catch(() => null);
  return rec ? { id: rec.id, ...(rec.name ? { name: rec.name } : {}) } : fallback;
}
