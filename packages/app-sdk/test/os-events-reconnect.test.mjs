// `OsClient.subscribeOsEvents` in the browser: a dropped stream is left to the
// browser's own retry; only a hard close reopens it, with a growing backoff, so
// app frames don't redial a down shell once a second.
//
//   pnpm --filter @aura/app-sdk test
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { OsClient } from '../dist/OsClient.js';

let streams;
let timers;
let saved;
class FakeEventSource {
  constructor(url) { this.url = url; this.readyState = 0; this.closed = false; streams.push(this); }
  close() { this.closed = true; this.readyState = 2; }
}

beforeEach(() => {
  streams = [];
  timers = [];
  saved = { window: globalThis.window, location: globalThis.location, document: globalThis.document, EventSource: globalThis.EventSource, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  globalThis.window = globalThis;
  globalThis.location = { origin: 'http://desk.test', host: 'desk.test', hostname: 'desk.test', protocol: 'http:', search: '' };
  globalThis.EventSource = FakeEventSource;
  globalThis.setTimeout = (fn, ms) => { const t = { fn, ms, done: false }; timers.push(t); return t; };
  globalThis.clearTimeout = (t) => { if (t) t.done = true; };
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
});

const fire = () => { const t = timers.find((x) => !x.done); assert.ok(t, 'a reconnect is scheduled'); t.done = true; t.fn(); return t.ms; };

test('a transient error is the browser\'s retry; a hard close backs off 1 s, 2 s, 4 s and resets on open', () => {
  const got = [];
  const off = new OsClient().subscribeOsEvents(['app:*'], (ev) => got.push(ev.type));
  assert.equal(streams.length, 1);
  assert.match(streams[0].url, /\/api\/apps\/events\?topics=app%3A\*$/);

  streams[0].onmessage({ data: JSON.stringify({ type: 'app:stateChanged' }) });
  assert.deepEqual(got, ['app:stateChanged']);

  streams[0].readyState = 0; // CONNECTING: the browser retries by itself
  streams[0].onerror();
  assert.equal(streams[0].closed, false);
  assert.equal(timers.length, 0);

  const delays = [];
  for (let i = 0; i < 3; i++) {
    const es = streams[streams.length - 1];
    es.readyState = 2; // CLOSED
    es.onerror();
    delays.push(fire());
  }
  assert.deepEqual(delays, [1000, 2000, 4000]);
  assert.equal(streams.length, 4);

  streams[3].onopen();
  streams[3].readyState = 2;
  streams[3].onerror();
  assert.equal(fire(), 1000, 'an open stream resets the backoff');

  off();
  assert.equal(streams[4].closed, true);
  streams[4].onerror();
  assert.equal(timers.filter((t) => !t.done).length, 0, 'no reconnect after unsubscribe');
});
