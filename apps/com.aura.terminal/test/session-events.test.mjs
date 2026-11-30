// Session events: the generic relay (session-events.ts). The Terminal relays
// {session, source, payload} from a program in a session, never interprets it,
// and knows no product (D96). Includes the foreign-agent test (D96 T2): an
// agent the Terminal has never heard of gets exactly what any other program gets.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseEventBody, recordEvent, latestEvents, forgetSession, subscribeEvents, SOURCE_RE, MAX_SOURCES_PER_SESSION,
} from '../src/session-events.ts';
import { summarizeScreen, screenFacts } from '../src/screen-summary.ts';
import { profileFor } from '../src/tui-profiles.ts';

const S = 'com.aura.terminal-2#a3';

test('parseEventBody: a session id, a free source label, an object payload', () => {
  const ok = parseEventBody({ session: S, source: 'build-watch', payload: { any: ['thing'] } }, 9);
  assert.deepEqual(ok, { session: S, source: 'build-watch', payload: { any: ['thing'] }, at: 9 });
  assert.throws(() => parseEventBody({ session: 'x', source: 'a', payload: {} }, 0), /session/);
  for (const bad of ['', 'Upper', '-lead', 'has space', 'a/b', '<x>', 'x'.repeat(65), 7]) {
    assert.throws(() => parseEventBody({ session: S, source: bad, payload: {} }, 0), /source/, String(bad));
  }
  assert.throws(() => parseEventBody({ session: S, source: 'a', payload: [] }, 0), /payload/);
  assert.throws(() => parseEventBody({ session: S, source: 'a', payload: 'str' }, 0), /payload/);
});

test('store: relays every event as sent, keeps the latest per source, forgets an ended session', () => {
  const seen = [];
  const off = subscribeEvents((c) => seen.push(c));
  const e1 = { session: 't-1#a1', source: 'tool-a', payload: { n: 1 }, at: 1 };
  const e2 = { session: 't-1#a1', source: 'tool-a', payload: { n: 2 }, at: 2 };
  const e3 = { session: 't-1#a1', source: 'tool-b', payload: { x: true }, at: 3 };
  for (const e of [e1, e2, e3]) assert.equal(recordEvent(e), true);
  assert.deepEqual(latestEvents().filter((e) => e.session === 't-1#a1'), [e2, e3]);
  forgetSession('t-1#a1');
  forgetSession('t-1#a1');   // twice: one `ended`
  off();
  assert.deepEqual(latestEvents().filter((e) => e.session === 't-1#a1'), []);
  assert.deepEqual(seen, [e1, e2, e3, { session: 't-1#a1', ended: true }]);
});

test('store: a session relays at most MAX_SOURCES_PER_SESSION sources; a known source always updates', () => {
  const sess = 't-2#a1';
  for (let i = 0; i < MAX_SOURCES_PER_SESSION; i++) assert.equal(recordEvent({ session: sess, source: `s${i}`, payload: {}, at: i }), true);
  assert.equal(recordEvent({ session: sess, source: 'one-more', payload: {}, at: 99 }), false);
  assert.equal(recordEvent({ session: sess, source: 's0', payload: { again: 1 }, at: 100 }), true);
  forgetSession(sess);
});

// ── D96 T2: a foreign agent ─────────────────────────────────────────────────

test('foreign agent: an unknown agent\'s events are relayed exactly like any other source\'s', () => {
  const run = (source) => {
    const sess = `t-3#${source}`;
    const seen = [];
    const off = subscribeEvents((c) => { if (c.session === sess) seen.push(c); });
    const payloads = [{ hook_event_name: 'Stop' }, { type: 'agent-turn-complete' }, { state: 'thinking', deep: { a: [1, 2] } }];
    payloads.forEach((p, i) => recordEvent(parseEventBody({ session: sess, source, payload: p }, i)));
    forgetSession(sess);
    off();
    return seen.map((c) => ('ended' in c ? 'ended' : JSON.stringify(c.payload)));
  };
  const known = run('claude');
  for (const other of ['codex', 'acme-agent', 'zz9.plural-z-alpha']) assert.deepEqual(run(other), known, other);
  assert.ok(SOURCE_RE.test('acme-agent'));
});

test('foreign agent: the screen view and the screen facts never depend on which agent runs', () => {
  const screen = ['✻ Working… (esc to interrupt)', '', '> '];
  const view = (command) => summarizeScreen({ command, title: command, mode: 'normal', screen, cursor: { x: 2, y: 2 } });
  const a = view('claude'), b = view('acme-agent');
  assert.equal(a.state, b.state);
  assert.deepEqual([a.program, b.program], ['claude', 'acme-agent'], 'the program is its command name, nothing more');
  for (const cmd of ['claude', 'codex', 'gemini', 'acme-agent']) assert.equal(profileFor(cmd), null, `${cmd} has no profile`);
  assert.deepEqual(screenFacts({ screen }), { busy: true });
});

test('foreign agent: the Terminal\'s code names no agent product and writes no other program\'s configuration', () => {
  const PRODUCT = /(?<![A-Za-z0-9_])(claude|codex|anthropic|openai|gemini|copilot|opencode|openclaw)(?![A-Za-z0-9_])/i;
  const SETTINGS = /\.(claude|codex|gemini|copilot)\b|settings\.json|config\.toml/;
  const src = new URL('../src/', import.meta.url).pathname;
  const files = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (/\.(ts|mjs|astro)$/.test(n)) files.push(p); } };
  walk(src);
  const offenders = [];
  for (const f of files) {
    // Code only: comments are prose (dep-check's agent-agnostic rule baselines those).
    const code = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    if (PRODUCT.test(code) || SETTINGS.test(code)) offenders.push(f.slice(src.length));
  }
  assert.deepEqual(offenders, []);
});
