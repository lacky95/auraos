// A Terminal's session events through the shell (lib/terminalEvents.ts): the
// opaque relay stream, with fakes for the caller, the grants and the Terminal
// instance.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionEventsRoute } from '../src/lib/terminalEvents.ts';

const TX = { appId: 'com.example.watcher' };
const INST = 'com.aura.terminal-2';
const sse = (body: ReadableStream<Uint8Array> | string) =>
  new Response(body, { headers: { 'content-type': 'text/event-stream' } });
const req = (path: string, method = 'GET', signal?: AbortSignal) =>
  new Request(`http://shell.test${path}`, { method, ...(signal ? { signal } : {}) });
const status = async (r: Response) => `${r.status} ${r.status === 200 ? '' : (await r.json() as { error: string }).error}`.trim();

test('session events: the instance\'s own stream, for a verified caller naming an instance', async () => {
  const opened: string[] = [];
  const route = createSessionEventsRoute({
    caller: async (r) => (r.headers.get('x-bad') ? 'invalid' : TX),
    holdsListGrant: async () => true,
    open: async (id) => {
      opened.push(id);
      return id === INST ? sse('event: snapshot\ndata: {"events":[]}\n\n') : id === 'gone' ? null : Response.json({ error: 'x' }, { status: 500 });
    },
  });
  const ok = await route(req(`/api/terminal/sessions/events?instance=${INST}`));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'text/event-stream');
  assert.equal(await ok.text(), 'event: snapshot\ndata: {"events":[]}\n\n');
  assert.equal(await status(await route(req('/api/terminal/sessions/events'))), '400 instance required');
  assert.equal(await status(await route(req('/api/terminal/sessions/events?instance=gone'))), '404 instance-not-running');
  assert.equal(await status(await route(req('/api/terminal/sessions/events?instance=x'))), '500 x');
  const bad = new Request(`http://shell.test/api/terminal/sessions/events?instance=${INST}`, { headers: { 'x-bad': '1' } });
  assert.equal(await status(await route(bad)), '401 caller-invalid');
  assert.deepEqual(opened, [INST, 'gone', 'x']);
});

test('session events: a revoked grant ends the stream; a client that leaves ends the upstream', async () => {
  let held = true;
  let upstreamSignal: AbortSignal | null = null;
  const route = createSessionEventsRoute({
    caller: async () => TX,
    holdsListGrant: async () => held,
    recheckMs: 5,
    open: async (_id, signal) => {
      upstreamSignal = signal;
      // Open until aborted, as the Terminal's stream is.
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(': hello\n\n'));
          signal.addEventListener('abort', () => ctrl.error(new Error('aborted')));
        },
      });
      return sse(body);
    },
  });
  const res = await route(req(`/api/terminal/sessions/events?instance=${INST}`));
  const reader = res.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), ': hello\n\n');
  held = false;
  assert.equal((await reader.read()).done, true, 'the stream ends once the grant is gone, and is no error');
  assert.equal(upstreamSignal!.aborted, true);

  const client = new AbortController();
  held = true;
  await route(req(`/api/terminal/sessions/events?instance=${INST}`, 'GET', client.signal));
  client.abort();
  assert.equal(upstreamSignal!.aborted, true);
});
