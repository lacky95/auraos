/**
 * What is typed arrives whole. tmux takes a `;` at the end of an argument as its command separator and drops it, so
 * `echo a;` arrived as `echo a`. Also: a NUL is refused without the text in the message, and open_session does not
 * report a session that already ended. Real tmux on its own socket.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const realTmux = spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).stdout.trim();
const skip = !realTmux && 'tmux not installed';
const dir = mkdtempSync(join(tmpdir(), 'tmux-text-'));
const home = join(dir, 'home;'); // a directory whose name ends in the separator too
mkdirSync(home);
const SOCKET = `tmux-text-${process.pid}`;
for (const k of Object.keys(process.env)) if (k.startsWith('AURA_') || k === 'OS_API_BASE' || k === 'TMUX') delete process.env[k];
process.env.OS_API_BASE = 'http://127.0.0.1:9'; // nothing listens there
process.env.APP_INSTANCE_ID = 'com.aura.terminal-0';
process.env.AURA_TERM_TMUX_SOCKET = SOCKET;
process.env.AURA_TERM_TAP_DIR = join(dir, 'tap');
process.env.AURA_DATA_DIR = dir;
process.env.HOME = dir;
process.env.SHELL = '/bin/bash';
process.env.LANG = process.env.LC_ALL = 'C.UTF-8';
// The app's tmux: notes every call, and with TMUX_END set ends that session after its size was set.
const calls = join(dir, 'calls');
writeFileSync(join(dir, 'tmux'), `#!/bin/sh
echo call >> '${calls}'
${realTmux} "$@"; s=$?
for a in "$@"; do [ -n "$TMUX_END" ] && [ "$a" = resize-window ] && ${realTmux} -L ${SOCKET} kill-session -t "=$TMUX_END"; done
exit $s
`);
chmodSync(join(dir, 'tmux'), 0o755);
if (realTmux) process.env.AURA_TERM_TMUX_BIN = join(dir, 'tmux');

const tc = await import('../src/tmux-control.ts');
const { dialogOpLocal, errorResponse, inputLocal, openLocal } = await import('../src/session-service.ts');
const { runLaunchCommand } = await import('../src/launch-commands.ts');
const { openPaneTap } = await import('../src/pane-tap.ts');

const raw = (...args) => spawnSync(realTmux || 'tmux', ['-L', SOCKET, ...args], { encoding: 'utf8' });
const until = async (what, fn) => {
  for (let i = 0; i < 100; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail(`timed out: ${what}`);
};
const ID = 'com.aura.terminal-0#a1';
const got = join(dir, 'got');
const END = '<end>';
/** The bytes the program in the pane reads while `send` runs. */
async function arrives(send) {
  rmSync(got, { force: true });
  raw('respawn-pane', '-k', '-t', tc.paneTarget(ID), `stty raw -echo; exec cat > '${got}'`);
  await until('cat reads', () => existsSync(got));
  await send();
  raw('send-keys', '-t', tc.paneTarget(ID), '-l', END);
  await until('the end mark', () => readFileSync(got, 'utf8').endsWith(END));
  return readFileSync(got, 'utf8').slice(0, -END.length);
}
/** End the tmux server and wait until it is gone: kill-server returns earlier, and a session opened meanwhile fails. */
async function endServer() {
  const pid = raw('display-message', '-p', '#{pid}').stdout.trim();
  raw('kill-server');
  const running = () => { try { return !/^\d+ \(.*\) [ZX]/.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
  for (let i = 0; pid && running(); i++) { assert.ok(i < 500, 'the tmux server ends'); await new Promise((r) => setTimeout(r, 10)); }
}
before(async () => { if (realTmux) await tc.newSession(ID, 80, 24); });
after(async () => { if (realTmux) await endServer(); rmSync(dir, { recursive: true, force: true }); });

const TEXTS = ['a;', ';', ';;', 'a\\;', 'a\\\\;', 'a;b', 'find . -exec ls {} \\;', `${'x'.repeat(4095)};after`, `${'x'.repeat(4094)}\\;after;`];
for (const paste of [false, true]) {
  test(`text with ; arrives as it was sent, ${paste ? 'pasted' : 'typed'}`, { skip }, async () => {
    for (const text of TEXTS) assert.equal(await arrives(() => inputLocal(ID, { text, paste })), text, text.slice(-30));
  });
}

test('an emoji across the chunk boundary arrives whole', { skip }, async () => {
  for (const text of [`${'x'.repeat(4095)}\u{1F600}b`, '\u{1F600}'.repeat(5000), `x${'\u{1F600}'.repeat(5000)};`]) {
    assert.equal(await arrives(() => inputLocal(ID, { text })), text);
  }
});

test('keys and the review dialog: a ; arrives too', { skip }, async () => {
  assert.equal(await arrives(() => inputLocal(ID, { text: 'a;', keys: ['Alt+;', 'x', 'Enter'] })), 'a;\x1b;x\r');
  assert.equal(await arrives(async () => {
    await dialogOpLocal(ID, { op: 'open', text: 'b\\;' });
    await dialogOpLocal(ID, { op: 'insert' });
  }), 'b\\;');
});

test('a launch command that ends in \\; runs; a directory ending in ; is where the shell starts', { skip }, async () => {
  const id = 'com.aura.terminal-0#a2';
  await tc.newSession(id, 120, 24);
  await runLaunchCommand(id, 'find . -maxdepth 0 -exec echo "FOUND[{}]" \\;');
  await until('the output of find', async () => (await tc.captureScreen(id)).some((l) => l.startsWith('FOUND[.]')));

  const inHome = 'com.aura.terminal-0#a4';
  process.env.HOME = home;
  try { await tc.newSession(inHome, 80, 24); } finally { process.env.HOME = dir; }
  assert.equal(raw('display-message', '-p', '-t', tc.paneTarget(inHome), '#{pane_start_path}').stdout.trim(), home);

  const tapped = 'com.aura.terminal-0#a3';
  const tap = openPaneTap(tapped, () => {}, { cols: 80, rows: 24, shell: '/bin/bash', cwd: home, env: tc.sessionEnv() });
  assert.ok(tap, 'a session created with its window');
  tap.close();
  assert.equal(raw('display-message', '-p', '-t', tc.paneTarget(tapped), '#{pane_start_path}').stdout.trim(), home);
});

test('a session whose id ends in ; opens and knows its id', { skip }, async () => {
  const id = 'com.aura.terminal-0#a9;';
  await tc.newSession(id, 80, 24);
  assert.equal(raw('show-environment', '-t', tc.sessionTarget(id), 'AURA_TERM_SESSION').stdout, `AURA_TERM_SESSION=${id}\n`);
});

test('text or a key with a NUL is a 400 before tmux is called, without the text', { skip }, async () => {
  for (const send of [
    () => inputLocal(ID, { text: 'my secret\0x' }),
    () => inputLocal(ID, { text: 'my secret\0x', paste: true }),
    () => dialogOpLocal(ID, { op: 'open', text: 'my secret\0x' }),
    () => tc.sendLiteral(ID, 'my secret\0x'),
    async () => tc.mapKey('my secret\0x'),
  ]) {
    const before = readFileSync(calls, 'utf8');
    const err = await send().then(() => assert.fail('must be refused'), (e) => e);
    assert.equal(readFileSync(calls, 'utf8'), before, 'tmux was not called');
    const res = errorResponse(err);
    assert.equal(res.status, 400);
    assert.doesNotMatch(await res.text(), /secret/);
  }
});

test('open_session: a session that ended at once is no-such-session, not 0x0', { skip }, async () => {
  const { nextSessionId } = await import('../src/pty-server.ts');
  let next = nextSessionId('com.aura.terminal-0');
  while (tc.liveTmuxSessions().has(tc.tmuxName(next))) next = next.replace(/\d+$/, (n) => `${Number(n) + 1}`);
  process.env.TMUX_END = tc.tmuxName(next);
  try { await assert.rejects(openLocal(), { code: 'no-such-session', status: 404 }); } finally { delete process.env.TMUX_END; }
  const ok = await openLocal({ cols: 90, rows: 30 });
  assert.deepEqual([ok.cols, ok.rows], [90, 30]);
});
