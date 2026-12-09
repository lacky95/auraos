// D112 (P2): aurashelld acts for its caller, never as itself.
//
// Every request runs inside the SDK's relay context (src/mcp/serve.ts), so each
// onward OS call carries the shell's relay note of THAT request back to the shell,
// which judges it as the caller (the owner, or an app holding an interface.use
// grant). Pinned here, through the real HTTP route and the fetch hook:
//   - EVERY tool, with and without a browser, sends the inbound note on EVERY
//     onward call (the permanent guard against a code path that drops it);
//   - overlapping requests never see each other's note, and a request without a
//     note sends none (no stale note, no owner fallback in this service);
//   - cached answers (dedupe, concurrent sharing, the read-loop brake's repeated
//     headline) never cross callers;
//   - the stop challenge is bound to the caller and never issued to or answered by
//     a delegated caller; lock_screen off is refused for one;
//   - the manifest offers `shell` for delegation with stop_process never delegable.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.OS_API_BASE = 'http://os.test';
process.env.AURA_INSTANCE_TOKEN = 'tok-aurashelld';

const { setFetch } = await import('../src/shell-api.ts');
const { buildShellServer, TOOL_NAMES } = await import('../src/mcp/shell.ts');
const { createMcpRoute } = await import('../src/mcp/serve.ts');
const { _resetForTests: resetChallenges } = await import('../src/challenges.ts');
const { _resetForTests: resetDedupe, LOOP_LIMIT, callKey, recordRead, rememberAnswer, stopMessage } = await import('../src/dedupe.ts');
const { RELAY_CLAIM_HEADER } = await import('@aura/app-sdk/relay-claim');

const SELF = 'com.aura.aurashelld-1';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
/** A note of the shape the shell signs (the MAC is the shell's business; this service never verifies it). */
const note = (claim) => `agr1.${b64({ v: 1, i: SELF, m: 'POST', p: '/api/mcp/shell', iat: 1, exp: 2, ...claim })}.c2ln`;
const OWNER = note({ c: 'instance:com.aura.terminal-1', u: 'owner' });
const OWNER_DESKTOP = note({ c: 'user', u: 'owner' });
const delegated = (ci = 'io.x.consumer-1', op = 'tools/call') => note({
  c: `instance:${ci}`, u: 'owner',
  g: { p: 'interface.use:com.aura.aurashelld/shell', a: 'io.x.consumer', ci, ins: 'ins-c', pins: 'ins-p', op, n: `n-${ci}` },
});
const DELEGATED = delegated();
const OTHER_CONSUMER = delegated('io.x.consumer-2');

const SECRET = 'build-secret-session';
const NID = 'ntf_0mvjsabcd12345678';
const notif = () => ({
  id: NID, type: 'dialogue', title: 'Q', text: '', priority: 'medium', visibility: 'private', pinned: false, popup: false,
  state: 'active', senderKey: 'app:io.x.consumer', createdAt: 1, updatedAt: 1,
  sender: { kind: 'app', id: 'io.x.consumer', attribution: 'verified' },
});
const hasGrant = (relay) => {
  if (!relay) return false;
  try { return JSON.parse(Buffer.from(relay.split('.')[1], 'base64url').toString()).g !== undefined; } catch { return false; }
};
const apps = (relay) => [
  { manifest: { id: 'com.aura.terminal', name: 'Terminal' }, enabled: true,
    instances: [{ instanceId: 'com.aura.terminal-2', appId: 'com.aura.terminal', state: 'resumed', pid: 10, port: 4002 }],
    // The fake answers each caller differently (by the note it got), so a cache shared across callers would show.
    activities: [{ activityId: 'com.aura.terminal-2#a1', parentInstanceId: 'com.aura.terminal-2', appId: 'com.aura.terminal', path: '/',
      title: hasGrant(relay) ? 'protected window' : SECRET }] },
  { manifest: { id: 'io.x.notes', name: 'Notes' }, enabled: true, instances: [], activities: [] },
];
const workspaces = {
  workspaces: [{ id: 'ws-1', name: 'Main', layoutId: 'tiling', members: ['com.aura.terminal-2#a1'] }, { id: 'ws-2', name: 'Work', layoutId: 'stack', members: [] }],
  activeWorkspaceId: 'ws-1',
};
const viewportInfo = {
  active: { id: 'default', name: 'Default', zoomPercent: 100, shellZoomPercent: 100, appZoomPercent: 100,
    margins: { top: 0, right: 0, bottom: 0, left: 0 }, themeIdLight: 'mist', themeIdDark: 'cyan' },
  profiles: [{ id: 'default', name: 'Default' }, { id: 'p2', name: 'TV big' }],
};
const snapshot = (relay) => ({
  desktop: { activeWorkspaceId: 'ws-1', focusedViewId: null, maximizedViewId: null, maximizedFull: false, navMode: 'app',
    windows: [{ viewId: 'com.aura.terminal-2#a1', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-2', activityId: 'com.aura.terminal-2#a1',
      title: hasGrant(relay) ? 'protected window' : SECRET, name: null, sessionLabel: null, state: 'normal', isFocused: false, workspaceId: 'ws-1' }] },
  statusBar: { zoom: { percent: 100, shellPercent: 100, appPercent: 100, min: 50, max: 400, step: 10 }, fullscreen: false, layouts: [] },
  launcher: { open: false, query: '' }, processManager: { open: false, filters: { apps: true, services: true } }, lockScreen: { active: false },
});

/** Script the whole OS; every onward call is recorded with the headers it carried. */
function fakeOs({ browser = true, delayMs = 0 } = {}) {
  const calls = [];
  setFetch(async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    const relay = headers.get(RELAY_CLAIM_HEADER);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, path: url.pathname, relay, bearer: headers.get('authorization'), body });
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    const route = `${method} ${url.pathname}`;
    if (route === 'POST /api/os/ui/command') {
      if (!browser) return json({ error: 'no-ui', message: 'no shell UI is connected' }, 504);
      const a = body.action;
      const result = a === 'snapshot' ? snapshot(relay)
        : a === 'getViewportInfo' ? viewportInfo
        : a === 'setViewport' ? { from: { id: 'default', name: 'Default' }, to: viewportInfo.profiles[1] }
        : a === 'renameWindow' ? { name: body.params.name || null }
        : a === 'lockScreen' ? { locked: body.params.mode === 'on' }
        : a === 'fullscreen' ? { fullscreen: true }
        : a === 'setZoom' ? { percent: 110, from: 100 }
        : a === 'clock' ? { epochMs: 1_800_000_000_000, timeZone: 'UTC' }
        : {};
      return json({ ok: true, result });
    }
    if (route === 'GET /api/apps') return json(apps(relay));
    if (route === 'GET /api/kv/os/workspaces') return json({ value: workspaces });
    if (route === 'GET /api/kv/os/theme') return json({ value: { colorMode: 'dark' } });
    if (route.startsWith('GET /api/kv/os/')) return json({ value: null });
    if (route.startsWith('PUT /api/kv/os/')) return json({ ok: true });
    if (route === 'GET /api/os/layouts') return json([{ id: 'tiling', name: 'Tiling' }, { id: 'stack', name: 'Free Window' }]);
    if (route === 'GET /api/admin/apps/mru') return json({ mru: {} });
    if (route === 'POST /api/os/lock' || route === 'POST /api/os/unlock') return json({ ok: true });
    if (/^POST \/api\/apps\/[^/]+\/start$/.test(route)) return json({ instanceId: 'com.aura.terminal-3' });
    if (/^POST \/api\/instances\/[^/]+\/(stop|kill)$/.test(route)) return json({ ok: true });
    if (/^POST \/api\/activities\/[^/]+\/close$/.test(route)) return json({ ok: true });
    if (route === 'POST /api/notifications') return json({ notification: notif(), warnings: [] }, 201);
    if (route === `PATCH /api/notifications/${NID}`) return json({ notification: notif(), warnings: [] });
    if (route === `POST /api/notifications/${NID}/remove`) return json(notif());
    if (route === `GET /api/notifications/${NID}`) return json(notif());
    if (route === 'GET /api/notifications') return json({ items: [notif()] });
    return json({ error: `unscripted ${route}` }, 404);
  });
  return calls;
}

const route = createMcpRoute(buildShellServer, async () => ({ ok: true }));
let rpcId = 0;
/** One JSON-RPC call through the real route, as the shell relays it (with `relay` as its note, or none). */
async function rpc(relay, method, params) {
  const res = await route({ clientAddress: '172.20.0.2', request: new Request('http://svc/api/mcp/shell', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(relay ? { [RELAY_CLAIM_HEADER]: relay } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  }) });
  assert.equal(res.status, 200, `${method} answered`);
  return (await res.json()).result;
}
const callTool = (relay, name, args = {}) => rpc(relay, 'tools/call', { name, arguments: args });
const text = (r) => r.content.map((c) => c.text).join('\n');

/** Arguments that let every tool reach its onward calls. A new tool must be added here. */
const CASES = {
  create_notification: { title: 'hi' }, update_notification: { id: NID, title: 'hi again' }, remove_notification: { id: NID },
  list_notifications: {}, get_notification: { id: NID }, wait_for_answer: { id: NID, timeoutSeconds: 0 },
  get_shell_overview: {}, get_datetime: {}, list_apps: {}, start_app: { app: 'Notes' },
  list_workspaces: {}, switch_workspace: { workspace: 2 }, rename_workspace: { name: 'Renamed' }, new_workspace: { name: 'New' },
  list_layouts: {}, switch_layout: {}, zoom: { action: 'in' }, fullscreen: { mode: 'on' },
  get_viewport_info: {}, set_viewport: { viewport: 'TV big' }, set_light_mode: {}, set_dark_mode: {},
  lock_screen: { mode: 'on' }, open_launcher: {}, close_launcher: {}, search_launcher: { query: 'no' },
  open_process_manager: {}, close_process_manager: {}, list_processes: {}, stop_process: { process: 'Terminal' },
  list_activities: {}, focus_activity: { activity: 'Terminal' }, rename_activity: { activity: 'Terminal', name: 'x' },
  close_activity: { activity: 'Terminal' }, reload_activity: { activity: 'Terminal' },
};

beforeEach(() => { resetDedupe(); resetChallenges(); });

test('the case table covers every tool (a new tool must prove it echoes the note)', () => {
  assert.deepEqual(Object.keys(CASES).sort(), [...TOOL_NAMES].sort());
});

test('the manifest offers `shell` for delegation; stop_process is never delegable and names a real tool', () => {
  const manifest = JSON.parse(readFileSync(new URL('../app.manifest.json', import.meta.url), 'utf-8'));
  const shell = manifest.provides.find((p) => p.name === 'shell');
  assert.equal(shell.kind, 'http/mcp');
  assert.ok(shell.delegation, 'delegation declared');
  assert.deepEqual(shell.delegation.never, ['stop_process']);
  for (const t of shell.delegation.never) assert.ok(TOOL_NAMES.includes(t), `${t} is a tool`);
});

for (const browser of [true, false]) {
  for (const [who, relay] of [['the owner', OWNER], ['a delegated caller', DELEGATED]]) {
    test(`every tool (${browser ? 'with a browser' : 'without a browser: the fallbacks'}) as ${who}: every onward call carries the inbound note`, async () => {
      const calls = fakeOs({ browser });
      for (const name of TOOL_NAMES) {
        const before = calls.length;
        const r = await callTool(relay, name, CASES[name]);
        const mine = calls.slice(before);
        const refused = relay === DELEGATED && name === 'stop_process';
        if (refused) {
          assert.equal(r.isError, true, 'stop_process refused for a delegated caller');
          assert.deepEqual(mine, [], 'and nothing was called');
          continue;
        }
        assert.ok(mine.length > 0, `${name} made onward calls (${text(r).slice(0, 120)})`);
        for (const c of mine) {
          assert.equal(c.relay, relay, `${name}: ${c.method} ${c.path} carries the inbound note`);
          // Exactly one bearer: a second authorization header merges into `Bearer x, Bearer x`, which the shell can't read.
          assert.match(c.bearer ?? '', /^Bearer tok-aurashelld$/, `${name}: with this service's bearer, once`);
        }
      }
    });
  }
}

test('overlapping requests each carry their own note; a request without a note sends none', async () => {
  const calls = fakeOs({ delayMs: 20 });
  const owner = callTool(OWNER, 'list_apps');
  const deleg = callTool(DELEGATED, 'list_apps');
  const other = callTool(OTHER_CONSUMER, 'list_processes');
  await Promise.all([owner, deleg, other]);
  const notes = new Set(calls.map((c) => c.relay));
  assert.deepEqual([...notes].sort(), [OWNER, DELEGATED, OTHER_CONSUMER].sort(), 'each call carries one of the three notes, nothing mixed');
  const ownerCalls = calls.filter((c) => c.relay === OWNER).length;
  assert.ok(ownerCalls > 0);
  assert.equal(calls.filter((c) => c.relay === DELEGATED).length, ownerCalls, 'the delegated list_apps made its own calls (no shared execution)');

  const n = calls.length;
  await callTool(undefined, 'get_datetime');
  assert.ok(calls.length > n);
  assert.ok(calls.slice(n).every((c) => c.relay === null), 'no note in, no note out (never a stale one)');
});

// ── Cached responses (the owner requires these) ─────────────────────────────

test('cached: the owner\'s deduplicated answer never reaches a delegated caller, and vice versa', async () => {
  const calls = fakeOs();
  // The two that show window titles prove the content; every read proves its own execution.
  const TITLED = ['list_activities', 'get_shell_overview'];
  for (const tool of [...TITLED, 'list_apps', 'list_processes', 'list_workspaces', 'list_layouts', 'get_datetime', 'get_viewport_info', 'list_notifications']) {
    const secret = TITLED.includes(tool) ? new RegExp(SECRET) : /(?!)/;
    resetDedupe();
    const own = await callTool(OWNER, tool);
    if (TITLED.includes(tool)) assert.match(text(own), secret, `${tool}: the owner sees the window title`);
    const n = calls.length;
    const del = await callTool(DELEGATED, tool);
    assert.ok(calls.length > n, `${tool}: the delegated call ran itself`);
    assert.ok(calls.slice(n).every((c) => c.relay === DELEGATED));
    assert.doesNotMatch(text(del), secret, `${tool}: the owner's answer did not reach the delegated caller`);
    assert.doesNotMatch(text(del), /deduplicated/, `${tool}: not marked as a repeat`);
    assert.notEqual(del.structuredContent?.deduplicated, true);

    // The other way round: right after the consumer's redacted answer, the owner's is complete.
    resetDedupe();
    await callTool(DELEGATED, tool);
    const own2 = await callTool(OWNER, tool);
    if (TITLED.includes(tool)) assert.match(text(own2), secret, `${tool}: the consumer's redacted answer did not reach the owner`);
    assert.notEqual(own2.structuredContent?.deduplicated, true);
  }
});

test('cached: two consumers never share an answer; the same caller still gets its repeat deduplicated', async () => {
  const calls = fakeOs();
  await callTool(DELEGATED, 'list_apps');
  const n = calls.length;
  const other = await callTool(OTHER_CONSUMER, 'list_apps');
  assert.notEqual(other.structuredContent?.deduplicated, true, 'another consumer instance is another caller');
  assert.ok(calls.slice(n).every((c) => c.relay === OTHER_CONSUMER));
  const m = calls.length;
  const again = await callTool(DELEGATED, 'list_apps');
  assert.equal(again.structuredContent?.deduplicated, true, 'the same caller\'s repeat is absorbed, as before');
  assert.equal(calls.length, m, 'from its own cached answer, with no call');
  // Owner callers are told apart too: the Terminal agent and the desktop user.
  await callTool(OWNER, 'list_apps');
  const d = await callTool(OWNER_DESKTOP, 'list_apps');
  assert.notEqual(d.structuredContent?.deduplicated, true);
});

test('cached: concurrent identical calls are shared within one caller only', async () => {
  const calls = fakeOs({ delayMs: 30 });
  const [a, b, c] = await Promise.all([callTool(OWNER, 'list_activities'), callTool(DELEGATED, 'list_activities'), callTool(OWNER, 'list_activities')]);
  assert.match(text(a), new RegExp(SECRET));
  assert.doesNotMatch(text(b), new RegExp(SECRET), 'the in-flight owner execution was not shared with the delegated caller');
  assert.equal(c.structuredContent?.deduplicated, true, 'the owner\'s own concurrent repeat shares its execution');
  assert.ok(calls.some((x) => x.relay === DELEGATED && x.path === '/api/os/ui/command'));
});

test('cached: the read-loop brake counts per caller and never repeats another caller\'s answer', async () => {
  fakeOs();
  const tool = 'get_shell_overview';
  let last;
  for (let i = 0; i <= LOOP_LIMIT; i++) last = await callTool(OWNER, tool);
  assert.match(text(last), /Stop calling tools/, 'the owner is braked');
  const del = await callTool(DELEGATED, tool);
  assert.doesNotMatch(text(del), /Stop calling tools/, 'another caller\'s count is its own');
  assert.ok(del.structuredContent?.summary, 'it gets its own data');

  // The headline the brake repeats is kept per caller too.
  resetDedupe();
  for (let i = 0; i <= LOOP_LIMIT; i++) { recordRead('owner-key', tool); recordRead('consumer-key', tool); }
  rememberAnswer('owner-key', tool, 'owner headline: ' + SECRET);
  assert.match(stopMessage('owner-key', tool, 4, 30), new RegExp(SECRET));
  assert.doesNotMatch(stopMessage('consumer-key', tool, 4, 30), new RegExp(SECRET), 'never another caller\'s headline');
  assert.equal(callKey('a', 't', { x: 1 }) === callKey('b', 't', { x: 1 }), false, 'the dedupe key names the caller');
});

// ── The stop challenge ───────────────────────────────────────────────────────

test('stop challenge: a delegated caller can neither get a code nor answer the owner\'s', async () => {
  const calls = fakeOs();
  const first = await callTool(OWNER, 'stop_process', { process: 'Terminal' });
  const { challenge } = first.structuredContent;
  assert.match(challenge, /^[A-HJ-NP-Z2-9]{6}$/);

  const n = calls.length;
  const answer = await callTool(DELEGATED, 'stop_process', { process: 'Terminal', challenge });
  assert.equal(answer.isError, true, 'the owner\'s code is not answerable by a delegated caller');
  const ask = await callTool(DELEGATED, 'stop_process', { process: 'Terminal' });
  assert.equal(ask.isError, true);
  assert.equal(ask.structuredContent?.challenge, undefined, 'no code issued to it');
  assert.equal(calls.length, n, 'and nothing was called for it');

  // Another owner-level caller cannot answer it either (codes are bound to the caller who asked).
  const desk = await callTool(OWNER_DESKTOP, 'stop_process', { process: 'Terminal', challenge });
  assert.equal(desk.isError, true);
  // The owner's code still works: the refused attempts did not consume it.
  const done = await callTool(OWNER, 'stop_process', { process: 'Terminal', challenge });
  assert.ok(!done.isError, text(done));
  const stop = calls.find((c) => c.path === '/api/instances/com.aura.terminal-2/stop');
  assert.equal(stop.relay, OWNER, 'the stop went with the owner\'s note');
});

test('a note that cannot be read is treated as delegated (fail closed)', async () => {
  const calls = fakeOs();
  const junk = 'agr1.bm90LWpzb24.c2ln';   // well-formed, payload not JSON
  const r = await callTool(junk, 'stop_process', { process: 'Terminal' });
  assert.equal(r.isError, true);
  assert.deepEqual(calls, []);
});

test('lock_screen off is refused for a delegated caller, on still works; the owner can unlock', async () => {
  for (const browser of [true, false]) {
    const calls = fakeOs({ browser });
    const off = await callTool(DELEGATED, 'lock_screen', { mode: 'off' });
    assert.equal(off.isError, true);
    assert.deepEqual(calls, [], 'nothing sent: no lockScreen off, no /api/os/unlock');
    const on = await callTool(DELEGATED, 'lock_screen', { mode: 'on' });
    assert.ok(!on.isError, text(on));
    assert.ok(calls.every((c) => c.relay === DELEGATED));
    const ownerOff = await callTool(OWNER, 'lock_screen', { mode: 'off' });
    assert.ok(!ownerOff.isError, text(ownerOff));
    assert.ok(calls.some((c) => c.relay === OWNER && (c.path === '/api/os/unlock' || c.body?.params?.mode === 'off')));
  }
});

test('tools/list through the real route lists every tool (the kernel filters it for a delegated caller)', async () => {
  fakeOs();
  const r = await rpc(DELEGATED, 'tools/list', {});
  assert.deepEqual(r.tools.map((t) => t.name).sort(), [...TOOL_NAMES].sort());
});
