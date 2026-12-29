// An app that stops in the middle of an answer (a stopped Terminal ends its event streams so): the break never leaves a
// route as an error, which Astro's dev server would show over every open desktop, and the client still learns of it.
// Real sockets, and Astro's own two writers: the dev server's and the built server's.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeResponse } from 'astro/app/node';
import { attachResponseContext, passBody } from '../server/upstream-body.mjs';
import { createSessionEventsRoute } from '../src/lib/terminalEvents.ts';
import { ALL as proxyRoute } from '../src/pages/api/proxy/[id]/[...path].ts';
import { ALL as dataRoute } from '../src/pages/api/data/[authority]/[...path].ts';
import { setAccessPolicy } from './helpers/accessPolicy.ts';

setAccessPolicy('report'); // the bodies, not who may ask (access-enforce.test.ts)
const devWriter = join(dirname(fileURLToPath(import.meta.resolve('astro/package.json'))), 'dist/vite-plugin-astro-server/response.js');
const { writeSSRResult } = await import(pathToFileURL(devWriter).href) as { writeSSRResult(q: Request, r: Response, res: http.ServerResponse): Promise<void> };

const listen = (s: http.Server) => new Promise<number>((r) => { s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)); });
/** The app: `/events` and `/file` break after a first part, `/whole` does not, `/long` stays open. */
let longClosed = 0;
const app = http.createServer((req, res) => {
  const path = (req.url ?? '').split('?')[0]!;
  const events = /events|long/.test(path);
  res.writeHead(200, { 'content-type': events ? 'text/event-stream; charset=utf-8' : 'application/octet-stream' });
  res.write(events ? 'event: snapshot\ndata: {}\n\n' : 'first part;');
  if (path.endsWith('/long')) { res.on('close', () => { longClosed++; }); return; }
  if (path.endsWith('/whole')) { res.end('last part'); return; }
  setTimeout(() => req.socket.destroy(), 20);
});
const appPort = await listen(app);
const base = `http://127.0.0.1:${appPort}`;

const g = globalThis as Record<string, unknown>;
const instance = { appId: 'io.acme.notes', instanceId: 'io.acme.notes', state: 'resumed', port: appPort };
g['__aura_app_manager__'] = {
  getInstance: (id: string) => (id === instance.instanceId ? instance : undefined), getInstancesByApp: () => [instance],
  getManifest: (id: string) => ({ id, componentType: 'activity', provides: [] }), getUpstreamUrl: () => ({ host: '127.0.0.1', port: appPort }),
  providers: { resolveProvider: () => ({ instance }) },
};

const events = createSessionEventsRoute({ caller: async () => null, holdsListGrant: async () => true, open: (_id, signal) => fetch(`${base}/events`, { signal }) });
const route = (request: Request): Promise<Response> => {
  const { pathname } = new URL(request.url); const [, , kind, id, ...rest] = pathname.split('/');
  if (kind === 'proxy') return Promise.resolve(proxyRoute({ params: { id, path: rest.join('/') }, request, locals: {} } as never));
  if (kind === 'data') return Promise.resolve(dataRoute({ params: { authority: id, path: rest.join('/') }, request, locals: {} } as never));
  return events(request);
};
/** What left a route as an error: the dev server's overlay, or the built server's log. */
const errors: unknown[] = [];
function front(dev: boolean): http.Server {
  const s = http.createServer(async (req, res) => {
    const gone = new AbortController(); res.on('close', () => gone.abort());
    const request = new Request(`http://${req.headers.host}${req.url}`, { signal: gone.signal });
    try {
      const response = await route(request);
      if (dev) { await writeSSRResult(request, response, res); return; }
      // The built server's writer handles a body's error itself (it writes a text and cuts off): look at it on the way.
      const reader = response.body!.getReader();
      const body = new ReadableStream({
        async pull(c) {
          const r = await reader.read().catch((err) => { errors.push(err); c.error(err); return null; });
          if (r && !request.signal.aborted) { if (r.done) c.close(); else c.enqueue(r.value); }
        },
        cancel: (why) => reader.cancel(why),
      });
      await writeResponse(new Response(body, response), res);
    } catch (err) { errors.push(err); res.end('OVERLAY'); }
  });
  s.on('clientError', (err) => { errors.push(err); });
  attachResponseContext(s);
  return s;
}
const fronts = { dev: front(true), built: front(false) };
const ports = { dev: await listen(fronts.dev), built: await listen(fronts.built) };
after(() => { for (const s of [app, fronts.dev, fronts.built]) { s.closeAllConnections(); s.close(); } });

/** What a client sees: the text, and whether it was a whole answer. */
async function seen(url: string): Promise<{ text: string; whole: boolean }> {
  const res = await fetch(url); let text = ''; const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  try { for (;;) { const { done, value } = await reader.read(); if (done) return { text, whole: true }; text += value; } } catch { return { text, whole: false }; }
}

for (const mode of ['dev', 'built'] as const) {
  const at = (path: string) => `http://127.0.0.1:${ports[mode]}${path}`;
  test(`${mode}: an event stream whose app stops ends, and is no error of the shell`, async () => {
    for (const path of ['/api/terminal/sessions/events?instance=com.aura.terminal-2', '/api/proxy/io.acme.notes/events', '/api/data/io.acme.notes/events']) {
      errors.length = 0;
      assert.deepEqual(await seen(at(path)), { text: 'event: snapshot\ndata: {}\n\n', whole: true }, path);
      assert.deepEqual(errors, [], path);
    }
  });
  test(`${mode}: another answer that breaks reaches the client as broken, never as whole; a whole one stays whole`, async () => {
    for (const kind of ['proxy', 'data']) {
      errors.length = 0;
      assert.deepEqual(await seen(at(`/api/${kind}/io.acme.notes/file`)), { text: 'first part;', whole: false }, kind);
      assert.deepEqual(await seen(at(`/api/${kind}/io.acme.notes/whole`)), { text: 'first part;last part', whole: true }, kind);
      assert.deepEqual(errors, [], kind);
    }
  });
  test(`${mode}: a client that leaves ends the app's stream, without an error`, async () => {
    errors.length = 0; longClosed = 0; const c = new AbortController();
    const res = await fetch(at('/api/proxy/io.acme.notes/long'), { signal: c.signal }); await res.body!.getReader().read(); c.abort();
    for (let i = 0; i < 100 && !longClosed; i++) await new Promise((r) => { setTimeout(r, 10); });
    assert.equal(longClosed, 1); assert.deepEqual(errors, []);
  });
}

test('without a connection to cut off a broken answer stays an error, and so does any error that is no break', async () => {
  await assert.rejects(new Response(passBody(await fetch(`${base}/file`))).text());
  const bad = (type: string) => new Response(new ReadableStream({ pull(c) { c.error(new Error('a real error')); } }), { headers: { 'content-type': type } });
  for (const type of ['text/event-stream', 'text/plain']) await assert.rejects(new Response(passBody(bad(type))).text(), /a real error/);
});
