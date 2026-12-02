// The Webviewer's own windows, from its server (MCP `open`, `list_windows`):
// open a window or a flight of this instance, point an existing one at an
// address, list them, and open an Aura app ref. Every call goes to the shell
// with this instance's token (osAuthHeaders), so the OS treats it as the
// Webviewer acting for itself: its own activities only, system apps refused.
import { OsClient, OsError, osAuthHeaders, osUrl, ownInstanceId } from '@aura/app-sdk';
import type { AuraRef } from './omnibox.ts';

export interface FlightOptions {
  mode?: 'free' | 'edge';
  /** The tab's place: an edge and the position along it (0..1). */
  anchor?: { edge: 'left' | 'right' | 'top' | 'bottom'; pos: number };
  size?: { w: number; h: number };
  folded?: boolean;
}

export interface WindowInfo {
  activityId: string;
  title?: string;
  /** The address the window was opened at or last navigated to (`?url=`), '' for the start view. */
  address: string;
  presentation: 'window' | 'flight';
  lastTransitionAt?: string;
}

export class OsCallError extends Error {
  readonly status: number;
  readonly code: string;
  readonly hint?: string;
  constructor(status: number, code: string, message: string, hint?: string) {
    super(message);
    this.status = status;
    this.code = code;
    if (hint) this.hint = hint;
  }
}

function self(): string {
  const id = ownInstanceId();
  if (!id) throw new OsCallError(500, 'no-instance', 'The Webviewer does not know its instance id (APP_INSTANCE_ID unset).');
  return id;
}

async function os<T>(method: string, path: `/${string}`, body?: unknown): Promise<T> {
  const url = osUrl(path);
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', ...osAuthHeaders(url) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new OsCallError(503, 'unavailable', `AuraOS did not answer (${(err as Error).message})`);
  }
  const data = await res.json().catch(() => null) as Record<string, unknown> | null;
  if (!res.ok) {
    const code = typeof data?.['error'] === 'string' && /^[a-z0-9-]+$/.test(data['error'] as string) ? data['error'] as string : `http-${res.status}`;
    const message = typeof data?.['message'] === 'string' ? data['message'] as string
      : typeof data?.['error'] === 'string' ? data['error'] as string : `AuraOS answered ${res.status}`;
    throw new OsCallError(res.status, code, message, typeof data?.['hint'] === 'string' ? data['hint'] as string : undefined);
  }
  return data as T;
}

/** The engine page for `address` (onActivityCreate builds the same). */
export const pagePath = (address: string) => `/?url=${encodeURIComponent(address)}`;

function addressOf(path: string | undefined): string {
  if (!path) return '';
  try { return new URL(path, 'http://h').searchParams.get('url') ?? ''; } catch { return ''; }
}

export async function listWindows(): Promise<WindowInfo[]> {
  const acts = await os<Array<Record<string, unknown>>>('GET', `/api/instances/${encodeURIComponent(self())}/activities`);
  return (Array.isArray(acts) ? acts : []).map((a) => ({
    activityId: String(a['activityId']),
    ...(typeof a['title'] === 'string' ? { title: a['title'] as string } : {}),
    address: addressOf(typeof a['path'] === 'string' ? a['path'] as string : undefined),
    presentation: a['presentation'] === 'flight' ? 'flight' : 'window',
    ...(a['lastTransitionAt'] ? { lastTransitionAt: String(a['lastTransitionAt']) } : {}),
  }));
}

/** A new window (or flight) of this instance showing `address`. */
export async function openWindow(address: string, opts: { title?: string; flight?: FlightOptions } = {}): Promise<string> {
  const body: Record<string, unknown> = { data: { url: address, ...(opts.title ? { title: opts.title } : {}) } };
  if (opts.flight) {
    body['presentation'] = 'flight';
    body['path'] = pagePath(address);
    body['flight'] = {
      ...(opts.flight.mode ? { mode: opts.flight.mode } : {}),
      ...(opts.flight.anchor ? { anchor: opts.flight.anchor } : {}),
      ...(opts.flight.size ? { size: opts.flight.size } : {}),
      folded: opts.flight.folded === true,
    };
  }
  const r = await os<{ activityId: string }>('POST', `/api/instances/${encodeURIComponent(self())}/activities`, body);
  return r.activityId;
}

/** Point an existing window at `address` by reloading its page (when the page channel is not there). */
export async function navigateWindow(activityId: string, address: string, title?: string): Promise<void> {
  await os('POST', `/api/activities/${encodeURIComponent(activityId)}/navigate`, { path: pagePath(address), ...(title ? { title } : {}) });
}

/** Unfold a flight (the closest thing to "bring to front" an app has). */
export async function unfoldFlight(activityId: string): Promise<void> {
  await os('PATCH', `/api/activities/${encodeURIComponent(activityId)}/flight`, { folded: false }).catch(() => {});
}

export type AppOpenResult =
  | { opened: true; appId: string; instanceId: string; activityId?: string; note?: string }
  | { opened: false; appId: string; reason: string };

/**
 * An Aura app ref opens as that app's own window (explicit MAIN intent), as
 * from the address bar. An activity ref gets a new window of its instance:
 * apps cannot focus another app's window. The OS refuses system apps (D45).
 */
export async function openAppRef(ref: AuraRef): Promise<AppOpenResult> {
  try {
    const r = await new OsClient().intents.start({
      action: 'aura.intent.action.MAIN', appId: ref.appId, ...(ref.instanceId ? { instanceId: ref.instanceId } : {}),
    });
    if (r.kind === 'started') {
      return {
        opened: true, appId: r.appId, instanceId: r.instanceId, ...(r.activityId ? { activityId: r.activityId } : {}),
        ...(ref.activityId ? { note: `a new window of ${r.instanceId}; apps cannot bring ${ref.activityId} itself to the front` } : {}),
      };
    }
    if (r.kind === 'rejected') return { opened: false, appId: ref.appId, reason: `${ref.appId} refused to open: ${r.message}` };
    return { opened: false, appId: ref.appId, reason: `no app ${ref.appId} is installed` };
  } catch (err) {
    if (err instanceof OsError && err.code === 'target-not-allowed') {
      return { opened: false, appId: ref.appId, reason: `${ref.appId} is a system app: the Webviewer cannot open or show system apps (open it from the launcher)` };
    }
    return { opened: false, appId: ref.appId, reason: `AuraOS did not open ${ref.ref}: ${(err as Error).message.replace(/^startIntent: /, '')}` };
  }
}
