/**
 * Every tmux command reaches exactly the session it names. tmux takes a bare `-t name` as a prefix when no session has
 * that name, so with #a1 gone it means #a10: closing #a1 (two kills when a window shows it) ended #a10 too.
 * Also here: a failed tmux command never puts its command line (hook token, typed text) into the error.
 * Real tmux on its own socket, real pty-server and WebSockets.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { register } from 'node:module';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const realTmux = spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).stdout.trim();
const skip = !realTmux && 'tmux not installed';
const dir = mkdtempSync(join(tmpdir(), 'tmux-targets-'));
const SOCKET = `tmux-targets-${process.pid}`;
for (const k of Object.keys(process.env)) if (k.startsWith('AURA_') || k === 'OS_API_BASE') delete process.env[k]; // nothing of the Terminal it may run in
process.env.OS_API_BASE = 'http://127.0.0.1:9'; // nothing listens there
process.env.APP_INSTANCE_ID = 'com.aura.terminal-0';
process.env.AURA_TERM_TMUX_SOCKET = SOCKET;
process.env.AURA_DATA_DIR = dir;
process.env.HOME = dir;
process.env.SHELL = '/bin/bash';
process.env.LANG = process.env.LC_ALL = 'C.UTF-8';
delete process.env.TMUX;
// The app's tmux. TMUX_HANG / TMUX_SILENT=<command>: that one hangs / fails without a word.
// TMUX_GONE=<command>=<session>: that session ends just before the command.
writeFileSync(join(dir, 'tmux'), `#!/bin/sh
for a in "$@"; do
  [ -n "$TMUX_HANG" ] && [ "$a" = "$TMUX_HANG" ] && exec sleep 60
  [ -n "$TMUX_SILENT" ] && [ "$a" = "$TMUX_SILENT" ] && exit 1
  [ -n "$TMUX_GONE" ] && [ "$a" = "\${TMUX_GONE%%=*}" ] && ${realTmux} -L ${SOCKET} kill-session -t "=\${TMUX_GONE#*=}"
done
exec ${realTmux} "$@"
`);
chmodSync(join(dir, 'tmux'), 0o755);
if (realTmux) process.env.AURA_TERM_TMUX_BIN = join(dir, 'tmux');
// The route modules import without a file extension, as Astro allows.
register(`data:text/javascript,${encodeURIComponent(`export async function resolve(s, c, next) {
  try { return await next(s, c); } catch (e) { if (s.startsWith('.')) return next(s + '.ts', c); throw e; }
}`)}`);

const tc = await import('../src/tmux-control.ts');
const { getPtyWss, killSession } = await import('../src/pty-server.ts');
const { paneRepaint, tmuxHasSession } = await import('../src/pane-tap.ts');
const { recordCwds, savedCwd } = await import('../src/session-cwd.ts');
const { waitForShellReady } = await import('../src/launch-commands.ts');
const { hookToken } = await import('../src/hook-token.ts');

const raw = (...args) => spawnSync(realTmux || 'tmux', ['-L', SOCKET, ...args], { encoding: 'utf8' });
const S = (n) => `com.aura.terminal-0#a${n}`;
const alive = () => [...tc.liveTmuxSessions()].map((n) => n.replace(/^.*_/, '')).sort();
const server = http.createServer();
server.on('upgrade', (req, socket, head) => getPtyWss().handleUpgrade(req, socket, head, (ws) => getPtyWss().emit('connection', ws, req)));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
after(async () => {
  if (realTmux) await endServer();
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** End the tmux server and wait until it is gone: kill-server returns earlier, and a session opened meanwhile fails. */
async function endServer() {
  const pid = raw('display-message', '-p', '#{pid}').stdout.trim();
  raw('kill-server');
  const running = () => { try { return !/^\d+ \(.*\) [ZX]/.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
  for (let i = 0; pid && running(); i++) { assert.ok(i < 500, 'the tmux server ends'); await new Promise((r) => setTimeout(r, 10)); }
}

/** #a1, #a2 and #a10 run, and a window shows #a1. */
async function threeSessionsOneWindow() {
  await endServer();
  for (const n of [10, 2, 1]) await tc.newSession(S(n), 80, 24);
  const { WebSocket } = await import('ws');
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?_aura_session=${encodeURIComponent(S(1))}&_aura_browser=b-${Math.random()}`);
  await new Promise((resolve, reject) => {
    ws.on('error', reject);
    ws.on('message', (data, binary) => { if (binary && JSON.parse(new TextDecoder().decode(data)).type === 'granted') resolve(); });
  });
  // Granted comes before the window's tmux client is attached; a kill in between lets that client create #a1 again.
  for (let i = 0; !raw('list-clients', '-t', tc.sessionTarget(S(1))).stdout; i++) { assert.ok(i < 500, 'the window attaches'); await new Promise((r) => setTimeout(r, 10)); }
  assert.deepEqual(alive(), ['a1', 'a10', 'a2']);
}

test('closing #a1, shown in a window, leaves #a10 alone: killSession', { skip }, async () => {
  await threeSessionsOneWindow();
  assert.equal(killSession(S(1)), true);
  assert.deepEqual(alive(), ['a10', 'a2']);
  assert.equal(killSession(S(1)), false, 'closing it again closes nothing');
  assert.deepEqual(alive(), ['a10', 'a2']);
});

test('closing #a1, shown in a window, leaves #a10 alone: DELETE /api/sessions', { skip }, async () => {
  const { DELETE } = await import('../src/pages/api/sessions.ts');
  const close = async () => (await DELETE({ request: new Request(`http://x/api/sessions?id=${encodeURIComponent(S(1))}`, { method: 'DELETE' }) })).json();
  await threeSessionsOneWindow();
  assert.deepEqual(await close(), { id: S(1), killed: true });
  assert.deepEqual(alive(), ['a10', 'a2']);
  assert.deepEqual(await close(), { id: S(1), killed: false });
  assert.deepEqual(alive(), ['a10', 'a2']);
});

test('closing #a1, shown in a window, leaves #a10 alone: kill_session', { skip }, async () => {
  const { buildTerminalServer } = await import('../src/mcp/terminal.ts');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await buildTerminalServer().connect(serverT);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientT);
  await threeSessionsOneWindow();
  const res = await client.callTool({ name: 'kill_session', arguments: { target: '0a1', confirm: true, force: true } });
  assert.equal(res.structuredContent?.killed, true, JSON.stringify(res));
  assert.deepEqual(alive(), ['a10', 'a2']);
  await client.close();
});

test('with #a1 gone, nothing meant for it reads, types into or resizes #a10', { skip }, async () => {
  await endServer();
  await tc.newSession(S(10), 100, 30);
  assert.ok(await waitForShellReady(S(10)));
  await tc.sendLiteral(S(10), 'echo ONLY_IN_TEN');
  for (let i = 0; i < 50 && !(await tc.captureScreen(S(10))).join().includes('ONLY_IN_TEN'); i++) await new Promise((r) => setTimeout(r, 100));
  const before = await tc.snapshot(S(10));
  assert.ok(before.lines.join().includes('ONLY_IN_TEN'));

  const gone = { code: 'no-such-session' };
  await assert.rejects(tc.sendLiteral(S(1), 'WRONG'), gone);
  await assert.rejects(tc.sendKeys(S(1), ['X']), gone);
  await assert.rejects(tc.pasteText(S(1), 'WRONG'), gone);
  await assert.rejects(tc.captureScreen(S(1)), gone);
  await assert.rejects(tc.captureScrollback(S(1), 5, 5), gone);
  await assert.rejects(tc.snapshot(S(1)), gone);
  assert.equal((await tc.paneState(S(1))).cols, 0, 'display-message answers empty for a missing session');
  assert.equal((await tc.respawnIfDead(S(1))).respawned, false);
  assert.equal(tmuxHasSession(S(1)), false);
  assert.equal(paneRepaint(S(1), true), '');
  recordCwds([S(1)]);
  assert.equal(savedCwd(S(1)) ?? null, null, 'the directory of #a10 is not recorded for #a1');

  // #a1 opens and ends before its size is set.
  process.env.TMUX_GONE = `resize-window=${tc.tmuxName(S(1))}`;
  try { await tc.newSession(S(1), 133, 44); } finally { delete process.env.TMUX_GONE; }
  assert.deepEqual(alive(), ['a10']);
  const now = await tc.snapshot(S(10));
  assert.deepEqual([now.state.cols, now.state.rows, now.lines], [100, 30, before.lines]);
});

test('a tmux command that hangs or fails silently is named, its command line is not', { skip }, async () => {
  const message = async (promise) => { try { await promise; } catch (e) { return `${e.message}`; } return assert.fail('must fail'); };
  process.env.TMUX_HANG = 'new-session';
  try {
    const m = await message(tc.newSession(S(5), 80, 24));
    assert.ok(!m.includes(hookToken(S(5))), 'no hook token');
    assert.equal(m, 'tmux new-session failed: timed out after 5000 ms');
  } finally { delete process.env.TMUX_HANG; }
  process.env.TMUX_SILENT = 'send-keys';
  try { assert.equal(await message(tc.sendLiteral(S(10), 'typed secret')), 'tmux send-keys failed: exit status 1'); } finally { delete process.env.TMUX_SILENT; }
});

test('source: every -t goes through sessionTarget or paneTarget', () => {
  const root = new URL('../src/', import.meta.url);
  const bad = [];
  let seen = 0;
  for (const f of readdirSync(root, { recursive: true }).filter((n) => /\.(ts|astro|mjs)$/.test(n))) {
    const text = readFileSync(new URL(f, root), 'utf8');
    for (const m of text.matchAll(/(['"`])-[A-Za-z]?t\1|`-[A-Za-z]?t\$\{|=\$\{tmuxName\(/g)) {
      seen++;
      const rest = text.slice(m.index + m[0].length);
      const own = m[0].startsWith('=') && /export const (session|pane)Target = [^\n]*$/.test(text.slice(0, m.index));
      if (!own && !/^,\s*(session|pane)Target\(/.test(rest)) bad.push(`${f}:${text.slice(0, m.index).split('\n').length}`);
    }
  }
  assert.ok(seen >= 15, `found only ${seen}: this check no longer sees the targets`);
  assert.deepEqual(bad, [], 'a bare tmux target also matches a longer session name');
});
