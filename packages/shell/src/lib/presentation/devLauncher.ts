/**
 * TEMPORARY DEVELOPMENT LAUNCHER (Aura Native milestone 1). NOT a contract.
 *
 * Starting native applications is execution, which belongs to ARI (ADR 0024),
 * never to ANDI; the permanent path is an ARI runtime provider in the native
 * host (open decision D5). Until then, the native host offers a separate
 * development bridge interface, `aura-native-dev`, that this module alone
 * speaks. It is deliberately not part of `@aura/core`, and native
 * presentation works without it: a native activity whose window nobody
 * started just shows "native application not running".
 *
 * Wire (over `window.auraNativeQuery`, plain JSON):
 *   describe: {interface:'aura-native-dev', version:1, operation:'describe'}
 *             → {capabilities:{launch:'supported'|'unsupported'}}
 *   launch:   {interface:'aura-native-dev', version:1, operation:'launch', id, app}
 *             → {}   (the window arrives as an ANDI `mapped` event for `id`)
 *             → {existing}  the launch was handed to an already running
 *               instance, which showed the window of activity `existing`
 *               instead (compositor presentation protocol 4): `id` gets no
 *               window; not an error
 *   refusals: onFailure with `{code, message}` JSON or plain text.
 *
 * Remove this module, its use in nativePresentation.ts / index.astro, and the
 * host's `aura-native-dev` handler when D5 lands.
 */
import { queryNative } from '../nativeConnectors.ts';

export const DEV_INTERFACE = 'aura-native-dev';
export const DEV_VERSION = 1;

/**
 * How a launch ended: null = started (its window maps for `id`); `existing` =
 * answered by the already running activity `existing` (no window for `id`);
 * `error` = failed, with a message.
 */
export type DevLaunchOutcome = null | { existing: string } | { error: string };

/** Starts `app` for activity `id`. */
export type DevLaunch = (id: string, app: string) => Promise<DevLaunchOutcome>;

function failureText(text: string): string {
  try {
    const v = JSON.parse(text) as { code?: unknown; message?: unknown };
    if (typeof v.message === 'string' && v.message) return v.message;
    if (typeof v.code === 'string') return v.code;
  } catch { /* plain text */ }
  return text || 'no answer from the native host';
}

/** The dev launcher when the native host offers one, else null (never throws). */
export async function devLauncher(timeoutMs?: number): Promise<DevLaunch | null> {
  const a = await queryNative({ interface: DEV_INTERFACE, version: DEV_VERSION, operation: 'describe' }, timeoutMs);
  if (!a.ok) return null;
  const caps = (a.value as { capabilities?: { launch?: unknown } } | null)?.capabilities;
  if (caps?.launch !== 'supported') return null;
  return async (id, app) => {
    const r = await queryNative({ interface: DEV_INTERFACE, version: DEV_VERSION, operation: 'launch', id, app }, timeoutMs);
    if (!r.ok) return { error: failureText(r.text) };
    const existing = (r.value as { existing?: unknown } | null)?.existing;
    return typeof existing === 'string' && existing && existing !== id ? { existing } : null;
  };
}
