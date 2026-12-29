/**
 * An app's (or sidecar's) answer on its way through a shell route. The app can stop in the middle of it: a stopped Terminal
 * ends its event streams that way. An error in a route's body is not the client's to see: Astro's dev server shows it as an
 * error page over every open desktop (or over the next one to open). So the break ends here, and the client still learns it:
 *   - an event stream ends; its client connects again;
 *   - anything else is cut off (the connection is destroyed), so that half an answer never looks like a whole one.
 * Every other error stays an error.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

// One per process: the dev server loads this file twice (the server's own modules and the routes' module graph).
/** @type {AsyncLocalStorage<import('node:http').ServerResponse>} */
const answering = (globalThis[Symbol.for('aura.shell.answering')] ??= new AsyncLocalStorage());

/** Routes can cut off the answer they are giving: remembers the ServerResponse of each request of this server. */
export function attachResponseContext(httpServer) {
  httpServer.prependListener('request', (_req, res) => answering.enterWith(res));
}

/** The caller went away, or the app's end of the connection did. */
export function isExpectedAbort(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'AbortError') return true;
  if (err.code === 'UND_ERR_SOCKET' || err.code === 'UND_ERR_ABORTED') return true;
  if (typeof err.message === 'string' && /terminated|aborted|socket hang up/i.test(err.message)) return true;
  if (err.cause && (err.cause.code === 'UND_ERR_SOCKET' || err.cause.code === 'UND_ERR_ABORTED' || err.cause.name === 'AbortError')) return true;
  return false;
}

/**
 * @param {Response} upstream the app's answer, with a body
 * @param {() => void} [onEnd] once it ended, broke or the client left
 * @returns {ReadableStream<Uint8Array>}
 */
export function passBody(upstream, onEnd = () => {}) {
  const events = /^text\/event-stream\b/i.test(upstream.headers.get('content-type') ?? '');
  const res = answering.getStore();
  const reader = upstream.body.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) { onEnd(); controller.close(); return; }
        controller.enqueue(value);
      } catch (err) {
        onEnd();
        // Without a connection to cut off, the error is the only way to say that something is missing.
        if (!isExpectedAbort(err) || (!events && !res)) { controller.error(err); return; }
        if (!events) res.destroy();
        controller.close();
      }
    },
    cancel(reason) { onEnd(); reader.cancel(reason).catch(() => { /* ignore */ }); },
  });
}
