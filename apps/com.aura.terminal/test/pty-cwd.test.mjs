// Under the session launcher (T2) the PTY server is the service uid, which
// can't enter the user's private home: node-pty's chdir before exec failed
// ("chdir(2) failed: Permission denied") and every window attach to a new
// Terminal flapped. The PTY then starts in `/`; tmux `-c` carries the home.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ptyCwd } from '../src/tmux-control.ts';

const launcher = { AURA_TERM_LAUNCH: '/usr/local/libexec/aura-term-launch', AURA_SESSION_UID: '1000' };

test('under the launcher (service uid != session uid) the PTY starts in /', () => {
  assert.equal(ptyCwd('/home/aura', launcher, 990), '/');
});

test('without the launcher, or as the session user itself, the PTY starts in the session dir', () => {
  assert.equal(ptyCwd('/home/aura', {}, 990), '/home/aura');
  assert.equal(ptyCwd('/home/aura', launcher, 1000), '/home/aura');
  assert.equal(ptyCwd('/home/aura', { AURA_SESSION_UID: '1000' }, 0), '/home/aura');
});
