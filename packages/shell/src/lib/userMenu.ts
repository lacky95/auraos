/**
 * Data for the top bar's user menu, from real sources only. A value the
 * system does not report leaves its row hidden instead of being made up.
 *
 *   user     GET /api/user/me (D46): display name, username, role, verified
 *   session  this tab's shell client session (ClientSession.astro) and the browser
 *   system   GET /api/os/about (owner only): version, branch, host name;
 *            the readable system name (D164) and the system id from /api/user/me
 */

export interface UserMenuInfo {
  name: string | null;
  role: string | null;
  device: string | null;
  systemName: string | null;
  systemId: string | null;
  version: string | null;
  host: string | null;
}

interface UserMe {
  userId?: string; username?: string; role?: string; isOwner?: boolean; verified?: boolean;
  systemId?: string; systemName?: string | null; profile?: { displayName?: string };
}
interface About { version?: string; git?: { branch?: string | null }; host?: { hostname?: string } }

async function json<T>(url: string): Promise<T | null> {
  try {
    const r = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
    return r.ok ? await r.json() as T : null;
  } catch {
    return null;
  }
}

function browserName(): string | null {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return 'Edge';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return null;
}

/** This tab as a screen: the browser and the short id of its client session. */
function deviceLabel(): string | null {
  const sid = (window as unknown as { __auraClientSession?: { sid?: string | null } }).__auraClientSession?.sid;
  const parts = [browserName(), sid ? `#${sid.slice(0, 6)}` : null].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

let aboutOnce: Promise<About | null> | null = null;

export async function loadUserMenuInfo(): Promise<UserMenuInfo> {
  // /api/os/about runs git on the server: once per page is enough.
  aboutOnce ??= json<About>('/api/os/about');
  const [me, about] = await Promise.all([json<UserMe>('/api/user/me'), aboutOnce]);
  const role = me?.isOwner ? 'Owner' : me?.role ? cap(me.role) : null;
  const version = about?.version ? `v${about.version}${about.git?.branch ? ` · ${about.git.branch}` : ''}` : null;
  return {
    name: me?.profile?.displayName ?? me?.username ?? null,
    role: role ? `${role} · ${me?.verified ? 'signed in' : 'not signed in'}` : null,
    device: deviceLabel(),
    // A released name still leaves the row, for the id behind it.
    systemName: me?.systemId ? me.systemName ?? 'No name' : null,
    systemId: me?.systemId ?? null,
    version,
    host: about?.host?.hostname ?? null,
  };
}
