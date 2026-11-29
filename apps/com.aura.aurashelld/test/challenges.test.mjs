// Stop/kill confirmation codes: single use, bound to instance + mode + caller, expire.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { issueChallenge, verifyChallenge, CHALLENGE_TTL_MS, _resetForTests } = await import('../src/challenges.ts');

const OWNER = 'instance:com.aura.terminal-1|owner||';

beforeEach(() => _resetForTests());

test('a code verifies once, for the instance and mode it was issued for', () => {
  const code = issueChallenge('com.aura.terminal-2', 'stop', OWNER);
  assert.match(code, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.deepEqual(verifyChallenge(code, 'com.aura.terminal-2', 'stop', OWNER), { ok: true });
  assert.deepEqual(verifyChallenge(code, 'com.aura.terminal-2', 'stop', OWNER), { ok: false, reason: 'unknown' });
});

test('a stop code cannot kill, and a code for one instance cannot touch another', () => {
  const code = issueChallenge('com.aura.terminal-2', 'stop', OWNER);
  assert.deepEqual(verifyChallenge(code, 'com.aura.terminal-2', 'kill', OWNER), { ok: false, reason: 'mismatch' });
  assert.deepEqual(verifyChallenge(code, 'com.aura.notepad-1', 'stop', OWNER), { ok: false, reason: 'mismatch' });
  assert.deepEqual(verifyChallenge(code, 'com.aura.terminal-2', 'stop', OWNER), { ok: true }, 'a mismatch does not consume it');
});

test('codes expire after the TTL and are case-insensitive on the way in', () => {
  const t0 = 1_000_000;
  const code = issueChallenge('x', 'kill', OWNER, t0);
  assert.deepEqual(verifyChallenge(code.toLowerCase(), 'x', 'kill', OWNER, t0 + 1000), { ok: true });
  const code2 = issueChallenge('x', 'kill', OWNER, t0);
  assert.deepEqual(verifyChallenge(code2, 'x', 'kill', OWNER, t0 + CHALLENGE_TTL_MS + 1), { ok: false, reason: 'expired' });
});

test('D112: a code is bound to its caller; another caller can neither answer nor consume it', () => {
  const code = issueChallenge('com.aura.terminal-2', 'stop', OWNER);
  const delegated = 'instance:io.x.consumer-1|owner|io.x.consumer|io.x.consumer-1';
  assert.deepEqual(verifyChallenge(code, 'com.aura.terminal-2', 'stop', delegated), { ok: false, reason: 'unknown' });
  assert.deepEqual(verifyChallenge(code, 'com.aura.terminal-2', 'stop', 'none'), { ok: false, reason: 'unknown' });
  assert.deepEqual(verifyChallenge(code, 'com.aura.terminal-2', 'stop', OWNER), { ok: true }, 'the issuing caller still can');
});
