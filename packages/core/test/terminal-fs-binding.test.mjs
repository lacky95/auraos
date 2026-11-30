// D115 Stage A WP A2 (plan §3.11, owner Q6 (b)): the exec bridge records the
// interactive sessions a System Terminal instance opens and the attested link
// to the Terminal session that hosts each; one-shot execs are not recorded;
// a Terminal session's own variables never reach a session's environment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExecBridge, parseSessionOpen } from '../dist/sessions/ExecBridge.js';
import { resolveFsContext } from '../dist/sessions/fsContracts.js';

const CAPS = { isolation: 'namespace', privateHomeSession: true, sessionExec: true, identity: 'enforced', readOnlyBinds: true, mounts: true, portExpose: true, sidecars: true, warmPool: true, survivesShellRestart: true };
const owner = { user: { userId: 'u1', role: 'owner' } };
const T = 'com.aura.terminal-2';
const S = `${T}#a1`;

function bridge() {
  const specs = [];
  const sessions = [];
  const b = new ExecBridge({
    instance: (id) => (id === 'io.test.app-1' ? { appId: 'io.test.app', instanceId: id, state: 'resumed' } : undefined),
    runner: () => ({
      isRunning: () => true,
      capabilities: () => CAPS,
      openSession: async (_id, spec) => {
        specs.push(spec);
        let end;
        const exited = new Promise((r) => { end = r; });
        const s = { input() {}, endInput() {}, resize() {}, signal() { return true; }, close() { end(0); }, exited };
        sessions.push(s);
        return s;
      },
    }),
    logs: () => undefined,
    workloads: () => undefined,
    sidecars: () => [],
    sessionContext: async (_id, req) => ({
      kind: req.mode === 'app' ? 'app' : 'user', home: { mode: req.mode, hostPath: null }, uid: 1000, gid: 1000, groups: [],
      env: { HOME: '/home/aura' }, userId: 'u1',
    }),
  });
  return { b, specs, sessions };
}

const open = (extra = {}) => parseSessionOpen({ op: 'open', kind: 'jump', tty: true, ...extra });
const tick = () => new Promise((r) => setImmediate(r));

test('the open frame carries the Terminal session claim only for an interactive jump, validated', () => {
  const o = open({ terminalSession: { id: S, proof: 'abcDEF_-123' } });
  assert.deepEqual(o.terminalSession, { id: S, proof: 'abcDEF_-123' });
  assert.throws(() => parseSessionOpen({ op: 'open', kind: 'exec', argv: ['ls'], terminalSession: { id: S, proof: 'x' } }), /terminalSession/);
  assert.throws(() => open({ terminalSession: { id: S } }), /terminalSession/);
  assert.throws(() => open({ terminalSession: { id: 'a b', proof: 'x' } }), /terminalSession/);
  assert.throws(() => open({ terminalSession: { id: S, proof: 'x;rm' } }), /terminalSession/);
});

test('a jump with an attested binding is recorded bound; it is forgotten when it ends', async () => {
  const { b, sessions } = bridge();
  await b.openSession('io.test.app-1', open(), () => {}, { ...owner, via: { instanceId: T }, terminalBinding: { terminalInstance: T, terminalSession: S, boundAt: 1 } });
  const [v] = b.interactiveSessionsOf(T);
  assert.equal(v.kind, 'user'); assert.equal(v.home, 'private'); assert.equal(v.uid, 1000); assert.equal(v.callerInstance, T);
  assert.deepEqual(v.binding, { terminalInstance: T, terminalSession: S, boundAt: 1 });
  assert.equal(resolveFsContext(T, S, b.interactiveSessionsOf(T)).refused, 'context-unsupported', 'Stage A');
  assert.deepEqual(resolveFsContext(T, `${T}#a2`, b.interactiveSessionsOf(T)), { context: 'terminal' });
  sessions[0].close();
  await tick();
  assert.deepEqual(b.interactiveSessionsOf(T), [], 'gone with the session');
});

test('a binding that names another instance binds nothing; an unbound jump makes the Terminal context unknown (SR-FS-10)', async () => {
  const { b } = bridge();
  await b.openSession('io.test.app-1', open(), () => {}, { ...owner, via: { instanceId: T }, terminalBinding: { terminalInstance: 'com.aura.terminal-9', terminalSession: S, boundAt: 1 } });
  assert.equal(b.interactiveSessionsOf(T)[0].binding, undefined);
  assert.equal(resolveFsContext(T, S, b.interactiveSessionsOf(T)).refused, 'context-unknown');
  assert.deepEqual(b.interactiveSessionsOf('com.aura.terminal-9'), []);
});

test('a one-shot exec and a session without a calling Terminal are not recorded; a Terminal session end unbinds', async () => {
  const { b } = bridge();
  await b.openSession('io.test.app-1', parseSessionOpen({ op: 'open', kind: 'exec', argv: ['ls'] }), () => {}, { ...owner, via: { instanceId: T } });
  await b.openSession('io.test.app-1', open(), () => {}, owner);
  assert.deepEqual(b.interactiveSessionsOf(T), []);
  await b.openSession('io.test.app-1', open(), () => {}, { ...owner, via: { instanceId: T }, terminalBinding: { terminalInstance: T, terminalSession: S, boundAt: 1 } });
  assert.equal(b.unbindTerminalSession(T, S), 1);
  assert.equal(b.interactiveSessionsOf(T)[0].binding, undefined);
  assert.equal(resolveFsContext(T, `${T}#a2`, b.interactiveSessionsOf(T)).refused, 'context-unknown', 'fail closed until it ends');
});

test('AURA_TERM_* never reaches a session environment, whatever the caller sends (SR-FS-11)', async () => {
  const { b, specs } = bridge();
  const o = open({ terminalSession: { id: S, proof: 'tok' } });
  o.env = { ...o.env, AURA_TERM_HOOK_TOKEN: 'leak', AURA_TERM_SESSION: S, AURA_TERM_LABEL: 'x', TERM: 'xterm' };
  await b.openSession('io.test.app-1', o, () => {}, owner);
  const env = specs[0].env;
  assert.equal(env.TERM, 'xterm');
  for (const k of Object.keys(env)) assert.ok(!k.startsWith('AURA_TERM_'), k);
  assert.ok(!JSON.stringify(specs[0]).includes('tok'), 'the proof is not in the spec');
});
