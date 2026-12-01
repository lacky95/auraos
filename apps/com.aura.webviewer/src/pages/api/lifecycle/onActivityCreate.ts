import { createActivityCreateHandler } from '@aura/app-sdk';
import { pathFromAddress } from '../../../lib/content-types.ts';

/**
 * Called by the OS when a new activity for this app is opened.
 *
 * When the OS dispatches a VIEW intent (e.g. from a host-intercepted popup),
 * or the MCP opens a window (lib/os-windows.ts), `data.url` carries the
 * destination: a web address or a cached file (`file:///…`). We forward it
 * through the activity's `path` as a `?url=` query param so the SSR page
 * (`index.astro`) can seed the engine at the right address from the first
 * paint. `data.title` names the window.
 *
 * No `data.url` → a regular launch: the empty start view.
 */
export const POST = createActivityCreateHandler(({ activityId, data }) => {
  const shortId = activityId.split('#').pop() ?? '';
  const url = typeof data?.['url'] === 'string' ? data['url'] : null;
  const title = typeof data?.['title'] === 'string' && data['title'].trim() ? data['title'].trim().slice(0, 120) : null;
  if (url && (/^https?:\/\//i.test(url) || pathFromAddress(url))) {
    return {
      path:  `/?url=${encodeURIComponent(url)}`,
      title: title ?? titleForUrl(url, shortId),
    };
  }
  return { path: '/', title: title ?? `Webviewer ${shortId}` };
});

function titleForUrl(url: string, fallback: string): string {
  const file = pathFromAddress(url);
  if (file) return file.split('/').pop() || file;
  try {
    const host = new URL(url).host;
    return host || `Webviewer ${fallback}`;
  } catch {
    return `Webviewer ${fallback}`;
  }
}
