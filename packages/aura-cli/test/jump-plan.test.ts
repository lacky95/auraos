// D116 §2, §14 CLI: one jump model. Normal master and app jumps, root jumps with both HOME modes, the legacy
// `aura jump -m`, and every invalid combination refused before anything is asked or opened.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Command } from 'commander';
import { jumpPlan } from '../src/lib/jump-plan.js';
import { registerJump } from '../src/commands/jump.js';

test('valid combinations: master, app, --root (Private Home), --root --root-home (/root), -m = master --root --root-home', () => {
  assert.deepEqual(jumpPlan('master', {}), { kind: 'session', target: 'master', detach: false });
  assert.deepEqual(jumpPlan('master', { home: 'private' }), { kind: 'session', target: 'master', detach: false });
  assert.deepEqual(jumpPlan('io.x', {}), { kind: 'session', target: 'io.x', detach: false });
  assert.deepEqual(jumpPlan('io.x', { home: 'app', detach: true }), { kind: 'session', target: 'io.x', home: 'app', detach: true });
  assert.deepEqual(jumpPlan('io.x', { root: true }), { kind: 'session', target: 'io.x', detach: false, root: 'private' });
  assert.deepEqual(jumpPlan('io.x', { root: true, rootHome: true }), { kind: 'session', target: 'io.x', detach: false, root: 'root' });
  assert.deepEqual(jumpPlan('master', { root: true }), { kind: 'session', target: 'master', detach: false, root: 'private' });
  assert.deepEqual(jumpPlan('master', { root: true, rootHome: true }), { kind: 'session', target: 'master', detach: false, root: 'root' });
  assert.deepEqual(jumpPlan(undefined, { master: true }), jumpPlan('master', { root: true, rootHome: true }), '-m is exactly master --root --root-home');
  assert.deepEqual(jumpPlan(undefined, {}), { kind: 'picker', detach: false });
  assert.deepEqual(jumpPlan(undefined, { sidecar: 'db' }), { kind: 'sidecar', target: undefined, sidecar: 'db' });
});

test('invalid combinations are refused explicitly', () => {
  const bad: Array<[string | undefined, Parameters<typeof jumpPlan>[1], RegExp]> = [
    ['io.x', { rootHome: true }, /--root-home is only valid together with --root/],
    ['master', { rootHome: true }, /--root-home is only valid together with --root/],
    ['io.x', { root: true, home: 'app' }, /--home does not apply/],
    ['io.x', { root: true, home: 'private' }, /--home does not apply/],
    ['io.x', { root: true, sidecar: 'db' }, /sidecar/],
    ['io.x', { root: true, detach: true }, /never detachable/],
    [undefined, { root: true }, /needs a target/],
    ['io.x', { master: true }, /takes no other target/],
    [undefined, { master: true, home: 'private' }, /do not apply/],
    [undefined, { master: true, detach: true }, /--detach is for a session inside an app/],
    [undefined, { master: true, sidecar: 'db' }, /do not apply/],
    ['master', { detach: true }, /not a sidecar or the master/],
    ['master', { home: 'app' }, /Private Home/],
    ['master', { home: 'ephemeral' }, /Private Home/],
    ['master', { sidecar: 'db' }, /no sidecars/],
    ['io.x', { sidecar: 'db', home: 'app' }, /--home does not apply to a sidecar/],
    ['io.x', { sidecar: 'db', detach: true }, /--detach is for a session inside an app/],
  ];
  for (const [t, o, re] of bad) {
    const p = jumpPlan(t, o);
    assert.ok('error' in p, `${t} ${JSON.stringify(o)}`);
    assert.match((p as { error: string }).error, re, `${t} ${JSON.stringify(o)}`);
  }
});

test('owner 2026-12-01 §1: --network for the master only; never implied by --root', () => {
  assert.deepEqual(jumpPlan(undefined, { master: true, network: 'none' }), { kind: 'session', target: 'master', detach: false, root: 'root', network: 'none' });
  assert.deepEqual(jumpPlan('master', { network: 'outbound' }), { kind: 'session', target: 'master', detach: false, network: 'outbound' });
  assert.deepEqual(jumpPlan('master', { root: true, network: 'host' }), { kind: 'session', target: 'master', detach: false, root: 'private', network: 'host' });
  assert.equal(jumpPlan('master', { root: true }).hasOwnProperty('network'), false, 'the kernel defaults it (outbound)');
  for (const [t, o, re] of [
    ['io.x', { network: 'none' }, /master only/],
    ['io.x', { root: true, network: 'outbound' }, /master only/],
    [undefined, { network: 'none' }, /master only/],
    ['master', { network: 'bridge' }, /must be one of none, outbound, host/],
  ] as Array<[string | undefined, Parameters<typeof jumpPlan>[1], RegExp]>) {
    const p = jumpPlan(t, o);
    assert.match((p as { error: string }).error ?? '', re, `${t} ${JSON.stringify(o)}`);
  }
});

// Docs audit (R4): the kernel refuses `--network none` (and `host`) in this release (core sessionNetwork), so the
// help, examples included, never offers either as a working mode.
test('the jump help offers no --network mode the kernel refuses in this release', () => {
  const program = new Command();
  registerJump(program);
  const jump = program.commands.find((c) => c.name() === 'jump')!;
  let out = '';
  jump.configureOutput({ writeOut: (s) => { out += s; }, writeErr: (s) => { out += s; } });
  jump.outputHelp();
  assert.match(out, /Examples:/, 'the examples are part of the output');
  assert.doesNotMatch(out, /--network none/);
  assert.match(out.replace(/\s+/g, ' '), /none \(isolated\) and host are refused in this release/);
});
