import type { APIRoute } from 'astro';
import {
  DEFAULT_SHELL_SESSION_ID, DEFAULT_WORKSPACE_STATE, OsEventBus, SHELL_SESSION_ERROR_CODES, ThemeManager,
  appStorageNamespace, getAuthServices, isShellSessionId, isUserPrefKey, legacyAppNamespace, userPrefsNamespace,
  type ColorMode, type ShellSessionStore,
} from '@aura/core';
import { isValidKey, isValidNamespace, type KvNamespace, type KvValue } from '@aura/kv-store';
import { requestUser } from '../../../lib/userContext.js';
import { sharedKv } from '../../../lib/sharedKv.js';
import { withEtag } from '../../../lib/etag.js';
import { serializedKvWrite } from '../../../lib/kvWriteQueue.js';
import { shellWorkspaces, type ShellWorkspaces } from '../../../lib/shellWorkspaces.js';

/**
 * OS-wide key-value store proxy.
 *
 * URL shape:
 *   /api/kv/os/<key>             → OS-wide config (theme, workspaces, …)
 *   /api/kv/app/<appId>/<key>    → per-app private bucket
 *
 * GET    returns `{ value, updatedAt }` (404 if absent).
 * PUT    body `{ value }` writes; emits `kv:changed` on the OS event bus.
 *        Optional `ifUpdatedAt` (the `updatedAt` the edit is based on):
 *        when the stored value is newer, nothing is written and the answer
 *        is 409 `{ error, current: { value, updatedAt } }`.
 * DELETE removes the key; same event with `value: null`.
 *
 * Per user (D46). The user is the verified caller's (lib/userContext.ts),
 * never something the request names:
 *   • `os/<pref>` for a per-user preference (core `USER_PREF_KEYS`: theme,
 *     locale, keymap, workspaces, app-mru, session, lastWindow, dock-pins,
 *     launcher-tags) is the caller's own
 *     `user/<userId>/prefs:<pref>`. A read falls back to the shared `os`
 *     value from before the move, for one release; a write never touches it.
 *   • `app/<id>/<key>` is the app's storage for the caller's user,
 *     `app/<id>/u/<userId>`, falling back to the pre-D46 `app/<id>` bucket on
 *     a read. `?shared=1` is the app's storage for all its users,
 *     `app/<id>/shared` (`osClient.storage.shared`).
 *   The event names the logical address (`os`, `app/<id>`) plus `userId` or
 *   `shared`, so every subscriber keeps its filter.
 *
 * Shell sessions (D163). `os/workspaces?shell=<id>` is the workspaces
 * document of the caller's shell session `<id>` (lib/shellWorkspaces.ts).
 * Without `shell` (or `shell=default`) it is the default shell's, exactly as
 * before, including the 404 text "No value at os:workspaces" the client's boot
 * retry reads. Another shell:
 *   • only a `user` principal names one (any other caller: 403);
 *   • it must be the caller's (core shellSessions.get); unknown or another
 *     user's: 404 `code: SHELL_SESSION_NOT_FOUND`;
 *   • a missing document reads as the default state (`updatedAt: 0`).
 * Each document has its own write queue and `updatedAt`. `shell` on any
 * other key, and the stored sub-keys `os/workspaces/<x>`, are refused.
 *
 * Who may read and write which key is the route access manifest's
 * (routeManifest.ts, `/api/kv/[...path]`), applied by the middleware:
 *   • `os.*`          read by the owner and any app; written by the owner, or
 *                     an app holding `system.kv.os.<topic>.write`
 *   • `app/<id>.*`    only app `<id>`, and the owner
 * An app is the verified caller (instance token or gateway claim), never a
 * Referer; that rule applies to app callers in every access mode.
 */
/** What the route reads from the system; tests hand in their own. */
export interface KvRouteDeps {
  kv: () => Pick<ReturnType<typeof sharedKv>, 'get' | 'set' | 'del'>;
  /** The verified caller: its user and principal kind; null when the credential doesn't verify. */
  caller: (request: Request) => Promise<{ userId: string; kind: string } | null>;
  /** The kernel's shell sessions; null when the running core has none yet. */
  shells: () => Pick<ShellSessionStore, 'get'> | null;
  workspaces: ShellWorkspaces;
}

const defaultDeps: KvRouteDeps = {
  kv: () => sharedKv(),
  caller: (request) => requestUser(request),
  shells: () => (getAuthServices() as { shellSessions?: ShellSessionStore }).shellSessions ?? null,
  workspaces: shellWorkspaces,
};

export const ALL: APIRoute = ({ params, request }) => handleKv(params['path'] ?? '', request);

export async function handleKv(path: string, request: Request, deps: KvRouteDeps = defaultDeps): Promise<Response> {
  const segments = path.split('/').filter(Boolean);
  if (segments.length < 2) {
    return jsonError('Path must be `<namespace>/<key>` — e.g. `/api/kv/os/theme`', 400);
  }

  // First two segments form the namespace for `app/<id>`; first one only for `os`.
  let ns:  string;
  let key: string;
  if (segments[0] === 'app') {
    if (segments.length < 3) return jsonError('app namespace needs <appId>/<key>', 400);
    ns  = `app/${segments[1]}`;
    key = segments.slice(2).join('/');
  } else {
    ns  = segments[0]!;
    key = segments.slice(1).join('/');
  }

  // The `context:*` namespace (Aura Context env/secrets) is OS-managed and
  // must NEVER be reachable through the public KV proxy — an app could
  // otherwise read every stored token. It is only accessible via the
  // dedicated /api/os/context API and the server-internal ContextStore.
  if (ns.startsWith('context')) {
    return jsonError('The context namespace is OS-managed and not accessible via KV', 403);
  }

  if (!isValidNamespace(ns))  return jsonError(`Invalid namespace '${ns}'`,  400);
  if (!isValidKey(key))       return jsonError(`Invalid key '${key}'`,       400);

  const namespace = ns as KvNamespace;
  const method = request.method.toUpperCase();

  // D163: a shell's document is addressed by `?shell=`, never by its stored
  // sub-key (that path would otherwise fall through to an OS-wide `os` key).
  const shellParam = new URL(request.url).searchParams.get('shell');
  if (namespace === 'os' && key.startsWith('workspaces/')) {
    return jsonError('A shell\'s workspaces are `os/workspaces?shell=<id>`', 400);
  }
  const workspacesDoc = namespace === 'os' && key === 'workspaces';
  if (shellParam !== null && !workspacesDoc) return jsonError('`shell` applies to os/workspaces only', 400);

  const kv = deps.kv();

  try {
    if (workspacesDoc) return await workspacesRoute(request, method, shellParam ?? DEFAULT_SHELL_SESSION_ID, deps);

    // Where the caller's value lives (D46): `store` is read and written,
    // `fallback` only read. `namespace` stays the address the caller named.
    let store: KvNamespace = namespace;
    let fallback: KvNamespace | null = null;
    let scope: { userId?: string; shared?: true } = {};
    const perUserPref = namespace === 'os' && isUserPrefKey(key);
    if (perUserPref || namespace.startsWith('app/')) {
      const userId = (await deps.caller(request))?.userId ?? null;
      if (userId === null) return jsonError('invalid or expired credential', 401);
      const shared = namespace !== 'os' && new URL(request.url).searchParams.get('shared') === '1';
      if (perUserPref) {
        store = userPrefsNamespace(userId);
        fallback = 'os';
        scope = { userId };
      } else {
        const appId = namespace.slice('app/'.length);
        store = shared ? appStorageNamespace(appId, 'shared') : appStorageNamespace(appId, { userId });
        fallback = shared ? null : legacyAppNamespace(appId);
        scope = shared ? { shared: true } : { userId };
      }
    }
    const read = async () => (await kv.get(store, key)) ?? (fallback ? await kv.get(fallback, key) : null);

    if (method === 'GET' || method === 'HEAD') {
      const entry = await read();
      if (entry === null) return jsonError(`No value at ${namespace}:${key}`, 404);
      // ETag: unchanged values (polled config, keymap, workspaces) answer 304.
      return withEtag(request, JSON.stringify(entry), 'application/json');
    }

    if (method === 'PUT' || method === 'POST') {
      const body = await readPutBody(request);
      if (body instanceof Response) return body;
      const { value, ifUpdatedAt } = body;
      const result = await serializedKvWrite(`${store}:${key}`, async () => {
        const previous = await read();
        // Optimistic concurrency (opt-in): the writer says which version its
        // edit is based on. A newer stored value means the writer's copy is
        // stale — e.g. a tab resumed after a day — and writing it would roll
        // every change since back. 409 hands the writer the current value
        // to rebase on instead.
        if (ifUpdatedAt !== null && previous && previous.updatedAt !== ifUpdatedAt) {
          return { conflict: previous } as const;
        }
        return { previous, stored: await kv.set(store, key, value) } as const;
      });
      if ('conflict' in result) {
        return jsonResponse({ error: `Stale write to ${namespace}:${key}`, current: result.conflict }, 409);
      }
      const { previous, stored } = result;
      OsEventBus.emit('kv:changed', {
        namespace: namespace as 'os' | `app/${string}`,
        key,
        value: stored.value,
        ...scope,
      });
      // Legacy event bridge: until every consumer migrates to subscribing on
      // `kv:changed`, the theme key also re-emits the typed events from before
      // the KV refactor (`theme:changed`, `mode:changed`). `os/workspaces`
      // re-emits `workspaces:changed` through lib/shellWorkspaces.ts.
      if (namespace === 'os' && key === 'theme') {
        emitThemeOrModeChanged(stored.value, previous?.value);
      }
      return jsonResponse(stored);
    }

    if (method === 'DELETE') {
      // The caller's own value only: an old shared value stays for the fallback (F0).
      const removed = await kv.del(store, key);
      if (removed) {
        OsEventBus.emit('kv:changed', { namespace: namespace as 'os' | `app/${string}`, key, value: null, ...scope });
      }
      return jsonResponse({ removed });
    }

    return jsonError(`Method ${method} not supported`, 405);
  } catch (err) {
    return jsonError(`KV error: ${(err as Error).message}`, 500);
  }
}

async function readPutBody(request: Request): Promise<{ value: unknown; ifUpdatedAt: number | null } | Response> {
  const body = await request.json().catch(() => null) as { value?: unknown; ifUpdatedAt?: unknown } | null;
  if (!body || !('value' in body)) {
    return jsonError('PUT body must be `{ "value": <json> }`', 400);
  }
  return { value: body.value, ifUpdatedAt: typeof body.ifUpdatedAt === 'number' ? body.ifUpdatedAt : null };
}

const shellNotFound = () => jsonResponse({ error: 'Unknown shell session', code: SHELL_SESSION_ERROR_CODES.notFound }, 404);

/**
 * `os/workspaces`: one shell's workspaces document of the caller's user
 * (D163). The default shell keeps today's behaviour: read with the `os`
 * fallback, the same 404 text, the same events (now also naming the user
 * and the shell).
 */
async function workspacesRoute(request: Request, method: string, shellId: string, deps: KvRouteDeps): Promise<Response> {
  const isDefault = shellId === DEFAULT_SHELL_SESSION_ID;
  const caller = await deps.caller(request);
  if (caller === null) return jsonError('invalid or expired credential', 401);
  const userId = caller.userId;
  if (!isDefault) {
    // A login session names a shell; an app or a key acts on the default shell only.
    if (caller.kind !== 'user') return jsonError('Only a signed-in user names a shell session', 403);
    if (!isShellSessionId(shellId)) return shellNotFound();
  }
  const exists = async () => isDefault || !!(await deps.shells()?.get(userId, shellId));
  if (!(await exists())) return shellNotFound();
  const ws = deps.workspaces;

  if (method === 'GET' || method === 'HEAD') {
    const entry = await ws.read(userId, shellId);
    if (entry === null) {
      if (isDefault) return jsonError('No value at os:workspaces', 404);
      // A shell whose document is missing starts like a fresh desktop.
      const seed: KvValue = { value: DEFAULT_WORKSPACE_STATE, updatedAt: 0 };
      return withEtag(request, JSON.stringify(seed), 'application/json');
    }
    return withEtag(request, JSON.stringify(entry), 'application/json');
  }

  if (method === 'PUT' || method === 'POST') {
    const body = await readPutBody(request);
    if (body instanceof Response) return body;
    const { value, ifUpdatedAt } = body;
    const result = await ws.serialized(userId, shellId, async () => {
      // Deleted while this write waited: never recreate its document.
      if (!(await exists())) return { gone: true } as const;
      const previous = await ws.read(userId, shellId);
      // Optimistic concurrency, per document (see the general PUT above).
      if (ifUpdatedAt !== null && previous && previous.updatedAt !== ifUpdatedAt) {
        return { conflict: previous } as const;
      }
      return { stored: await ws.write(userId, shellId, value, { previous: previous?.value }) } as const;
    });
    if ('gone' in result) return shellNotFound();
    if ('conflict' in result) {
      return jsonResponse({ error: 'Stale write to os:workspaces', current: result.conflict }, 409);
    }
    return jsonResponse(result.stored);
  }

  if (method === 'DELETE') {
    if (!isDefault) return jsonResponse({ removed: await ws.serialized(userId, shellId, () => ws.remove(userId, shellId)) });
    // The caller's own value only: an old shared value stays for the fallback (F0).
    const removed = await deps.kv().del(userPrefsNamespace(userId), 'workspaces');
    if (removed) {
      OsEventBus.emit('kv:changed', { namespace: 'os', key: 'workspaces', value: null, userId, shellSessionId: shellId });
    }
    return jsonResponse({ removed });
  }

  return jsonError(`Method ${method} not supported`, 405);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function jsonError(message: string, status: number): Response {
  return jsonResponse({ error: message }, status);
}

interface ThemeKvShape {
  themeIdDark?:  string;
  themeIdLight?: string;
  colorMode?:    string;
}
const KNOWN_MODES: readonly ColorMode[] = ['light', 'dark', 'auto'];

function emitThemeOrModeChanged(next: unknown, prev: unknown): void {
  if (!next || typeof next !== 'object') return;
  const n = next as ThemeKvShape;
  const p = (prev && typeof prev === 'object' ? prev : {}) as ThemeKvShape;
  const themeIdDark  = typeof n.themeIdDark  === 'string' ? n.themeIdDark  : ThemeManager.DEFAULT_THEME_ID_DARK;
  const themeIdLight = typeof n.themeIdLight === 'string' ? n.themeIdLight : ThemeManager.DEFAULT_THEME_ID_LIGHT;
  const colorMode    = (KNOWN_MODES.includes(n.colorMode as ColorMode) ? n.colorMode : ThemeManager.DEFAULT_COLOR_MODE) as ColorMode;
  if (!ThemeManager.getTheme(themeIdDark) || !ThemeManager.getTheme(themeIdLight)) return;
  const { theme: active, resolvedMode } = ThemeManager.resolveActiveTheme(themeIdLight, themeIdDark, colorMode);
  const themeMoved = p.themeIdDark !== themeIdDark || p.themeIdLight !== themeIdLight;
  const modeMoved  = p.colorMode   !== colorMode;
  if (themeMoved) {
    OsEventBus.emit('theme:changed', {
      themeId:      active.id,
      themeName:    active.name,
      themeIdDark,
      themeIdLight,
      colorMode,
      resolvedMode,
      activeTone:   active.tone,
      framework:    { id: active.framework.id, version: active.framework.version },
    });
  }
  if (modeMoved) {
    OsEventBus.emit('mode:changed', {
      themeId:      active.id,
      themeIdDark,
      themeIdLight,
      colorMode,
      resolvedMode,
      activeTone:   active.tone,
      framework:    { id: active.framework.id, version: active.framework.version },
    });
  }
}
