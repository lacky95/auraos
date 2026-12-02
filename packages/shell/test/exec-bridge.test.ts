// Phase 5 stream X: the exec bridge's WebSocket (server/exec-bridge.mjs) on a
// real HTTP server, with the decision, the core bridge and the audit faked:
// refused callers get no session, the owner gets a TTY round trip with
// resize, signal, EOF and the exit code, the instance itself gets its own,
// its sidecars' tokens and sidecar targets are the owner's only, a member's
// own login reaches the kernel (D82), and the session caller handed to core
// is the verified principal's (J: the home mode and identity are core's).
// The real decision is in access-enforce.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseSessionOpen, sessionCallerOf } from '@aura/core';
import { attachExecBridge, EXEC_SUBPROTOCOL } from '../server/exec-bridge.mjs';
import { execCaller } from '../src/lib/instanceAuth.ts';
import { getAccessPolicy, setAccessPolicy } from './helpers/accessPolicy.ts';

type Principal = Record<string, unknown> & { kind: string };
const BINDING = { runtime: 'container', config: 'c', sessionId: 's-1' };
const GRANT = 'g'.repeat(32);
const owner: Principal = { kind: 'user', userId: 'u1', role: 'owner', sessionId: 's1', verification: 'verified' };
const self: Principal = { kind: 'instance', appId: 'com.acme.notes', instanceId: 'com.acme.notes-1', userId: 'u1', verification: 'verified' };

interface Rig {
  url: string;
  audits: Array<{ action: string; detail: Record<string, unknown>; outcome?: string }>;
  opened: Array<{ instanceId: string; req: Record<string, unknown>; caller: Record<string, unknown> }>;
  session: { inputs: string[]; resizes: number[][]; signals: string[]; eof: boolean; closed: boolean };
}

async function rig(t: { after(fn: () => void): void }, who: { principal: Principal; reason: string | null; stillOpen?: boolean }, extra: Record<string, unknown> = {}): Promise<Rig> {
  const audits: Rig['audits'] = [];
  const opened: Rig['opened'] = [];
  const session = { inputs: [] as string[], resizes: [] as number[][], signals: [] as string[], eof: false, closed: false };
  const server = http.createServer((_req, res) => { res.statusCode = 404; res.end(); });
  attachExecBridge(server, {
    decide: async (o: { instanceId?: string }) => (o.instanceId === 'master' ? { outcome: 'deny', reason: 'unknown-instance' } : who.reason && o.instanceId !== 'no-such-1'
      ? { outcome: 'allow', reason: who.reason } : { outcome: 'deny', reason: 'wrong-principal' }),
    appOf: async (id: string) => (id === 'no-such-1' ? null : 'com.acme.notes'),
    parseOpen: async (frame: unknown) => parseSessionOpen(frame),
    callerOf: async (p: Parameters<typeof sessionCallerOf>[0], level: 'owner' | 'member' | 'self') => sessionCallerOf(p, level, 'default'),
    // D116 §3: the grant's binding for exactly this user, target and HOME, else null.
    consumeRoot: async (grant: string, userId: string, target: string, home: string) => (grant === GRANT && userId === 'u1'
      && ((target === 'com.acme.notes-1' && home === 'master') || (target === 'master' && home === 'root')) ? { ...BINDING, target, home } : null),
    bridge: async () => ({
      openSession: async (instanceId: string, req: Record<string, unknown>, onOutput: (ch: number, d: Buffer) => void, caller: Record<string, unknown>) => {
        // Core's rule (ExecBridge.sessionSpec): no human user, the app identity only.
        if (!caller['user'] && req['home'] !== undefined && req['home'] !== 'app') throw Object.assign(new Error('a session without a human user runs as the app only'), { code: 'forbidden' });
        opened.push({ instanceId, req, caller });
        let exit!: (code: number | null) => void;
        const exited = new Promise<number | null>((r) => { exit = r; });
        onOutput(1, Buffer.from('ready\n'));
        if (!req['tty']) onOutput(2, Buffer.from('err\n'));
        return {
          input: (d: Buffer) => { session.inputs.push(d.toString()); onOutput(1, d); if (d.toString().includes('exit')) exit(7); },
          endInput: () => { session.eof = true; exit(0); },
          resize: (c: number, r: number) => { session.resizes.push([c, r]); },
          // HUP stands for the kernel letting this client go (a takeover, S2): the stream ends with no code.
          signal: (s: string) => { session.signals.push(s); if (s === 'HUP') exit(null); return true; },
          close: () => { session.closed = true; exit(null); },
          exited,
          // D116 WP-S: a detachable session (core ExecBridge) names its id; a reattach says what was kept.
          ...(req['detach'] || req['kind'] === 'attach' ? { sessionId: req['session'] ?? 'sid-1', detachable: true } : {}),
          ...(req['kind'] === 'attach' ? { attached: { buffered: 12, dropped: 3 } } : {}),
        };
      },
    }) as never,
    audit: async (_p: unknown, action: string, _t: unknown, detail: Record<string, unknown>, outcome?: string) => { audits.push({ action, detail, ...(outcome ? { outcome } : {}) }); },
    report: () => {},
    follow: () => () => {},
    sessionOpen: async () => !!who.stillOpen,
    ...extra,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as AddressInfo;
  // requestIdentity runs the real resolver, which isn't loaded in a test: hand it the verdict.
  const g = globalThis as unknown as Record<symbol, unknown>;
  const BRIDGE = Symbol.for('aura.access');
  const prev = g[BRIDGE];
  g[BRIDGE] = { identify: async () => ({ principal: who.principal, via: 'login-session' }) };
  const prevMode = getAccessPolicy();
  setAccessPolicy('report');
  t.after(() => {
    if (prev === undefined) delete g[BRIDGE]; else g[BRIDGE] = prev;
    setAccessPolicy(prevMode);
  });
  return { url: `ws://127.0.0.1:${port}`, audits, opened, session };
}

/** Open a session; resolve with what came back once the socket closed. */
function connect(url: string, path: string, frames: Array<string | Uint8Array>, opts: { protocol?: string | null; then?: Array<string | Uint8Array> } = {}) {
  return new Promise<{ status: 'closed' | 'refused'; out: string; err: string; control: Array<Record<string, unknown>> }>((resolve) => {
    const ws = new WebSocket(`${url}${path}`, opts.protocol === null ? [] : [opts.protocol ?? EXEC_SUBPROTOCOL]);
    ws.binaryType = 'arraybuffer';
    let out = '';
    let err = '';
    const control: Array<Record<string, unknown>> = [];
    let opened = false;
    ws.onopen = () => {
      opened = true;
      for (const f of frames) ws.send(f);
    };
    let sentThen = false;
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') { control.push(JSON.parse(ev.data)); return; }
      const b = Buffer.from(ev.data as ArrayBuffer);
      if (b[0] === 1) out += b.subarray(1).toString(); else err += b.subarray(1).toString();
      if (!sentThen && opts.then) { sentThen = true; for (const f of opts.then) ws.send(f); }
    };
    // A refused handshake fires `error` without a `close` (Node's WebSocket).
    const done = () => resolve({ status: opened ? 'closed' : 'refused', out, err, control });
    ws.onclose = done;
    ws.onerror = done;
  });
}

const open = (extra: Record<string, unknown> = {}) => JSON.stringify({ op: 'open', kind: 'jump', tty: true, cols: 100, rows: 30, env: { TERM: 'xterm-256color' }, ...extra });
const stdin = (s: string) => Buffer.concat([Buffer.from([0]), Buffer.from(s)]);

test('refused: anonymous, another app, an unknown instance, no subprotocol; nothing opens', async (t) => {
  const anon = await rig(t, { principal: { kind: 'anonymous' }, reason: null });
  assert.equal((await connect(anon.url, '/api/instances/com.acme.notes-1/session', [open()])).status, 'refused');
  const other = await rig(t, { principal: { kind: 'instance', appId: 'com.other.app', instanceId: 'com.other.app-1', verification: 'verified' }, reason: null });
  assert.equal((await connect(other.url, '/api/instances/com.acme.notes-1/session', [open()])).status, 'refused');
  const own = await rig(t, { principal: owner, reason: 'owner' });
  assert.equal((await connect(own.url, '/api/instances/no-such-1/session', [open()])).status, 'refused');
  assert.equal((await connect(own.url, '/api/instances/com.acme.notes-1/session', [open()], { protocol: null })).status, 'refused');
  assert.equal((await connect(own.url, '/api/instances/%E0%A4%A/session', [open()])).status, 'refused');
  for (const r of [anon, other, own]) assert.equal(r.opened.length, 0);
});

test('a sidecar token of the instance is not the instance itself', async (t) => {
  const r = await rig(t, { principal: { ...self, sidecar: 'db' }, reason: 'own-instance' });
  assert.equal((await connect(r.url, '/api/instances/com.acme.notes-1/session', [open()])).status, 'refused');
  assert.equal(r.opened.length, 0);
});

test('owner: TTY round trip, resize, signal, exit code; audited with duration', async (t) => {
  const r = await rig(t, { principal: owner, reason: 'owner' });
  const res = await connect(r.url, '/api/instances/com.acme.notes-1/session', [open()], {
    then: [JSON.stringify({ op: 'resize', cols: 120, rows: 40 }), JSON.stringify({ op: 'signal', sig: 'INT' }), stdin('ls\r'), stdin('exit\r')],
  });
  assert.equal(res.status, 'closed');
  assert.equal(r.opened[0]!.instanceId, 'com.acme.notes-1');
  assert.equal(r.opened[0]!.req['tty'], true);
  assert.match(res.out, /^ready\nls\rexit\r$/);
  assert.deepEqual(res.control, [{ op: 'opened' }, { op: 'exit', code: 7 }]);
  assert.deepEqual(r.session.resizes, [[120, 40]]);
  assert.deepEqual(r.session.signals, ['INT']);
  assert.deepEqual(r.audits.map((a) => a.action), ['session.opened', 'session.closed']);
  assert.equal(r.audits[1]!.detail['exitCode'], 7);
  assert.equal(typeof r.audits[1]!.detail['durationMs'], 'number');
  assert.equal(r.audits[1]!.detail['mode'], 'jump');
  assert.equal(r.audits[0]!.detail['home'], 'private', 'a user\'s default home');
  assert.equal(r.audits[0]!.detail['identity'], 'user', 'the default keeps the user\'s identity (D67)');
  assert.equal(r.audits[0]!.detail['appCredentials'], undefined, 'an ordinary jump never acquires the app\'s credentials (R-A)');
  assert.deepEqual(r.opened[0]!.caller, { user: { userId: 'u1', role: 'owner' } });
});

test('a member\'s own login reaches the kernel as a member (its app.jump is core\'s check); never a sidecar', async (t) => {
  const bob: Principal = { kind: 'user', userId: 'bob', role: 'member', sessionId: 's2', verification: 'verified' };
  const r = await rig(t, { principal: bob, reason: null });
  const res = await connect(r.url, '/api/instances/com.acme.notes-1/session', [open({ kind: 'exec', argv: ['id'], tty: false, home: 'ephemeral' })], { then: [JSON.stringify({ op: 'eof' })] });
  assert.equal(res.status, 'closed');
  assert.deepEqual(r.opened[0]!.caller, { user: { userId: 'bob', role: 'member' } });
  assert.equal(r.audits[0]!.detail['home'], 'ephemeral');
  const sc = await connect(r.url, '/api/instances/com.acme.notes-1/session', [open({ sidecar: 'db' })]);
  assert.equal(sc.control[0]!['code'], 'forbidden');
});

test('5-main (J + T + I.2): a member\'s own Terminal reaches the kernel as that member; another app\'s instance does not', async (t) => {
  const bobTerm: Principal = { kind: 'instance', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-2', userId: 'bob', verification: 'verified' };
  const r = await rig(t, { principal: bobTerm, reason: null });
  const res = await connect(r.url, '/api/instances/com.acme.notes-1/session', [open({ kind: 'exec', argv: ['id'], tty: false })], { then: [JSON.stringify({ op: 'eof' })] });
  assert.equal(res.status, 'closed');
  assert.deepEqual(r.opened[0]!.caller, { user: { userId: 'bob', role: 'member' } });
  const other = await rig(t, { principal: { ...bobTerm, appId: 'io.acme.other', instanceId: 'io.acme.other-1' }, reason: null });
  assert.equal((await connect(other.url, '/api/instances/com.acme.notes-1/session', [open()])).status, 'refused');
  const sidecar = await rig(t, { principal: { ...bobTerm, sidecar: 'db' }, reason: null });
  assert.equal((await connect(sidecar.url, '/api/instances/com.acme.notes-1/session', [open()])).status, 'refused');
});

test('owner decision (5-main): the POST exec/logs routes stay owner or self; a member, its Terminal or another user\'s Terminal are refused', () => {
  const mgr = {
    isTrustedSystemCopy: (id: string) => id === 'com.aura.terminal',
    getInstance: (id: string) => ({ 'com.aura.terminal-1': { instanceId: id, appId: 'com.aura.terminal', owner: 'default' },
      'com.aura.terminal-2': { instanceId: id, appId: 'com.aura.terminal', owner: 'bob' } } as Record<string, unknown>)[id],
  };
  const locals = (principal: Principal, via = 'instance-token') => ({ access: { principal, via } }) as unknown as App.Locals;
  const status = (l: App.Locals) => { const c = execCaller(l, 'com.acme.notes-1', mgr as never); return c instanceof Response ? c.status : c.level; };
  const bob: Principal = { kind: 'user', userId: 'bob', role: 'member', sessionId: 's2', verification: 'verified' };
  const bobTerm: Principal = { kind: 'instance', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-2', userId: 'bob', verification: 'verified' };
  assert.equal(status(locals(bob, 'login-session')), 403);
  assert.equal(status(locals(bobTerm)), 403, 'a member\'s Terminal is no owner agent');
  assert.equal(status(locals({ ...bobTerm, userId: 'default' })), 403, 'nor by claiming the owner in its token (the instance is bob\'s)');
});

test('the instance itself: non-TTY exec keeps stderr apart and ends on EOF', async (t) => {
  const r = await rig(t, { principal: self, reason: 'own-instance' });
  const res = await connect(r.url, '/api/instances/com.acme.notes-1/session', [open({ kind: 'exec', argv: ['cat'], tty: false })], {
    then: [stdin('abc'), JSON.stringify({ op: 'eof' })],
  });
  assert.equal(res.out, 'ready\nabc');
  assert.equal(res.err, 'err\n');
  assert.deepEqual(res.control, [{ op: 'opened' }, { op: 'exit', code: 0 }]);
  assert.equal(r.session.eof, true);
  assert.deepEqual(r.opened[0]!.caller, {}, 'the instance itself is no human user');
  assert.equal(r.audits[0]!.detail['home'], 'app');
});

test('a sidecar session is the owner\'s only; the instance gets no Private Home; a bad open frame is refused', async (t) => {
  const r = await rig(t, { principal: self, reason: 'own-instance' });
  const sc = await connect(r.url, '/api/instances/com.acme.notes-1/session', [open({ sidecar: 'db' })]);
  assert.equal(sc.control[0]!['code'], 'forbidden');
  const home = await connect(r.url, '/api/instances/com.acme.notes-1/session', [open({ home: 'private' })]);
  assert.equal(home.control[0]!['code'], 'forbidden');
  const bad = await connect(r.url, '/api/instances/com.acme.notes-1/session', [open({ home: 'shared' })]);
  assert.equal(bad.control[0]!['code'], 'bad-request');
  const junk = await connect(r.url, '/api/instances/com.acme.notes-1/session', ['not json']);
  assert.equal(junk.control[0]!['code'], 'bad-request');
  const binary = await connect(r.url, '/api/instances/com.acme.notes-1/session', [stdin('x')]);
  assert.equal(binary.control[0]!['code'], 'bad-request');
  assert.equal(r.opened.length, 0);
  const own = await rig(t, { principal: owner, reason: 'owner' });
  await connect(own.url, '/api/instances/com.acme.notes-1/session', [open({ sidecar: 'db', kind: 'exec', argv: ['psql'], tty: false })], { then: [JSON.stringify({ op: 'eof' })] });
  assert.equal(own.opened[0]!.req['sidecar'], 'db');
});

test('a root tab needs a valid grant at the owner level; audited root.ended (J.6)', async (t) => {
  const r = await rig(t, { principal: owner, reason: 'owner' });
  const bad = await connect(r.url, '/api/instances/com.acme.notes-1/session', [open({ root: 'x'.repeat(32) })]);
  assert.equal(bad.control[0]!['code'], 'forbidden');
  const res = await connect(r.url, '/api/instances/com.acme.notes-1/session', [open({ root: GRANT })], { then: [stdin('exit\r')] });
  assert.equal(res.status, 'closed');
  assert.deepEqual(r.opened[0]!.caller, { user: { userId: 'u1', role: 'owner' }, root: { ...BINDING, target: 'com.acme.notes-1', home: 'master' } });
  assert.ok(r.audits.some((a) => a.action === 'root.ended'));
  const selfRig = await rig(t, { principal: self, reason: 'own-instance' });
  const notOwner = await connect(selfRig.url, '/api/instances/com.acme.notes-1/session', [open({ root: GRANT })]);
  assert.equal(notOwner.control[0]!['code'], 'forbidden', 'the instance itself never gets root');
  assert.equal(selfRig.opened.length, 0);
});

test('D116 §2.2/§3: the master target is the owner\'s only; a root jump\'s grant is consumed for its target and HOME', async (t) => {
  const r = await rig(t, { principal: owner, reason: 'owner' });
  const res = await connect(r.url, '/api/instances/master/session', [open({ root: GRANT, home: 'root' })], { then: [stdin('exit\r')] });
  assert.equal(res.status, 'closed');
  assert.deepEqual([r.opened[0]!.instanceId, (r.opened[0]!.caller['root'] as { home: string }).home], ['master', 'root']);
  const wrongHome = await connect(r.url, '/api/instances/master/session', [open({ root: GRANT, home: 'private' })]);
  assert.equal(wrongHome.control[0]!['code'], 'forbidden', 'a grant for another HOME is refused');
  const plain = await connect(r.url, '/api/instances/master/session', [open({})], { then: [stdin('exit\r')] });
  assert.equal(plain.status, 'closed', 'the owner\'s normal master session');
  const selfRig = await rig(t, { principal: self, reason: 'own-instance' });
  const notOwner = await connect(selfRig.url, '/api/instances/master/session', [open({})]);
  assert.notEqual(notOwner.status, 'closed');
  assert.equal(selfRig.opened.length, 0, 'an instance never reaches the master');
});

test('a client that goes away ends the session', async (t) => {
  const r = await rig(t, { principal: owner, reason: 'owner' });
  await new Promise<void>((resolve) => {
    const ws = new WebSocket(`${r.url}/api/instances/com.acme.notes-1/session`, [EXEC_SUBPROTOCOL]);
    ws.onopen = () => ws.send(open());
    ws.onmessage = () => ws.close();
    ws.onclose = () => resolve();
    ws.onerror = () => resolve();
  });
  for (let i = 0; i < 50 && !r.session.closed; i++) await new Promise((res) => setTimeout(res, 10));
  assert.equal(r.session.closed, true);
  assert.deepEqual(r.audits.map((a) => a.action), ['session.opened', 'session.closed']);
});

test('execCaller (exec and logs routes): owner levels, the instance itself, never its sidecar', () => {
  // D29 is owner-bound (stream I, C4): the Terminal instance must be the owner's.
  const mgr = {
    isTrustedSystemCopy: (id: string) => id === 'com.aura.terminal',
    getInstance: (id: string) => (id === 'com.aura.terminal-1' ? { instanceId: id, appId: 'com.aura.terminal', owner: 'default' } : undefined),
  };
  const locals = (principal: Principal, via = 'instance-token') => ({ access: { principal, via } }) as unknown as App.Locals;
  const level = (l: App.Locals) => { const c = execCaller(l, 'com.acme.notes-1', mgr as never); return c instanceof Response ? c.status : c.level; };
  assert.equal(level(locals(owner, 'login-session')), 'owner');
  assert.equal(level(locals({ kind: 'operator', verification: 'verified' }, 'operator-ticket')), 'owner');
  assert.equal(level(locals({ kind: 'instance', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-1', verification: 'verified' })), 'owner');
  assert.equal(level(locals(self)), 'self');
  assert.equal(level(locals({ ...self, sidecar: 'db' })), 403);
  assert.equal(level(locals(self, 'gateway')), 403);
  assert.equal(level(locals({ kind: 'instance', appId: 'com.other.app', instanceId: 'com.other.app-1', verification: 'verified' })), 403);
  assert.equal(level(locals({ kind: 'anonymous' }, 'none')), 401);
  assert.equal(level(undefined as unknown as App.Locals), 401);
});

test('socket.io leaves the bridge time to decide: an upgrade answered after 1.5 s still gets its answer', async () => {
  const http = await import('node:http');
  const net = await import('node:net');
  const { Server } = await import('socket.io');
  const { OS_EVENTS_UPGRADE } = await import('../server/attach.mjs');
  const srv = http.createServer();
  srv.on('upgrade', (req, socket) => {
    if (!String(req.url).startsWith('/api/instances/')) return;
    setTimeout(() => socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'), 1500);
  });
  const io = new Server(srv, { path: '/os-events', transports: ['websocket'], serveClient: false, ...OS_EVENTS_UPGRADE });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  try {
    const first = await new Promise<string>((resolve) => {
      const c = net.connect(port, '127.0.0.1', () => c.write('GET /api/instances/x-1/session HTTP/1.1\r\nHost: a\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'));
      let buf = '';
      c.on('data', (d) => { buf += d; });
      c.on('close', () => resolve(buf.split('\r\n')[0] || 'closed without an answer'));
    });
    assert.equal(first, 'HTTP/1.1 401 Unauthorized');
  } finally { io.close(); srv.close(); }
});

test('dev parity: astro.config attaches every server attachShellServers does (the shell runs `astro dev` on installs)', async () => {
  const { readFileSync } = await import('node:fs');
  const here = new URL('..', import.meta.url);
  const prod = readFileSync(new URL('server/attach.mjs', here), 'utf8');
  const dev = readFileSync(new URL('astro.config.mjs', here), 'utf8');
  const body = /export async function attachShellServers[\s\S]*?\n\}/.exec(prod)?.[0] ?? '';
  const calls = [...body.matchAll(/(attach\w+)\(httpServer\)/g)].map((m) => m[1]).filter((n) => n !== 'attachShellServers');
  assert.ok(calls.includes('attachExecBridge'), 'attachShellServers attaches the exec bridge');
  for (const name of calls) assert.match(dev, new RegExp(`${name}\\(server\\.httpServer\\)`), `astro.config attaches ${name}`);
});

test('D116 WP-S: a detachable session names its id; a client that goes away is told `detached` while it still runs', async (t) => {
  const r = await rig(t, { principal: owner, reason: 'owner', stillOpen: true });
  const res = await connect(r.url, '/api/instances/com.acme.notes-1/session', [open({ detach: true })], {
    then: [JSON.stringify({ op: 'signal', sig: 'HUP' })],
  });
  // The stream ended with no exit code while the session still runs: `detached`, not `exit`.
  assert.equal(res.status, 'closed');
  assert.equal(r.opened[0]!.req['detach'], true);
  assert.deepEqual(res.control, [{ op: 'opened', session: 'sid-1', detachable: true }, { op: 'detached', session: 'sid-1' }]);
  assert.equal(r.audits[0]!.detail['session'], 'sid-1');
});

test('D116 WP-S: a reattach reports what was kept (S5 truncation) and gets `detached` on a takeover; an ended one gets `exit`', async (t) => {
  const sid = '0190c0de-0000-7000-8000-000000000001';
  const attach = JSON.stringify({ op: 'open', kind: 'attach', session: sid, tty: true, cols: 80, rows: 24, env: {} });
  const r = await rig(t, { principal: owner, reason: 'owner', stillOpen: true });
  const ws = new WebSocket(`${r.url}/api/instances/com.acme.notes-1/session`, [EXEC_SUBPROTOCOL]);
  const control: Array<Record<string, unknown>> = [];
  await new Promise<void>((resolve) => {
    ws.onopen = () => ws.send(attach);
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      const m = JSON.parse(ev.data) as Record<string, unknown>;
      control.push(m);
      // The kernel lets this client go (another took the session over): the stream ends with no code.
      if (m['op'] === 'opened') ws.send(JSON.stringify({ op: 'signal', sig: 'HUP' }));
    };
    ws.onclose = () => resolve();
    ws.onerror = () => resolve();
    setTimeout(() => { try { ws.close(); } catch { /* gone */ } }, 5000);
  });
  assert.deepEqual(control, [{ op: 'opened', session: sid, detachable: true, attached: { buffered: 12, dropped: 3 } }, { op: 'detached', session: sid }]);
  assert.equal(r.opened[0]!.req['kind'], 'attach');
  assert.equal(r.audits[0]!.detail['home'], undefined, 'a reattach keeps the session\'s own home');

  const gone = await rig(t, { principal: owner, reason: 'owner', stillOpen: false });
  const res = await connect(gone.url, '/api/instances/com.acme.notes-1/session', [open({ detach: true })], { then: [stdin('exit\r')] });
  assert.deepEqual(res.control.at(-1), { op: 'exit', code: 7 });
});

test('D79 (D116 D-3): --home app is audited as an explicit switch to the app identity', async (t) => {
  const r = await rig(t, { principal: owner, reason: 'owner' });
  await connect(r.url, '/api/instances/com.acme.notes-1/session', [open({ home: 'app' })], { then: [stdin('exit\r')] });
  assert.equal(r.audits[0]!.detail['home'], 'app');
  assert.equal(r.audits[0]!.detail['identity'], 'app');
  // R-A (owner 2026-12-01 §2): the app-identity session can read the app's credentials; the audit says so (never a value).
  assert.equal(r.audits[0]!.detail['appCredentials'], 'readable');
});

// ── D115 §3.11 (owner Q6 (b)): the hardened Terminal-session binding ─────────────────────────────

const TERM: Principal = { kind: 'instance', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-2', userId: 'u1', verification: 'verified' };
const TS = 'com.aura.terminal-2#a1';

function bindingDeps(opts: { system?: boolean; owner?: string; attested?: string[] } = {}) {
  const asked: Array<[string, string, string]> = [];
  return {
    asked,
    deps: {
      isSystemTerminal: async (appId: string) => appId === 'com.aura.terminal' && opts.system !== false,
      instanceOwner: async () => opts.owner ?? 'u1',
      attest: async (instanceId: string, id: string, proof: string) => { asked.push([instanceId, id, proof]); return (opts.attested ?? ['good']).includes(proof); },
    },
  };
}

async function jumpWith(t: { after(fn: () => void): void }, principal: Principal, claim: unknown, opts: Parameters<typeof bindingDeps>[0] = {}) {
  const b = bindingDeps(opts);
  const r = await rig(t, { principal, reason: 'owner' }, b.deps);
  await connect(r.url, '/api/instances/com.acme.notes-1/session', [open(claim ? { terminalSession: claim } : {})], { then: [stdin('exit\n')] });
  return { r, asked: b.asked, caller: r.opened[0]?.caller ?? {}, req: r.opened[0]?.req ?? {} };
}

test('D115: a System Terminal jump with its session\'s own token is bound; the proof goes nowhere else', async (t) => {
  const { caller, req, asked, r } = await jumpWith(t, TERM, { id: TS, proof: 'good' });
  assert.deepEqual(caller['via'], { instanceId: 'com.aura.terminal-2' });
  assert.equal((caller['terminalBinding'] as Record<string, unknown>)?.['terminalSession'], TS);
  assert.deepEqual(asked, [['com.aura.terminal-2', TS, 'good']], 'the shell asked that same instance');
  assert.equal(req['terminalSession'], undefined, 'not handed to the session');
  assert.equal(r.audits.find((a) => a.action === 'session.opened')?.detail['bound'], true);
  assert.ok(!JSON.stringify(r.audits).includes('good'), 'never audited');
});

test('D115 SR-FS-10: a forged, foreign or other user\'s claim leaves the jump unbound (it still opens)', async (t) => {
  const wrong = await jumpWith(t, TERM, { id: TS, proof: 'forged' });
  assert.deepEqual(wrong.caller['via'], { instanceId: 'com.aura.terminal-2' });
  assert.equal(wrong.caller['terminalBinding'], undefined);
  const foreign = await jumpWith(t, TERM, { id: 'com.aura.terminal-5#a1', proof: 'good' });
  assert.equal(foreign.caller['terminalBinding'], undefined, 'another instance\'s session (SR-FS-8)');
  assert.deepEqual(foreign.asked, [], 'not even asked');
  const otherUser = await jumpWith(t, TERM, { id: TS, proof: 'good' }, { owner: 'u2' });
  assert.equal(otherUser.caller['terminalBinding'], undefined, 'D69: not the session user\'s own Terminal');
  const notSystem = await jumpWith(t, TERM, { id: TS, proof: 'good' }, { system: false });
  assert.equal(notSystem.caller['via'], undefined, 'a same-id copy is no System Terminal');
  const app = await jumpWith(t, owner, { id: TS, proof: 'good' });
  assert.equal(app.caller['via'], undefined, 'the owner\'s login is no Terminal instance');
  assert.equal(app.caller['terminalBinding'], undefined);
  const none = await jumpWith(t, TERM, null);
  assert.deepEqual(none.caller['via'], { instanceId: 'com.aura.terminal-2' }, 'an old CLI: recorded unbound');
});
