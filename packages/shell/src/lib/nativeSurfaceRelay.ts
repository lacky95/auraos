/**
 * The shell's relay from app windows to the native surface host (K-4).
 *
 * Under a native host (Capacitor Android, Electron later) the shell document can
 * call the host's `AuraBrowser` plugin (lib/nativeSurface.ts); app frames cannot.
 * App windows ask the shell over AuraChannel (`aura.surface.*`), and this module
 * decides what of that reaches the host:
 *
 *   - the sender is the exact `.app-slot` iframe window (resolved by the caller
 *     from `ev.source`), and its owner window id and app id come from the shell's
 *     own view table, never from the message;
 *   - surface ids are local to the sending window (`nativeSurfaceId`);
 *   - `attach` needs the declared permission `native.surface`
 *     (NATIVE_SURFACE_PERMISSION; the system app com.aura.webviewer declares it);
 *   - URLs are http(s) only, parsed; command options are built per method from
 *     an allowlist (`nativeCommandOptions`).
 *
 * Every refusal is a returned reason, so tests and the debug log can see why.
 */
import * as nativeSurface from './nativeSurface.ts';

/** Manifest permission an app declares to open a native surface over its window. */
export const NATIVE_SURFACE_PERMISSION = 'native.surface';

export interface SurfaceSender {
  /** The sending window's view id (the shell's, from the slot): the id namespace. */
  owner: string;
  /** The app the window belongs to, from the shell's view table. */
  appId: string;
}

export interface SurfaceRelayDeps {
  /** Resolve the sending app frame to its window and app; null = not an app window. */
  senderOf(frame: HTMLIFrameElement): SurfaceSender | null;
  /** Whether `appId` declares `native.surface` (its effective manifest). */
  mayAttach(appId: string): Promise<boolean>;
  /** The native surface module; replaceable in tests. */
  surface?: Pick<typeof nativeSurface, 'attach' | 'setRect' | 'detach' | 'command'>;
}

export type RelayOutcome =
  | 'ok'
  | 'not-surface-message'
  | 'no-sender'
  | 'bad-surface-id'
  | 'bad-action'
  | 'bad-rect'
  | 'bad-url'
  | 'not-permitted'
  | 'refused';

export function readRect(v: unknown): nativeSurface.SurfaceRect | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  const x = Number(r['x']);
  const y = Number(r['y']);
  const width = Number(r['width']);
  const height = Number(r['height']);
  // Rejects NaN and Infinity, which is what a missing or non-numeric field
  // becomes — this rect crosses a postMessage boundary from an app.
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return null;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

/** Whether a manifest permission list allows attaching a native surface. */
export function permitsNativeSurface(permissions: unknown): boolean {
  return Array.isArray(permissions) && permissions.includes(NATIVE_SURFACE_PERMISSION);
}

export function createSurfaceRelay(deps: SurfaceRelayDeps) {
  const surface = deps.surface ?? nativeSurface;

  /** Handle one `aura.surface.{attach,setRect,detach,command}` from `frame`. */
  // @security-control native-surface-relay
  async function handle(type: string, data: Record<string, unknown>, frame: HTMLIFrameElement): Promise<RelayOutcome> {
    if (type !== 'aura.surface.attach' && type !== 'aura.surface.setRect'
     && type !== 'aura.surface.detach' && type !== 'aura.surface.command') return 'not-surface-message';
    const sender = deps.senderOf(frame);
    if (!sender || !sender.owner || !sender.appId) return 'no-sender';
    const surfaceId = data['surfaceId'];
    if (nativeSurface.nativeSurfaceId(sender.owner, surfaceId) === null) return 'bad-surface-id';
    const localId = surfaceId as string;

    if (type === 'aura.surface.command') {
      const action = typeof data['action'] === 'string' ? data['action'] : '';
      if (!(nativeSurface.SURFACE_COMMANDS as readonly string[]).includes(action)) return 'bad-action';
      const raw = data['payload'];
      const payload = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
      if (action === 'navigate' && !nativeSurface.safeHttpUrl(payload['url'])) return 'bad-url';
      return surface.command(frame, sender.owner, localId, action as nativeSurface.SurfaceCommand, payload) ? 'ok' : 'refused';
    }
    if (type === 'aura.surface.detach') {
      surface.detach(frame, sender.owner, localId);
      return 'ok';
    }
    const rect = readRect(data['rect']);
    if (!rect) return 'bad-rect';
    if (type === 'aura.surface.setRect') {
      surface.setRect(frame, sender.owner, localId, rect);
      return 'ok';
    }
    const url = nativeSurface.safeHttpUrl(data['url']);
    if (!url) return 'bad-url';
    if (!(await deps.mayAttach(sender.appId))) return 'not-permitted';
    // The frame may have gone (or been reassigned) while the permission was read.
    if (!frame.isConnected || deps.senderOf(frame)?.owner !== sender.owner) return 'no-sender';
    const chrome = data['chrome'] !== false;
    return surface.attach(frame, sender.owner, localId, url, rect, { chrome }) ? 'ok' : 'refused';
  }

  return { handle };
}
