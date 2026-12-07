// D80 Option A (owner decision 2026-12-07): `aura mode developer|normal [--convert]` prints, before the request,
// what the switch back to Normal mode restarts (the shell's notices, from the real state), and names this
// Terminal session when it is one of them. The approval and fresh-auth steps that follow are unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { restartNoticeLines } from '../src/commands/systemMode.js';

const view = {
  restartScope: { complete: true, entries: [
    { instanceId: 'com.aura.terminal-278', appId: 'com.aura.terminal', kind: 'session', reason: 'developer-mounts', writable: false },
    { instanceId: 'com.aura.counter-233', appId: 'com.aura.counter', kind: 'app', reason: 'developer-mounts', writable: true },
  ] },
  notices: {
    enable: ['Returning to Normal mode later restarts…', 'Today that would be: Terminal sessions that end and restart (1): com.aura.terminal-278'],
    switchBack: ['Normal mode is recorded only…'],
    convert: ['AuraOS restarts from the release. Then these restart…', 'Apps that restart (1): com.aura.counter-233, writable checkout mount.'],
  },
};

test('the notice is the shell\'s, from the real scope; this Terminal is named when it restarts', () => {
  assert.deepEqual(restartNoticeLines(view, 'convert', 'com.aura.counter-1').slice(0, 2), view.notices.convert);
  assert.equal(restartNoticeLines(view, 'convert', 'io.other').length, 2, 'not affected: not named');
  assert.match(restartNoticeLines(view, 'convert', 'com.aura.terminal-278').at(-1)!, /This Terminal session \(com\.aura\.terminal-278\) is one of them: it ends/);
  assert.match(restartNoticeLines(view, 'enable', 'com.aura.terminal-278').at(-1)!, /returning to Normal mode ends it/);
  assert.deepEqual(restartNoticeLines(view, 'switchBack', 'com.aura.terminal-278'), view.notices.switchBack, 'a read-only session is not restarted by the switch-off');
  // D80/D57: switching off in a checkout install restarts the workloads with a writable checkout mount: named.
  assert.match(restartNoticeLines(view, 'switchBack', 'com.aura.counter-233').at(-1)!, /This Terminal session \(com\.aura\.counter-233\) is one of them/);
});

test('an unreadable scope is never "nothing restarts"', () => {
  assert.match(restartNoticeLines(null, 'convert').join(' '), /could not be read: every app and Terminal session may restart/);
});

test('the notice is printed before each switch request, never instead of the approval', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'commands', 'systemMode.ts'), 'utf8');
  const conv = src.slice(src.indexOf('async function convert('));
  assert.ok(conv.indexOf("printRestartNotice('convert')") < conv.indexOf('api.put(ROUTE'));
  const set = src.slice(src.indexOf('async function setMode('));
  assert.ok(set.indexOf('printRestartNotice(') < set.indexOf('api.put(ROUTE'));
  assert.doesNotMatch(src, /--yes|readline/, 'no second confirmation mechanism: the owner\'s approval stays the confirmation');
});
