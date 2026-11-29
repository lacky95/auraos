// `GET /api/terminal/sessions/transcript`: the raw Claude Code transcript of a
// listed session's agent, found by the shell in the owner's home, for an app
// holding terminal.sessions.list AND terminal.agent.transcript.read. Over fake
// grants, a fake Terminal list and a real temp home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  TRANSCRIPT_MAX_BYTES, TRANSCRIPT_READS_PER_MINUTE, candidateDirs, createTranscriptRoute, projectDirName,
  type SessionAgent, type TranscriptAudit,
} from '../src/lib/terminalTranscript.ts';
import { createTerminalAccess, terminalSessionInstance } from '../server/terminal-embed.mjs';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';

const TERMINAL = 'com.aura.terminal';
const TX = 'io.lakner.terminalx';
const SESSION = 'com.aura.terminal-2#a3';
const AID = '0b7e6a1c-1111-4222-8333-944455556666';
const TERM_HOME = '/home/aura';

function home() {
  const dir = mkdtempSync(join(tmpdir(), 'aura-transcript-'));
  mkdirSync(join(dir, '.claude', 'projects'), { recursive: true });
  return dir;
}
const projects = (h: string) => join(h, '.claude', 'projects');
function put(h: string, dir: string, name: string, text: string) {
  mkdirSync(join(projects(h), dir), { recursive: true });
  writeFileSync(join(projects(h), dir, name), text);
}

function route(opts: {
  home: string; agent?: SessionAgent | null; grants?: Record<string, string[]>; listed?: boolean; now?: () => number;
  owns?: boolean; homes?: Record<string, string | null>;
}) {
  const grants = opts.grants ?? { [TX]: ['terminal.sessions.list', 'terminal.agent.transcript.read'] };
  const access = createTerminalAccess({
    systemCopy: async (appId: string) => appId === TERMINAL,
    authorize: async (appId: string, permission: string) => (grants[appId] ?? []).includes(permission),
    sessionGrant: async () => null,
    sessionLife: async () => null,
  });
  const audits: TranscriptAudit[] = [];
  const agent = 'agent' in opts ? opts.agent! : { source: 'claude', agentSessionId: AID, cwd: '/home/aura/work', transcriptPath: null };
  const handle = createTranscriptRoute({
    caller: async (request) => {
      const who = request.headers.get('x-test-app');
      return who === 'invalid' ? 'invalid' : who ? { app: { appId: who }, key: `app:${who}` } : { app: null, key: 'operator' };
    },
    isSystemTerminal: access.isSystemTerminal,
    mayReadTranscripts: access.mayReadTranscripts,
    sessionInstance: (id) => terminalSessionInstance(id) ?? null,
    sessions: async (instanceId) => (instanceId !== 'com.aura.terminal-2' ? null
      : opts.listed === false ? [{ id: 'com.aura.terminal-2#a1', agent }] : [{ id: SESSION, agent }]),
    // R1: the instance's own home (its user's Private Home), by instance; another user's Terminal is not the caller's.
    homeOf: async (instanceId) => (opts.homes ? opts.homes[instanceId] ?? null : opts.home),
    owns: async () => opts.owns !== false,
    terminalHome: TERM_HOME,
    audit: async (e) => { audits.push(e); },
    now: opts.now,
  });
  const call = async (app: string | null, q: Record<string, string> = {}, id: string | null = SESSION) => {
    const p = new URLSearchParams({ ...(id === null ? {} : { id }), ...q });
    const res = await handle(new Request(`http://shell/api/terminal/sessions/transcript?${p}`, { headers: app ? { 'x-test-app': app } : {} }));
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { call, audits };
}

test('reads whole lines from the cwd-named project dir, in chunks, and audits bytes not content', async () => {
  const h = home();
  try {
    const lines = ['{"type":"user","text":"hunter2"}\n', '{"type":"assistant","text":"ä😀"}\n', '{"partial":'];
    put(h, projectDirName('/home/aura/work'), `${AID}.jsonl`, lines.join(''));
    const r = route({ home: h });
    const a = await r.call(TX);
    assert.equal(a.status, 200);
    const whole = Buffer.byteLength(lines[0]! + lines[1]!);
    assert.deepEqual(a.body, {
      agentSessionId: AID, source: 'claude', size: whole + Buffer.byteLength(lines[2]!), offset: 0, nextOffset: whole, text: lines[0]! + lines[1]!,
    });
    // A small max: only the first whole line.
    const b = await r.call(TX, { max: String(Buffer.byteLength(lines[0]!) + 5) });
    assert.equal(b.body.text, lines[0]);
    // Continue from nextOffset: the partial last line waits.
    const c = await r.call(TX, { offset: String(whole) });
    assert.deepEqual([c.body.text, c.body.nextOffset], ['', whole]);
    appendFileSync(join(projects(h), projectDirName('/home/aura/work'), `${AID}.jsonl`), '"x"}\n');
    const d = await r.call(TX, { offset: String(whole) });
    assert.equal(d.body.text, '{"partial":"x"}\n');
    assert.equal(r.audits.length, 1, 'polling is coalesced: one entry a minute per caller and agent session');
    assert.deepEqual(r.audits[0], { caller: 'app:io.lakner.terminalx', app: TX, session: SESSION, agentSessionId: AID, reads: 1, bytes: whole });
    assert.ok(!JSON.stringify(r.audits).includes('hunter2'));
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('audit entries carry what was read since the last one, once a minute', async () => {
  const h = home();
  try {
    put(h, projectDirName('/home/aura/work'), `${AID}.jsonl`, 'a\nb\n');
    let t = 0;
    const r = route({ home: h, now: () => t });
    await r.call(TX); await r.call(TX); await r.call(TX);
    t = 61_000;
    await r.call(TX);
    assert.deepEqual(r.audits.map((e) => [e.reads, e.bytes]), [[1, 4], [3, 12]]);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('prefers the hook\'s transcriptPath, mapped from the Terminal home; falls back to the cwd, then to a search', async () => {
  const h = home();
  try {
    put(h, '-launch-dir', `${AID}.jsonl`, 'from transcriptPath\n');
    put(h, projectDirName('/home/aura/work'), `${AID}.jsonl`, 'from cwd\n');
    put(h, '-zzz-elsewhere', `${AID}.jsonl`, 'from search\n');
    const tp = `${TERM_HOME}/.claude/projects/-launch-dir/${AID}.jsonl`;
    assert.equal((await route({ home: h, agent: { source: 'claude', agentSessionId: AID, cwd: '/home/aura/work', transcriptPath: tp } }).call(TX)).body.text, 'from transcriptPath\n');
    assert.equal((await route({ home: h }).call(TX)).body.text, 'from cwd\n');
    assert.equal((await route({ home: h, agent: { source: 'claude', agentSessionId: AID, cwd: '/somewhere/else' } }).call(TX)).body.text, 'from cwd\n',
      'the search takes the first dir (sorted) that has the file');
    rmSync(join(projects(h), '-launch-dir'), { recursive: true });
    rmSync(join(projects(h), projectDirName('/home/aura/work')), { recursive: true });
    assert.equal((await route({ home: h, agent: { source: 'claude', agentSessionId: AID, cwd: '/home/aura/work', transcriptPath: tp } }).call(TX)).body.text, 'from search\n',
      'a stale transcriptPath and cwd fall back to the search');
    assert.equal((await route({ home: h, agent: { source: 'claude', agentSessionId: AID, cwd: '/nowhere' } }).call(TX)).body.text, 'from search\n');
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('a transcriptPath that names another file, another id, or a path outside the projects dir is ignored', () => {
  const root = `${TERM_HOME}/.claude/projects`;
  const bad = [
    `${root}/-d/other-session-0000.jsonl`, `${root}/../../.ssh/${AID}.jsonl`, `${root}/a/b/${AID}.jsonl`,
    `/etc/${AID}.jsonl`, `${root}/../${AID}.jsonl`, `${root}/./${AID}.jsonl`, `/home/aura2/.claude/projects/-d/${AID}.jsonl`, 42,
  ];
  for (const tp of bad) assert.deepEqual(candidateDirs({ transcriptPath: tp }, AID, TERM_HOME), [], String(tp));
  assert.deepEqual(candidateDirs({ transcriptPath: `${root}/-d/${AID}.jsonl`, cwd: '/a/b' }, AID, TERM_HOME), ['-d', '-a-b']);
});

test('path traversal and links: a planted symlink never leads out of the projects dir', async () => {
  const h = home();
  const outside = mkdtempSync(join(tmpdir(), 'aura-outside-'));
  try {
    writeFileSync(join(outside, `${AID}.jsonl`), 'SECRET\n');
    writeFileSync(join(outside, 'secret'), 'SECRET\n');
    // 1. the file is a link
    mkdirSync(join(projects(h), projectDirName('/home/aura/work')));
    symlinkSync(join(outside, 'secret'), join(projects(h), projectDirName('/home/aura/work'), `${AID}.jsonl`));
    // 2. a project dir is a link
    symlinkSync(outside, join(projects(h), '-linked-dir'));
    const tp = `${TERM_HOME}/.claude/projects/-linked-dir/${AID}.jsonl`;
    for (const agent of [
      { source: 'claude', agentSessionId: AID, cwd: '/home/aura/work' },
      { source: 'claude', agentSessionId: AID, cwd: '/x', transcriptPath: tp },
      { source: 'claude', agentSessionId: AID, cwd: '/../../etc' },
    ]) {
      const res = await route({ home: h, agent }).call(TX);
      assert.deepEqual([res.status, res.body.error], [404, 'no-transcript'], JSON.stringify(agent));
    }
    // 3. a FIFO in place of the file (would block a read)
    rmSync(join(projects(h), projectDirName('/home/aura/work')), { recursive: true });
    mkdirSync(join(projects(h), projectDirName('/home/aura/work')));
    spawnSync('mkfifo', [join(projects(h), projectDirName('/home/aura/work'), `${AID}.jsonl`)]);
    if (existsSync(join(projects(h), projectDirName('/home/aura/work'), `${AID}.jsonl`))) {
      assert.equal((await route({ home: h }).call(TX)).status, 404, 'a FIFO is not read');
    }
  } finally { rmSync(h, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test('a .claude or projects dir that is a link is refused outright', async () => {
  for (const which of ['.claude', 'projects']) {
    const h = mkdtempSync(join(tmpdir(), 'aura-transcript-'));
    const outside = mkdtempSync(join(tmpdir(), 'aura-outside-'));
    try {
      mkdirSync(join(outside, 'projects', '-home-aura-work'), { recursive: true });
      writeFileSync(join(outside, 'projects', '-home-aura-work', `${AID}.jsonl`), 'SECRET\n');
      if (which === '.claude') symlinkSync(outside, join(h, '.claude'));
      else { mkdirSync(join(h, '.claude')); symlinkSync(join(outside, 'projects'), join(h, '.claude', 'projects')); }
      const res = await route({ home: h }).call(TX);
      assert.deepEqual([res.status, res.body.error], [404, 'no-transcript'], which);
    } finally { rmSync(h, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
  }
});

test('a rewritten file (shorter than offset) is read again from 0 with reset', async () => {
  const h = home();
  try {
    put(h, projectDirName('/home/aura/work'), `${AID}.jsonl`, 'new\n');
    const res = await route({ home: h }).call(TX, { offset: '500' });
    assert.equal(res.status, 200);
    assert.deepEqual([res.body.offset, res.body.nextOffset, res.body.text, res.body.reset], [0, 4, 'new\n', true]);
    const same = await route({ home: h }).call(TX, { offset: '4' });
    assert.deepEqual([same.body.text, same.body.reset], ['', undefined], 'offset == size is not a rewrite');
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('a line longer than max is skipped, never stalls the reader', async () => {
  const h = home();
  try {
    put(h, projectDirName('/home/aura/work'), `${AID}.jsonl`, `${'x'.repeat(100)}\nnext\n`);
    const res = await route({ home: h }).call(TX, { max: '10' });
    assert.deepEqual([res.body.text, res.body.nextOffset, res.body.skipped], ['', 101, 101]);
    const after = await route({ home: h }).call(TX, { offset: '101', max: '10' });
    assert.equal(after.body.text, 'next\n');
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('404 no-transcript: no agent, a Codex agent, a bad agent session id, no file', async () => {
  const h = home();
  try {
    put(h, '-home-aura-work', `${AID}.jsonl`, 'x\n');
    for (const agent of [
      null,
      { source: 'codex', agentSessionId: AID, cwd: '/home/aura/work' },
      { source: 'claude', agentSessionId: null, cwd: '/home/aura/work' },
      { source: 'claude', agentSessionId: '../../etc/passwd', cwd: '/home/aura/work' },
      { source: 'claude', agentSessionId: 'short', cwd: '/home/aura/work' },
      { source: 'claude', agentSessionId: 'a'.repeat(65), cwd: '/home/aura/work' },
      { source: 'claude', agentSessionId: 'ffffffff-0000-0000-0000-000000000000', cwd: '/home/aura/work' },
    ] as Array<SessionAgent | null>) {
      const res = await route({ home: h, agent }).call(TX);
      assert.deepEqual([res.status, res.body], [404, { error: 'no-transcript' }], JSON.stringify(agent));
    }
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('403 without the transcript grant or the list grant, with a hint; 401 for a bad caller; nothing read', async () => {
  const h = home();
  try {
    put(h, '-home-aura-work', `${AID}.jsonl`, 'x\n');
    for (const grants of [{ [TX]: ['terminal.sessions.list'] }, { [TX]: ['terminal.agent.transcript.read'] }, { [TX]: ['terminal.sessions.list', 'terminal.screen.read', 'terminal.sessions.input'] }]) {
      const r = route({ home: h, grants });
      const res = await r.call(TX);
      assert.deepEqual([res.status, res.body.error], [403, 'not-granted'], JSON.stringify(grants));
      assert.match(String(res.body.hint), /aura grant notif-perms io\.lakner\.terminalx terminal\.sessions\.list terminal\.agent\.transcript\.read/);
      assert.equal(r.audits.length, 0);
    }
    assert.equal((await route({ home: h }).call('io.example.counter')).status, 403);
    assert.equal((await route({ home: h }).call('invalid')).status, 401);
    // The System Terminal and callers without an app identity: left to the manifest rule.
    assert.equal((await route({ home: h, grants: {} }).call(TERMINAL)).status, 200);
    assert.equal((await route({ home: h, grants: {} }).call(null)).status, 200);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('wrong or unlisted session, stopped instance, bad id and bad range', async () => {
  const h = home();
  try {
    put(h, '-home-aura-work', `${AID}.jsonl`, 'x\n');
    const unlisted = await route({ home: h, listed: false }).call(TX);
    assert.deepEqual([unlisted.status, unlisted.body.error], [404, 'unknown-session']);
    assert.equal((await route({ home: h }).call(TX, {}, 'com.aura.terminal-2#a9')).body.error, 'unknown-session', 'another session of the same instance');
    assert.equal((await route({ home: h }).call(TX, {}, 'com.aura.terminal-7#a1')).body.error, 'instance-not-running');
    for (const bad of [null, 'io.evil.app-1#a1', 'com.aura.terminal-2']) assert.equal((await route({ home: h }).call(TX, {}, bad)).status, 400, String(bad));
    for (const q of [{ offset: '-1' }, { offset: 'abc' }, { max: '0' }, { max: String(TRANSCRIPT_MAX_BYTES + 1) }, { offset: '1e3' }] as Array<Record<string, string>>) {
      const res = await route({ home: h }).call(TX, q);
      assert.deepEqual([res.status, res.body.error], [400, 'bad-range'], JSON.stringify(q));
    }
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('rate-limited per caller; the manifest rule needs both grants in every mode', async () => {
  const h = home();
  try {
    put(h, '-home-aura-work', `${AID}.jsonl`, 'x\n');
    let t = 1_000;
    const r = route({ home: h, now: () => t });
    for (let i = 0; i < TRANSCRIPT_READS_PER_MINUTE; i++) assert.equal((await r.call(TX)).status, 200);
    assert.deepEqual([(await r.call(TX)).status], [429]);
    t += 60_000;
    assert.equal((await r.call(TX)).status, 200);
    const rule = ROUTE_ACCESS_MANIFEST.routes['/api/terminal/sessions/transcript']?.methods?.GET;
    assert.ok(rule);
    assert.deepEqual([...rule.allow], ['app-permission', 'owner']);
    assert.deepEqual([...(rule.permissions ?? [])], ['terminal.sessions.list', 'terminal.agent.transcript.read']);
    assert.equal(rule.guard, 'rule');
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test('R1 D69: another user\'s Terminal is not the caller\'s (404 as not running), and an unresolved home reads nothing', async () => {
  const h = home();
  try {
    put(h, projectDirName('/home/aura/work'), `${AID}.jsonl`, '{"type":"user"}\n');
    assert.deepEqual([(await route({ home: h, owns: false }).call(TX)).status, (await route({ home: h, owns: false }).call(TX)).body.error], [404, 'instance-not-running']);
    const r = await route({ home: h, homes: { 'com.aura.terminal-2': null } }).call(TX);
    assert.deepEqual([r.status, r.body.error], [404, 'no-transcript'], 'no home resolved for that instance: fail closed');
    const ok = await route({ home: '/nonexistent', homes: { 'com.aura.terminal-2': h } }).call(TX);
    assert.equal(ok.status, 200, 'the transcript comes from that instance\'s own home');
  } finally { rmSync(h, { recursive: true, force: true }); }
});
