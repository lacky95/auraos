/**
 * A session opened with a size (`open_session` cols/rows, a background launch) has that size, also while a window
 * shows another session of this Terminal: tmux would give the new session that window's size. Against real tmux.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const realTmux = spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).stdout.trim();
const skip = !realTmux && 'tmux not installed';
const dir = mkdtempSync(join(tmpdir(), 'session-size-'));
const SOCKET = `session-size-${process.pid}`;
for (const k of Object.keys(process.env)) if (k.startsWith('AURA_') || k === 'OS_API_BASE') delete process.env[k]; // nothing of the Terminal it may run in
process.env.AURA_TERM_TMUX_SOCKET = SOCKET;
process.env.AURA_DATA_DIR = dir;
process.env.HOME = dir;
process.env.SHELL = '/bin/bash';
process.env.LANG = process.env.LC_ALL = 'C.UTF-8'; // as the kernel gives every app container; without it tmux prints a TAB as _
delete process.env.TMUX;
// The app runs tmux through this; with TMUX_REFUSE set it refuses that one command, like a tmux that cannot do it.
writeFileSync(join(dir, 'tmux-or-refuse'), `#!/bin/sh\nif [ -n "$TMUX_REFUSE" ]; then for a in "$@"; do [ "$a" = "$TMUX_REFUSE" ] && { echo "refused: $a" >&2; exit 1; }; done; fi\nexec ${realTmux} "$@"\n`);
chmodSync(join(dir, 'tmux-or-refuse'), 0o755);
if (realTmux) process.env.AURA_TERM_TMUX_BIN = join(dir, 'tmux-or-refuse');

const tc = await import('../src/tmux-control.ts');
const { openFreshHeadlessSession, openHeadlessSession } = await import('../src/launch-commands.ts');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const raw = (...args) => spawnSync(realTmux || 'tmux', ['-L', SOCKET, ...args], { encoding: 'utf8' });
const views = [];
after(() => {
  if (realTmux) raw('kill-server');
  for (const v of views) v.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

const size = async (id) => { const p = await tc.paneState(id); return `${p.cols}x${p.rows}`; };
const waitFor = async (what, pred) => {
  for (let i = 0; i < 50; i++) { if (await pred()) return; await sleep(100); }
  assert.fail(`timed out: ${what}`);
};
/** A window on the session: a real tmux client in a pty of that size. */
async function view(id, cols, rows) {
  const name = tc.tmuxName(id);
  views.push(spawn('script', ['-qec', `stty cols ${cols} rows ${rows}; exec ${realTmux} -L ${SOCKET} attach -t '=${name}'`, '/dev/null'],
    { stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, TERM: 'xterm-256color' } }));
  await waitFor(`a ${cols}x${rows} view of ${id}`, () => raw('list-clients', '-F', '#{client_width}x#{client_height} #{session_name}').stdout.split('\n').includes(`${cols}x${rows} ${name}`));
}

test('a new session has the size it was opened with while a window shows another session; its own window sizes it later', { skip }, async () => {
  await tc.newSession('size-0#a1', 80, 24);
  await view('size-0#a1', 58, 24);

  await tc.newSession('size-0#a2', 117, 37);
  assert.equal(await size('size-0#a2'), '117x37');

  await openHeadlessSession('size-0#a3');
  assert.equal(await size('size-0#a3'), '120x32', 'a background launch, default size');
  assert.equal(await openFreshHeadlessSession('size-0#a4', 132, 41), 'size-0#a4');
  assert.equal(await size('size-0#a4'), '132x41', 'a background launch, chosen size');

  await view('size-0#a1', 70, 20);
  await sleep(300);
  assert.equal(await size('size-0#a2'), '117x37', 'another window of the other session changes nothing');

  await view('size-0#a2', 90, 30);
  await waitFor('its own window sizes the session', async () => (await size('size-0#a2')) === '90x30');
});

test('a size tmux refuses to set costs the size, not the session; a name that is taken is still an error', { skip }, async () => {
  process.env.TMUX_REFUSE = 'resize-window';
  try { await tc.newSession('size-0#a7', 117, 37); } finally { delete process.env.TMUX_REFUSE; }
  const state = await tc.paneState('size-0#a7');
  assert.ok(tc.liveTmuxSessions().has(tc.tmuxName('size-0#a7')));
  assert.equal(state.dead ?? false, false, 'its shell runs');

  await assert.rejects(tc.newSession('size-0#a7', 117, 37), /duplicate session/);
  process.env.TMUX_REFUSE = 'new-session';
  try { await assert.rejects(tc.newSession('size-0#a8', 80, 24), /refused/); } finally { delete process.env.TMUX_REFUSE; }
  assert.ok(!tc.liveTmuxSessions().has(tc.tmuxName('size-0#a8')), 'no session is left behind');
});
