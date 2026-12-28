/**
 * A shell starts in exactly the directory it is given, and the name of that directory runs nothing. tmux expands
 * `new-session -c` as a format: a directory called `#(command)`, for example from a cloned repository, ran the command
 * as the session user. Real tmux on its own socket, real pty-server, WebSocket and recorder.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const realTmux = spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).stdout.trim();
const skip = !realTmux && 'tmux not installed';
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tmux-dir-')));
const SOCKET = `tmux-dir-${process.pid}`;
const TAP = join(dir, 'tap');
for (const k of Object.keys(process.env)) if (k.startsWith('AURA_') || k === 'OS_API_BASE' || k === 'TMUX') delete process.env[k];
process.env.OS_API_BASE = 'http://127.0.0.1:9'; // nothing listens there
process.env.APP_INSTANCE_ID = 'com.aura.terminal-0';
process.env.AURA_TERM_TMUX_SOCKET = SOCKET;
process.env.AURA_TERM_TAP_DIR = TAP;
process.env.AURA_DATA_DIR = dir;
process.env.HOME = dir;
process.env.SHELL = '/bin/bash';
process.env.LANG = process.env.LC_ALL = 'C.UTF-8';
const HIT = process.env.HIT = join(dir, 'HIT'); // what the harmless command in a directory name touches

const tc = await import('../src/tmux-control.ts');
const { getPtyWss } = await import('../src/pty-server.ts');
const { recordCwds, savedCwd } = await import('../src/session-cwd.ts');
const { openLocal } = await import('../src/session-service.ts');
const { openFreshHeadlessSession, openHeadlessSession } = await import('../src/launch-commands.ts');

const RUN = '#(touch $HIT)';
const NAMES = [
  '#', '##', '###', '#[', '##[', '###[x]', '#{pid}', '##{pid}', '#{?1,a,b}', '#S', '##S', '#,', '#}', 'a#',
  RUN, `#${RUN}`, `##${RUN}`, `#[${RUN}`, `##[${RUN}`, `#{${RUN}}`, `a ${RUN} b`, `${RUN};`,
  '%H', '%%', '%Y#S%H', 'x;', '#;', '##;', '#[;', '#S ;', ' a b', '$HOME', '\\#S', '\\;', "it's", '\u00e4#S',
];
const raw = (...args) => spawnSync(realTmux || 'tmux', ['-L', SOCKET, ...args], { encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mk = (name) => { const d = join(dir, 'w', name); mkdirSync(d, { recursive: true }); return d; };
let n = 0;
const nextId = () => `com.aura.terminal-0#a${1000 + ++n}`;
/** The shell of `id` is in `want`, as the kernel says; tmux names its process a moment before that goes there. */
async function startsIn(id, want, what) {
  const pid = raw('display-message', '-p', '-t', tc.paneTarget(id), '#{pane_pid}').stdout.trim();
  assert.match(pid, /^\d+$/, `${id} runs`);
  for (let i = 0; i < 100 && readlinkSync(`/proc/${pid}/cwd`) !== want; i++) await sleep(20);
  assert.equal(readlinkSync(`/proc/${pid}/cwd`), want, what);
}
const nothingRan = async (what) => { await sleep(150); assert.equal(existsSync(HIT), false, `a directory name ran a command: ${what}`); };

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
/** Open a window on `id`, as the page does; the pane tap works or cannot be set up. */
async function openWindow(id, { tap }) {
  rmSync(TAP, { recursive: true, force: true });
  if (!tap) writeFileSync(TAP, 'not a directory');
  const { WebSocket } = await import('ws');
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?_aura_session=${encodeURIComponent(id)}&_aura_browser=b-${++n}`);
  await new Promise((resolve, reject) => {
    ws.on('error', reject);
    ws.on('message', (data, binary) => { if (binary && JSON.parse(new TextDecoder().decode(data)).type === 'granted') resolve(); });
  });
  for (let i = 0; i < 100 && !tc.liveTmuxSessions().has(tc.tmuxName(id)); i++) await sleep(20);
  assert.equal(existsSync(join(TAP, `${tc.tmuxName(id)}.fifo`)), tap, 'the tap is as this test needs it');
}

test('a session that comes back in its recorded directory, without the pane tap', { skip }, async () => {
  const id = nextId();
  const d = mk(`repo/${RUN}`);
  await tc.newSession(id, 80, 24);
  await tc.sendLiteral(id, `cd '${d}'`);
  await tc.sendKeys(id, ['Enter']);
  for (let i = 0; i < 100 && savedCwd(id) !== d; i++) { await sleep(50); recordCwds([id]); }
  assert.equal(savedCwd(id), d, 'the recorder has it');
  await endServer(); // the container ended
  await openWindow(id, { tap: false });
  await nothingRan(RUN);
  await startsIn(id, d);
});

test('every saved directory name is taken literally', { skip }, async () => {
  const saved = Object.fromEntries(NAMES.map((name) => [nextId(), mk(name)]));
  writeFileSync(join(dir, 'session-cwd.json'), JSON.stringify(saved));
  for (const [id, d] of Object.entries(saved)) {
    await openWindow(id, { tap: false });
    await startsIn(id, d);
  }
  await nothingRan('saved');
});

test('every way to a new shell in the home directory takes its name literally', { skip }, async () => {
  const ways = {
    newSession: async () => { const id = nextId(); await tc.newSession(id, 80, 24); return id; },
    open_session: async () => (await openLocal()).id,
    'background launch': () => openFreshHeadlessSession(nextId()),
    openHeadlessSession: async () => { const id = nextId(); await openHeadlessSession(id); return id; },
    'a window with the tap': async () => { const id = nextId(); await openWindow(id, { tap: true }); return id; },
  };
  try {
    for (const name of [RUN, `##[${RUN};`, '#S', '###{pid} %H;']) {
      process.env.HOME = mk(name);
      for (const [way, open] of Object.entries(ways)) {
        const id = await open();
        await nothingRan(way);
        await startsIn(id, process.env.HOME, way);
      }
    }
  } finally { process.env.HOME = dir; }
});

test('source: every -c for tmux goes through tmuxDir', () => {
  const root = new URL('../src/', import.meta.url);
  const bad = [];
  let seen = 0;
  for (const f of readdirSync(root, { recursive: true }).filter((x) => /\.(ts|astro|mjs)$/.test(x))) {
    const text = readFileSync(new URL(f, root), 'utf8');
    for (const m of text.matchAll(/(['"])-[A-Za-z]*c\1|['"`]-c\$\{/g)) {
      if (/['"]\/bin\/sh['"],\s*\[?$/.test(text.slice(0, m.index))) continue; // sh -c
      seen++;
      if (!/^,\s*tmuxDir\(/.test(text.slice(m.index + m[0].length))) bad.push(`${f}:${text.slice(0, m.index).split('\n').length}`);
    }
  }
  assert.ok(seen >= 3, `found only ${seen}: this check no longer sees the directories`);
  assert.deepEqual(bad, [], 'tmux runs #(command) in a -c value');
});
