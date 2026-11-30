// D116 WP-S: `GET /api/sessions` and `DELETE /api/sessions/:id` (lib/sessionsApi.ts) with the kernel faked:
// a user's own login or own System Terminal only, own sessions only, S1 (the owner lists all and ends any),
// another user's session answers like a missing one, no process id in a row, the end is audited.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detachedSessionCounts, endSessionRoute, listSessions, type SessionsApiDeps } from '../src/lib/sessionsApi.ts';

const S = (id: string, userId: string, extra: Record<string, unknown> = {}) => ({
  sessionId: id, instanceId: 'com.acme.notes-1', kind: 'user' as const, userId, home: 'private' as const, uid: 1000, startedAt: '2026-11-30T10:00:00Z',
  detachable: true, ...extra,
});

function deps(principal: Record<string, unknown>, over: Partial<SessionsApiDeps> = {}) {
  const ended: string[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const sessions = [S('a', 'u-owner', { detachedAt: '2026-11-30T11:00:00Z' }), S('b', 'u-member'), S('c', 'u-member', { detachable: undefined })];
  const d: SessionsApiDeps = {
    authenticate: async () => principal as never,
    instance: (id) => (id === 'com.aura.terminal-7' ? { appId: 'com.aura.terminal', owner: 'u-member' } : id === 'com.acme.notes-1' ? { appId: 'com.acme.notes' } : undefined),
    sessionHostApps: new Set(['com.aura.terminal']),
    isOwner: async (u) => u === 'u-owner',
    openSessions: () => sessions as never,
    endSession: async (id) => { ended.push(id); return true; },
    audit: async (_p, target, detail) => { audits.push({ ...target, ...detail }); },
    ...over,
  };
  return { d, ended, audits };
}
const owner = { kind: 'user', userId: 'u-owner', role: 'owner', verification: 'verified' };
const memberTerminal = { kind: 'instance', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-7', userId: 'u-member', verification: 'verified' };
const otherApp = { kind: 'instance', appId: 'com.acme.notes', instanceId: 'com.acme.notes-1', verification: 'verified' };
const get = (q = '') => new Request(`http://x/api/sessions${q}`);

test('ls: your own detachable sessions only (no root/non-detachable rows, no pid); the owner lists all with ?all=1', async () => {
  const m = deps(memberTerminal);
  const body = await (await listSessions(get(), m.d)).json() as { sessions: Array<Record<string, unknown>> };
  assert.deepEqual(body.sessions.map((s) => s.sessionId), ['b']);
  assert.equal(body.sessions[0]!.state, 'attached');
  assert.equal('launcherPid' in body.sessions[0]!, false);
  assert.equal((await listSessions(get('?all=1'), m.d)).status, 403, 'only the owner lists every user\'s');
  const o = deps(owner);
  const all = await (await listSessions(get('?all=1'), o.d)).json() as { sessions: Array<Record<string, unknown>> };
  assert.deepEqual(all.sessions.map((s) => [s.sessionId, s.state]), [['a', 'detached'], ['b', 'attached']]);
});

test('another app\'s instance and a Terminal acting for someone else are refused', async () => {
  assert.equal((await listSessions(get(), deps(otherApp).d)).status, 403);
  const forged = { ...memberTerminal, userId: 'u-owner' };
  assert.equal((await listSessions(get(), deps(forged).d)).status, 403);
});

test('end: your own; another user\'s answers 404 like a missing one; the owner ends anyone\'s (S1), audited', async () => {
  const m = deps(memberTerminal);
  assert.equal((await endSessionRoute(get(), 'a', m.d)).status, 404);
  assert.equal((await endSessionRoute(get(), 'c', m.d)).status, 404, 'a non-detachable session is not ended here');
  assert.equal((await endSessionRoute(get(), 'b', m.d)).status, 200);
  assert.deepEqual(m.ended, ['b']);
  const o = deps(owner);
  assert.equal((await endSessionRoute(get(), 'b', o.d)).status, 200);
  assert.deepEqual(o.audits, [{ appId: 'com.acme.notes', instanceId: 'com.acme.notes-1', sessionId: 'b', of: 'u-member' }]);
});

test('admin warning counts (N15)', () => {
  const rows = [S('a', 'u1', { detachedAt: 'x' }), S('b', 'u2'), S('c', 'u2', { detachable: undefined, instanceId: 'other-1' })] as never;
  assert.deepEqual(detachedSessionCounts(rows), { total: 2, detached: 1 });
  assert.deepEqual(detachedSessionCounts(rows, { userId: 'u2' }), { total: 1, detached: 0 });
  assert.deepEqual(detachedSessionCounts(rows, { instanceIds: new Set(['other-1']) }), { total: 0, detached: 0 });
});
