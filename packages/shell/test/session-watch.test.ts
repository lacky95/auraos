// lib/sessionWatch: a desktop page whose sign-in is gone (expired, revoked, a
// kernel restart without it) goes to /login instead of showing a desktop whose
// every call answers 401. A 401 or an event-stream problem is only a
// suspicion; the probe (/api/auth/session) decides, one at a time, throttled.
//
//   cd packages/shell && npx tsx --test test/session-watch.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionWatch, installSessionWatch, loginPathFor, sessionStateOf, suggestsLostSession, SESSION_PROBE_PATH,
  type SessionWatchHost,
} from '../src/lib/sessionWatch.ts';

const O = 'http://aura.test';
const tick = () => new Promise((r) => setTimeout(r, 0));

test('only a 401 on the page\'s own /api calls (not sign-in routes) is a signal', () => {
  assert.equal(suggestsLostSession('/api/apps', 401, O), true);
  assert.equal(suggestsLostSession(`${O}/api/apps/x/start`, 401, O), true);
  assert.equal(suggestsLostSession('/api/apps', 403, O), false);
  assert.equal(suggestsLostSession('/api/auth/password', 401, O), false);
  assert.equal(suggestsLostSession(SESSION_PROBE_PATH, 401, O), false);
  assert.equal(suggestsLostSession('http://other.test/api/apps', 401, O), false);
  assert.equal(suggestsLostSession('/login', 401, O), false);
});

test('the probe decides: 401 or authenticated:false is signed out, everything else not', () => {
  assert.equal(sessionStateOf(401, null), 'signed-out');
  assert.equal(sessionStateOf(200, { authenticated: false }), 'signed-out');
  assert.equal(sessionStateOf(200, { authenticated: true, expiresAt: 1 }), 'signed-in');
  assert.equal(sessionStateOf(503, null), 'unknown');
  assert.equal(sessionStateOf(502, null), 'unknown');
  assert.equal(sessionStateOf(200, null), 'unknown');
});

test('the way back: the page with its query and fragment, the bare desktop without next', () => {
  assert.equal(loginPathFor({ pathname: '/', search: '', hash: '' }), '/login');
  assert.equal(loginPathFor({ pathname: '/', search: '', hash: '#ws=2' }), `/login?next=${encodeURIComponent('/#ws=2')}`);
  assert.equal(loginPathFor({ pathname: '/launcher', search: '?q=1', hash: '' }), `/login?next=${encodeURIComponent('/launcher?q=1')}`);
});

test('one probe at a time, throttled; leaves once', async () => {
  let t = 0; let probes = 0; let leaves = 0;
  let answer: 'signed-in' | 'signed-out' | 'unknown' = 'signed-in';
  const w = createSessionWatch({ probe: async () => { probes++; return answer; }, leave: () => { leaves++; }, now: () => t, quietMs: 1000 });
  const a = w.suspect(); const b = w.suspect();
  assert.equal(await a, 'signed-in'); assert.equal(await b, 'signed-in');
  assert.equal(probes, 1);
  assert.equal(await w.suspect(), 'unknown', 'within the quiet time: skipped');
  assert.equal(probes, 1);
  t = 2000; answer = 'unknown';
  await w.suspect(); assert.equal(leaves, 0, 'an unreachable server is no sign-out');
  t = 4000; answer = 'signed-out';
  assert.equal(await w.suspect(), 'signed-out'); assert.equal(leaves, 1);
  t = 9000; await w.suspect(); assert.equal(leaves, 1); assert.equal(probes, 3);
});

test('a failing probe is unknown, not a sign-out', async () => {
  let leaves = 0;
  const w = createSessionWatch({ probe: async () => { throw new Error('offline'); }, leave: () => { leaves++; } });
  assert.equal(await w.suspect(), 'unknown');
  assert.equal(leaves, 0);
});

function fakeHost(session: () => Response, api: (url: string) => Response = () => new Response('{}', { status: 401 })) {
  const replaced: string[] = []; const calls: string[] = [];
  const listeners: Array<() => void> = [];
  const host: SessionWatchHost = {
    fetch: (async (input: RequestInfo | URL) => {
      const url = String(input); calls.push(url);
      return url === SESSION_PROBE_PATH ? session() : api(url);
    }) as typeof fetch,
    location: { origin: O, pathname: '/', search: '', hash: '#ws=1', replace: (u) => { replaced.push(u); } },
    document: { visibilityState: 'visible', addEventListener: (_t, fn) => { listeners.push(fn); } },
  };
  return { host, replaced, calls, listeners };
}

test('installed: a 401 on an API call with the session gone goes to the sign-in, keeping the page', async () => {
  const f = fakeHost(() => new Response(JSON.stringify({ error: 'unauthenticated' }), { status: 401 }));
  installSessionWatch(f.host);
  const res = await f.host.fetch('/api/apps/com.example/start', { method: 'POST' });
  assert.equal(res.status, 401, 'the caller still gets its answer');
  await tick(); await tick();
  assert.deepEqual(f.calls, ['/api/apps/com.example/start', SESSION_PROBE_PATH]);
  assert.deepEqual(f.replaced, [`/login?next=${encodeURIComponent('/#ws=1')}`]);
});

test('installed: a 401 that is about something else keeps the desktop', async () => {
  const f = fakeHost(() => new Response(JSON.stringify({ authenticated: true, expiresAt: 1 }), { status: 200 }));
  installSessionWatch(f.host);
  await f.host.fetch('/api/terminal/x/input');
  await tick(); await tick();
  assert.equal(f.calls.filter((c) => c === SESSION_PROBE_PATH).length, 1);
  assert.deepEqual(f.replaced, []);
});

test('installed: 2xx answers send no probe', async () => {
  const f = fakeHost(() => new Response('', { status: 401 }), () => new Response('{}', { status: 200 }));
  installSessionWatch(f.host);
  await f.host.fetch('/api/apps');
  await tick();
  assert.deepEqual(f.calls, ['/api/apps']);
});

test('installed: the event stream\'s trouble, a reconnect and a visible page are signals', async () => {
  for (const kind of ['trouble', 'reconnect', 'visible'] as const) {
    const f = fakeHost(() => new Response('', { status: 401 }));
    const hooks: Record<string, () => void> = {};
    installSessionWatch(f.host, {
      onTrouble: (fn) => { hooks.trouble = fn; return () => {}; },
      onReconnect: (fn) => { hooks.reconnect = fn; return () => {}; },
    });
    if (kind === 'visible') f.listeners[0]!(); else hooks[kind]!();
    await tick(); await tick();
    assert.equal(f.replaced.length, 1, kind);
  }
});
