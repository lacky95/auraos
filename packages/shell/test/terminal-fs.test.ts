// `POST /api/terminal/sessions/fs` (D115 Stage A): the one gate of the
// Terminal filesystem API, over fake grants, a fake Terminal (the helper's
// answers) and a fake D102 store that binds the payload hash and is used once.
// Mirrors terminal-input.test.ts. Plan §4 "Shell terminal-fs.test.ts".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@aura/core';
import { FS_RATES } from '@aura/core';
import { createFsRoute, type FsAudit } from '../src/lib/terminalFs.ts';
import { createTerminalAccess, terminalSessionInstance } from '../server/terminal-embed.mjs';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';

const TERMINAL = 'com.aura.terminal';
const TX = 'io.example.files';
const SESSION = 'com.aura.terminal-2#a3';
const OTHER_SESSION = 'com.aura.terminal-2#a4';
const REV = `sha256:${'a'.repeat(64)}`;
const ALL = ['terminal.sessions.list', 'terminal.fs.read', 'terminal.fs.write', 'terminal.fs.move', 'terminal.fs.delete'];

type Jump = core.FsJumpSessionView;

function route(opts: {
  grants?: Record<string, string[]>; listed?: string[] | null; owns?: boolean; jumps?: Jump[]; now?: () => number;
  plan?: (req: Record<string, unknown>) => unknown; answer?: (req: Record<string, unknown>) => core.FsHelperAnswer;
  /** D115 Stage B: the jump executor (absent: jumps are refused, as in Stage A). */
  jumpAnswer?: (jumpSessionId: string, req: Record<string, unknown>) => core.FsHelperAnswer;
  /** Every execution waits for it (in-flight tests). */
  hold?: Promise<void>;
} = {}) {
  const grants = opts.grants ?? { [TX]: ALL };
  const access = createTerminalAccess({
    systemCopy: async (appId: string) => appId === TERMINAL,
    authorize: async (appId: string, permission: string) => (grants[appId] ?? []).includes(permission),
    privileged: async (p: string) => core.PRIVILEGED_PERMISSIONS.includes(p as never),
    sessionGrant: async () => null,
    sessionLife: async () => null,
  });
  const executed: Array<Record<string, unknown>> = [];
  const jumped: Array<{ jumpSessionId: string; req: Record<string, unknown>; binding: { terminalInstance: string; terminalSession: string } }> = [];
  const audits: FsAudit[] = [];
  // A fake D102 store: one pending record per payload, approved by the test, consumed once.
  const approvals = new Map<string, { hash: string; state: 'pending' | 'approved' | 'consumed'; requester: string }>();
  let n = 0;
  let target = { rev: REV, ino: '10' };
  const handle = createFsRoute({
    caller: async (request) => {
      const who = request.headers.get('x-test-app');
      return who === 'invalid' ? 'invalid' : who ? { app: { appId: who, instanceId: `${who}-1` }, key: `app:${who}` } : { app: null, key: 'user:owner' };
    },
    principal: async (request) => {
      const who = request.headers.get('x-test-app');
      return (who
        ? { kind: 'instance', appId: who, instanceId: `${who}-1`, verification: 'verified', userId: 'owner' }
        : { kind: 'user', userId: 'owner', role: 'owner', sessionId: 's' }) as unknown as core.AccessPrincipal;
    },
    isSystemTerminal: access.isSystemTerminal,
    holds: access.holdsAll,
    sessionInstance: (id) => terminalSessionInstance(id) ?? null,
    owns: async () => opts.owns !== false,
    instanceUser: () => 'owner',
    listed: async (instanceId) => (instanceId === 'com.aura.terminal-2' ? ('listed' in opts ? opts.listed! : [SESSION, OTHER_SESSION]) : null),
    jumpSessions: () => opts.jumps ?? [],
    execute: async (_instanceId, _sessionId, req) => {
      if (opts.hold) await opts.hold;
      if (req['plan']) {
        const { plan: _plan, ...asked } = req;
        const p = opts.plan?.(req) ?? {
          class: core.destructiveClassOf(core.parseFsRequest(asked) as core.FsRequest),
          target: { path: '/home/u/x', type: 'file', dev: '1', ino: target.ino, parentDev: '1', parentIno: '2', rev: target.rev },
        };
        return { ok: true, value: p };
      }
      executed.push(req);
      if (opts.answer) return opts.answer(req);
      return { ok: true, value: req['op'] === 'read' ? { data: 'SECRET-CONTENT', bytes: 14, eof: true } : { done: true } };
    },
    ...(opts.jumpAnswer ? {
      executeJump: async (jumpSessionId: string, req: Record<string, unknown>, binding: { terminalInstance: string; terminalSession: string }) => {
        jumped.push({ jumpSessionId, req, binding });
        if (req['plan']) return { ok: true, value: { class: 'delete', target: { path: '/home/lukas/x', type: 'file', dev: '7', ino: '70', parentDev: '7', parentIno: '71', rev: REV } } };
        return opts.jumpAnswer!(jumpSessionId, req);
      },
    } : {}),
    approve: async (principal, request, ask) => {
      const requester = JSON.stringify(core.approvalRequester(principal));
      const hash = core.payloadHash(ask.payload);
      const presented = request.headers.get('x-aura-approval');
      if (presented) {
        const a = approvals.get(presented);
        if (a && a.state === 'approved' && a.hash === hash && a.requester === requester) { a.state = 'consumed'; return null; }
        if (a && a.state === 'approved' && a.hash !== hash) return Response.json({ error: 'needs-approval', refused: 'mismatch' }, { status: 202 });
      }
      const id = `ap-${++n}`;
      approvals.set(id, { hash, state: 'pending', requester });
      return Response.json({ error: 'needs-approval', approvalId: id, display: ask.display('Files app'), payload: ask.payload }, { status: 202 });
    },
    audit: async (e) => { audits.push(e); },
    now: opts.now,
  });
  const call = async (app: string | null, body: unknown, { id = SESSION, approval }: { id?: string | null; approval?: string } = {}) => {
    const url = `http://shell/api/terminal/sessions/fs${id === null ? '' : `?id=${encodeURIComponent(id)}`}`;
    const headers: Record<string, string> = {};
    if (app) headers['x-test-app'] = app;
    if (approval) headers['x-aura-approval'] = approval;
    const res = await handle(new Request(url, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers }));
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const approve = (id: string) => { const a = approvals.get(id); assert.ok(a); a.state = 'approved'; };
  const change = (rev: string, ino = target.ino) => { target = { rev, ino }; };
  return { call, executed, jumped, audits, approve, change };
}

test('a read with the grants runs in the Terminal context and names it', async () => {
  const r = route();
  const res = await r.call(TX, { op: 'read', path: '~/notes.txt' });
  assert.equal(res.status, 200);
  assert.equal(res.body.context, 'terminal');
  assert.equal(res.body.instanceId, 'com.aura.terminal-2');
  assert.deepEqual(r.executed, [{ op: 'read', path: '~/notes.txt' }]);
});

test('each op needs the list grant and its own fs grant; fs is independent of input, screen and embed', async () => {
  const ops: Array<[unknown, string]> = [
    [{ op: 'list', path: '/' }, 'terminal.fs.read'],
    [{ op: 'stat', path: '/x' }, 'terminal.fs.read'],
    [{ op: 'read', path: '/x' }, 'terminal.fs.read'],
    [{ op: 'write', intent: 'create', path: '/x', data: 'a' }, 'terminal.fs.write'],
    [{ op: 'mkdir', path: '/x' }, 'terminal.fs.write'],
    [{ op: 'move', from: '/a', to: '/b' }, 'terminal.fs.move'],
    [{ op: 'delete', path: '/x' }, 'terminal.fs.delete'],
  ];
  for (const [body, perm] of ops) {
    const only = route({ grants: { [TX]: ['terminal.sessions.list', perm] } });
    assert.notEqual((await only.call(TX, body)).status, 403, `${perm} suffices for ${JSON.stringify(body)}`);
    const without = route({ grants: { [TX]: ALL.filter((p) => p !== perm) } });
    const res = await without.call(TX, body);
    assert.deepEqual([res.status, res.body.error], [403, 'not-granted'], JSON.stringify(body));
    assert.match(String(res.body.hint), /aura grant notif-perms io\.example\.files terminal\.sessions\.list/);
    const noList = route({ grants: { [TX]: ALL.filter((p) => p !== 'terminal.sessions.list') } });
    assert.equal((await noList.call(TX, body)).status, 403, 'the list grant is required');
  }
  const io = route({ grants: { [TX]: ['terminal.sessions.list', 'terminal.sessions.input', 'terminal.screen.read', 'terminal.embed'] } });
  assert.equal((await io.call(TX, { op: 'read', path: '/x' })).status, 403, 'input/screen/embed grant no fs');
  const replace = route({ grants: { [TX]: ['terminal.sessions.list', 'terminal.fs.write'] } });
  assert.equal((await replace.call(TX, { op: 'write', intent: 'replace', path: '/x', data: 'a' })).status, 403, 'replace needs delete too');
});

test('session checks: bad id 400, another user\'s Terminal 404, an unlisted session 404', async () => {
  const r = route();
  assert.equal((await r.call(TX, { op: 'stat', path: '/x' }, { id: null })).status, 400);
  assert.equal((await r.call(TX, { op: 'stat', path: '/x' }, { id: 'nope' })).status, 400);
  const other = route({ owns: false });
  const res = await other.call(TX, { op: 'stat', path: '/x' });
  assert.deepEqual([res.status, res.body.error], [404, 'instance-not-running'], 'D69 (SR-FS-3)');
  const unlisted = await r.call(TX, { op: 'stat', path: '/x' }, { id: 'com.aura.terminal-2#a9' });
  assert.deepEqual([unlisted.status, unlisted.body.error], [404, 'unknown-session']);
  assert.equal(r.executed.length, 0);
});

test('the context rule: a bound jump, an unbound one, expectContext; never a fallback', async () => {
  const jump = (over: Partial<Jump> = {}): Jump => ({ sessionId: 'j1', instanceId: 'com.example.app-1', kind: 'user', home: 'private', uid: 1000, callerInstance: 'com.aura.terminal-2', ...over });
  const bound = route({ jumps: [jump({ binding: { terminalInstance: 'com.aura.terminal-2', terminalSession: SESSION, boundAt: 1 } })] });
  const b = await bound.call(TX, { op: 'stat', path: '/x' });
  assert.deepEqual([b.status, b.body.error], [409, 'context-unsupported'], 'Stage A: a jump is refused');
  assert.equal((await bound.call(TX, { op: 'stat', path: '/x' }, { id: OTHER_SESSION })).body.context, 'terminal', 'another session of it');
  const unbound = route({ jumps: [jump()] });
  for (const id of [SESSION, OTHER_SESSION]) {
    const u = await unbound.call(TX, { op: 'stat', path: '/x' }, { id });
    assert.deepEqual([u.status, u.body.error], [409, 'context-unknown'], 'SR-FS-10: an unbound jump refuses every session of that Terminal');
  }
  for (const kind of ['root', 'sidecar'] as const) {
    const k = route({ jumps: [jump({ kind, binding: { terminalInstance: 'com.aura.terminal-2', terminalSession: SESSION, boundAt: 1 } })] });
    assert.equal((await k.call(TX, { op: 'stat', path: '/x' })).body.error, 'context-unsupported', `SR-FS-4 ${kind}`);
  }
  const r = route();
  const pinned = await r.call(TX, { op: 'stat', path: '/x', expectContext: 'jump' });
  assert.deepEqual([pinned.status, pinned.body.error], [409, 'context-changed']);
  assert.equal(bound.executed.length + unbound.executed.length + r.executed.length, 1, 'only the plain terminal-context stat ran');
});

test('every destructive class asks the owner, even with a matching revision, for apps and the System Terminal (SR-FS-12)', async () => {
  const destructive = [
    { op: 'delete', path: '/x' },
    { op: 'delete', path: '/x', recursive: true },
    { op: 'write', intent: 'replace', path: '/x', data: 'a', expectedRev: REV },
    { op: 'write', intent: 'truncate', path: '/x', length: 0, expectedRev: REV },
    { op: 'write', intent: 'edit', path: '/x', data: '', expectedRev: REV },
    { op: 'move', from: '/a', to: '/b', replace: true, expectedRev: REV },
  ];
  for (const caller of [TX, TERMINAL, null]) {
    for (const body of destructive) {
      const r = route();
      const res = await r.call(caller, body);
      assert.equal(res.status, 202, `${caller} ${JSON.stringify(body)}`);
      assert.ok(res.body.approvalId);
      assert.equal(r.executed.length, 0, 'nothing ran');
    }
  }
  const r = route();
  const ok = await r.call(TX, { op: 'write', intent: 'edit', path: '/x', data: 'non-empty', expectedRev: REV });
  assert.equal(ok.status, 200, 'a non-empty edit with its revision is a modification (R-Q1 as recommended)');
});

test('approve → retry with the id → runs once with the approved facts; replay and a changed file refused (SR-FS-7, SR-FS-13)', async () => {
  const r = route();
  const ask = await r.call(TX, { op: 'delete', path: '/x' });
  const id = String(ask.body.approvalId);
  assert.match(String((ask.body.display as { title: string }).title), /Delete \/home\/u\/x/);
  assert.equal((await r.call(TX, { op: 'delete', path: '/x' }, { approval: id })).status, 202, 'not approved yet');
  r.approve(id);
  const done = await r.call(TX, { op: 'delete', path: '/x' }, { approval: id });
  assert.equal(done.status, 200);
  assert.equal(r.executed.length, 1);
  assert.deepEqual((r.executed[0]!['expect'] as { target: { rev: string } }).target.rev, REV, 'the helper re-checks the approved facts');
  assert.equal((await r.call(TX, { op: 'delete', path: '/x' }, { approval: id })).status, 202, 'used once');
  assert.equal(r.executed.length, 1);

  const r2 = route();
  const a2 = String((await r2.call(TX, { op: 'delete', path: '/x' })).body.approvalId);
  r2.approve(a2);
  r2.change(`sha256:${'b'.repeat(64)}`);
  const changed = await r2.call(TX, { op: 'delete', path: '/x' }, { approval: a2 });
  assert.equal(changed.status, 202, 'a changed file is a different payload (mismatch): a new approval');
  assert.equal(changed.body.refused, 'mismatch');
  assert.equal(r2.executed.length, 0);

  const r3 = route();
  const a3 = String((await r3.call(TX, { op: 'delete', path: '/x' })).body.approvalId);
  r3.approve(a3);
  const other = await r3.call(TERMINAL, { op: 'delete', path: '/x' }, { approval: a3 });
  assert.equal(other.status, 202, 'another caller cannot use it');
  const otherSession = await r3.call(TX, { op: 'delete', path: '/x' }, { approval: a3, id: OTHER_SESSION });
  assert.equal(otherSession.status, 202, 'nor for another session');
  const revoked = route({ grants: { [TX]: ['terminal.sessions.list'] } });
  assert.equal((await revoked.call(TX, { op: 'delete', path: '/x' }, { approval: a3 })).status, 403, 'a revoke since the approval refuses');
});

test('the helper\'s stale answer passes through as 409; an unknown helper code is helper-failed', async () => {
  const stale = route({ answer: () => ({ ok: false, error: 'stale', message: 'the target changed' }) });
  const a = String((await stale.call(TX, { op: 'delete', path: '/x' })).body.approvalId);
  stale.approve(a);
  const res = await stale.call(TX, { op: 'delete', path: '/x' }, { approval: a });
  assert.deepEqual([res.status, res.body.error, res.body.category], [409, 'stale', 'conflict']);
  const weird = route({ answer: () => ({ ok: false, error: 'root-password-is-hunter2' }) });
  const w = await weird.call(TX, { op: 'read', path: '/x' });
  assert.deepEqual([w.status, w.body.error], [502, 'helper-failed']);
  assert.ok(!JSON.stringify(w.body).includes('hunter2'));
});

test('audit: paths and sizes, never contents; list/stat sampled; denials audited (SR-FS-5)', async () => {
  const r = route();
  await r.call(TX, { op: 'write', intent: 'create', path: '/x', data: 'MARKER-ABC-123' });
  await r.call(TX, { op: 'read', path: '/x' });
  for (let i = 0; i < 5; i++) await r.call(TX, { op: 'stat', path: `/x${i}` });
  await route({ grants: {} }).call(TX, { op: 'read', path: '/x' });
  const text = JSON.stringify(r.audits);
  assert.ok(!text.includes('MARKER-ABC-123') && !text.includes('SECRET-CONTENT'), 'no content');
  assert.ok(!/sha256:/.test(text), 'no content hash');
  assert.deepEqual(r.audits.map((a) => a.action), ['terminal.fs.write', 'terminal.fs.read', ...Array(5).fill('terminal.fs.list')],
    'stat audited per call (review F9: it answers a content hash)');
  for (let i = 0; i < 5; i++) await r.call(TX, { op: 'list', path: `/d${i}` });
  assert.equal(r.audits.length, 8, 'list sampled once');
  assert.deepEqual(r.audits[0]!.paths, ['/x']);
  const denied = route({ grants: {} });
  await denied.call(TX, { op: 'read', path: '/x' });
  assert.equal(denied.audits[0]?.outcome, 'denied');
});

test('security review M-A: a caller without the grant is rate-limited first, and its denials are folded in the audit', async () => {
  let t = 1_000;
  const r = route({ grants: { [TX]: ['terminal.sessions.list'] }, now: () => t });
  for (let i = 0; i < 50; i++) assert.equal((await r.call(TX, { op: 'read', path: `/x${i}` })).body.error, 'not-granted');
  assert.equal(r.audits.length, 1, 'one entry for the window, not 50');
  assert.equal(r.audits[0]!.outcome, 'denied');
  t += 61_000;
  await r.call(TX, { op: 'read', path: '/next' });
  assert.equal(r.audits.length, 3, 'the folded 49, then the next window\'s first');
  assert.deepEqual(r.audits[1]!.folded, { count: 49, firstAt: 1_000, lastAt: 1_000 });
  assert.equal(r.audits[2]!.folded, undefined);
  // the read budget runs out before anything more is audited
  for (let i = 0; i < FS_RATES.readsPerMinute + 10; i++) await r.call(TX, { op: 'read', path: '/y' });
  assert.equal((await r.call(TX, { op: 'read', path: '/z' })).body.error, 'rate-limited');
  assert.ok(r.audits.length <= 4, `bounded: ${r.audits.length}`);
});

test('Stage A review F3/F7: a replace approval binds the new content (size + sha256); a replacing move its destination', async () => {
  const r = route();
  const body = { op: 'write', intent: 'replace', path: '/x', data: 'approved content', expectedRev: REV };
  const ask = await r.call(TX, body);
  const payload = ask.body.payload as core.FsApprovalPayload;
  assert.equal(payload.content?.bytes, 16);
  assert.match(String(payload.content?.sha256), /^sha256:[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(ask.body).includes('approved content'), 'never the content itself');
  assert.match(String((ask.body.display as { details: string[] }).details.join('\n')), /New content: 16 bytes/);
  assert.ok(!JSON.stringify(ask.body.display).includes('sha256'), 'the display carries no hash');
  const id = String(ask.body.approvalId);
  r.approve(id);
  const swapped = await r.call(TX, { ...body, data: 'other content!!!' }, { approval: id });
  assert.deepEqual([swapped.status, swapped.body.refused], [202, 'mismatch'], 'same size, other content: a new approval');
  assert.equal(r.executed.length, 0);
  assert.equal((await r.call(TX, body, { approval: id })).status, 200, 'the approved content runs');
  const m = route();
  const mv = { op: 'move', from: '/a', to: '/b', replace: true, expectedRev: REV };
  const ma = await m.call(TX, mv);
  assert.equal((ma.body.payload as core.FsApprovalPayload).to, '/b');
  m.approve(String(ma.body.approvalId));
  const moved = await m.call(TX, { ...mv, to: '/c' }, { approval: String(ma.body.approvalId) });
  assert.deepEqual([moved.status, moved.body.refused], [202, 'mismatch'], 'another destination: a new approval');
});

test('Stage A review F10/F9: the helper\'s value never overrides the gate\'s fields; session denials are audited', async () => {
  const r = route({ answer: () => ({ ok: true, value: { ok: false, context: 'forged', instanceId: 'com.evil-1', bytes: 3 } }) });
  const res = await r.call(TX, { op: 'read', path: '/x' });
  assert.deepEqual([res.body.ok, res.body.context, res.body.instanceId, res.body.bytes], [true, 'terminal', 'com.aura.terminal-2', 3]);
  const d = route();
  await d.call(TX, { op: 'stat', path: '/x' }, { id: 'nope' });
  await d.call(TX, { op: 'stat', path: '/x' }, { id: 'com.aura.terminal-2#a9' });
  assert.deepEqual(d.audits.map((a) => a.error), ['bad-session-id', 'unknown-session']);
});

test('Stage A review F5: at most FS_MAX_IN_FLIGHT_PER_CALLER ops of one caller run at once', async () => {
  const { FS_MAX_IN_FLIGHT_PER_CALLER } = await import('../src/lib/terminalFs.ts');
  let release!: () => void;
  const r = route({ hold: new Promise<void>((res) => { release = res; }) });
  const running = Array.from({ length: FS_MAX_IN_FLIGHT_PER_CALLER }, (_, i) => r.call(TX, { op: 'read', path: `/x${i}` }));
  await new Promise((res) => setTimeout(res, 20));
  const over = await r.call(TX, { op: 'read', path: '/over' });
  assert.deepEqual([over.status, over.body.error], [429, 'rate-limited']);
  const other = r.call(TERMINAL, { op: 'read', path: '/other-caller' });
  release();
  assert.ok((await Promise.all(running)).every((x) => x.status === 200));
  assert.equal((await other).status, 200, 'another caller has its own slots');
  assert.equal((await r.call(TX, { op: 'read', path: '/after' })).status, 200, 'free again');
});

test('rates: reads and mutations per caller', async () => {
  let t = 1_000;
  const r = route({ now: () => t });
  for (let i = 0; i < FS_RATES.mutationsPerMinute; i++) assert.equal((await r.call(TX, { op: 'mkdir', path: `/d${i}` })).status, 200);
  assert.equal((await r.call(TX, { op: 'mkdir', path: '/over' })).body.error, 'rate-limited');
  assert.equal((await r.call(TX, { op: 'read', path: '/x' })).status, 200, 'reads have their own budget');
  t += 61_000;
  assert.equal((await r.call(TX, { op: 'mkdir', path: '/again' })).status, 200);
});

test('bad requests and the manifest row', async () => {
  const r = route();
  assert.equal((await r.call(TX, 'not json')).body.error, 'bad-request');
  assert.equal((await r.call(TX, { op: 'read', path: '/a/../b' })).body.error, 'invalid-path');
  assert.equal((await r.call(TX, { op: 'write', intent: 'edit', path: '/x', data: 'a' })).body.error, 'missing-input');
  assert.equal((await r.call('invalid', { op: 'read', path: '/x' })).status, 401);
  const rule = ROUTE_ACCESS_MANIFEST.routes['/api/terminal/sessions/fs']?.methods?.POST;
  assert.ok(rule);
  assert.deepEqual([...(rule.permissions ?? [])], ['terminal.sessions.list']);
  assert.equal(rule.guard, 'rule');
});

test('Stage B: a bound user/app jump runs in the jump session (never the Terminal); the approval is bound to that session', async () => {
  const bind = { terminalInstance: 'com.aura.terminal-2', terminalSession: SESSION, boundAt: 1 };
  const jump = (over: Partial<Jump> = {}): Jump => ({ sessionId: 'j1', instanceId: 'com.example.app-1', kind: 'user', home: 'private', uid: 1000, callerInstance: 'com.aura.terminal-2', binding: bind, ...over });
  const r = route({ jumps: [jump()], jumpAnswer: () => ({ ok: true, value: { size: 3 } }) });
  const st = await r.call(TX, { op: 'stat', path: '~/x', expectContext: 'jump' });
  assert.deepEqual([st.status, st.body.context, st.body.size], [200, 'jump', 3]);
  assert.deepEqual(r.jumped.map((j) => j.jumpSessionId), ['j1']);
  assert.equal(r.executed.length, 0, 'never the Terminal context');
  assert.equal(r.jumped[0]!.req['expectContext'], undefined, 'the gate\'s own field never reaches the executor');
  // review L3: the executor re-checks that the jump is still bound to exactly this Terminal session
  assert.deepEqual(r.jumped[0]!.binding, { terminalInstance: 'com.aura.terminal-2', terminalSession: SESSION });
  // destructive: asked with the jump identity, then run once in the same session
  const ask = await r.call(TX, { op: 'delete', path: '~/x' });
  assert.equal(ask.status, 202);
  const payload = ask.body.payload as { session: { context: string; jump?: { sessionId: string; uid: number; home: string } } };
  assert.equal(payload.session.context, 'jump');
  assert.deepEqual(payload.session.jump, { sessionId: 'j1', instanceId: 'com.example.app-1', uid: 1000, home: 'private' });
  assert.ok((ask.body.display as { details: string[] }).details.some((d) => /inside com\.example\.app-1 as uid 1000 \(home: private\)/.test(d)));
  r.approve(String(ask.body.approvalId));
  const done = await r.call(TX, { op: 'delete', path: '~/x' }, { approval: String(ask.body.approvalId) });
  assert.equal(done.status, 200);
  assert.equal(r.jumped.filter((j) => !j.req['plan']).length, 2, 'the stat and the approved delete');
  // the jump session replaced between the approval and the retry: a different payload (4b/4c)
  let jumps = [jump()];
  const r2 = route({ jumps, jumpAnswer: () => ({ ok: true, value: {} }) });
  const a2 = String((await r2.call(TX, { op: 'delete', path: '~/x' })).body.approvalId);
  r2.approve(a2);
  jumps.splice(0, 1, jump({ sessionId: 'j2' }));
  const moved = await r2.call(TX, { op: 'delete', path: '~/x' }, { approval: a2 });
  assert.deepEqual([moved.status, moved.body.refused], [202, 'mismatch']);
  assert.equal(r2.jumped.filter((j) => !j.req['plan']).length, 0);
  // the executor's own refusals pass through as their closed codes
  const gone = route({ jumps: [jump()], jumpAnswer: () => ({ ok: false, error: 'context-changed', message: 'the jump session has ended' }) });
  assert.deepEqual([(await gone.call(TX, { op: 'stat', path: '/x' })).status, (await gone.call(TX, { op: 'stat', path: '/x' })).body.error], [409, 'context-changed']);
  for (const kind of ['root', 'sidecar'] as const) {
    const k = route({ jumps: [jump({ kind })], jumpAnswer: () => ({ ok: true, value: {} }) });
    assert.equal((await k.call(TX, { op: 'stat', path: '/x' })).body.error, 'context-unsupported', `still refused: ${kind}`);
    assert.equal(k.jumped.length, 0);
  }
  jumps = [];
});
