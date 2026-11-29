// D116 WP0: every runtime mounts a home at the Home Resolver's `logicalPath`
// (no runner-side constant), and refuses a path it must not mount at.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { containerHomeEnv, containerHomeMount, prootHomeBind, HomeMountError } from '../dist/runtimes/spawn/homeArgs.js';
import { APP_HOME_PATH, LOGICAL_HOME_PATH, isMountableHomePath } from '../dist/homes/types.js';
import { SHARED_HOME_PATH } from '../dist/app-manager/tool-provision.js';

const home = (logicalPath) => ({
  kind: 'private', hostPath: '/data/aura/home/u1', volumeSubpath: 'aura/home/u1', logicalPath, uid: 100000, gid: 100000, mode: 0o700,
});

test('the App Home path is one constant; the runners take the target from the resolved home', () => {
  assert.equal(APP_HOME_PATH, '/home/aura');
  assert.equal(SHARED_HOME_PATH, APP_HOME_PATH);
  assert.equal(LOGICAL_HOME_PATH, APP_HOME_PATH);
  const h = home('/home/lukas');
  assert.deepEqual(containerHomeMount({ appDataVolume: 'vol', home: h }),
    ['--mount', 'type=volume,source=vol,target=/home/lukas,volume-subpath=aura/home/u1']);
  assert.deepEqual(containerHomeEnv(h), ['-e', 'HOME=/home/lukas']);
  assert.equal(prootHomeBind({ home: h }), '--bind=/data/aura/home/u1:/home/lukas');
});

test('a home path outside /home/<one segment> is refused by every runner (fail closed)', () => {
  for (const p of ['/etc', '/home', '/home/', '/home/a/b', '/home/../etc', '/home/.x', '/home/A', 'home/x', '/home/x\n', '', null, undefined, 7]) {
    assert.equal(isMountableHomePath(p), false, String(p));
    const h = home(p);
    assert.throws(() => containerHomeMount({ appDataVolume: 'vol', home: h }), HomeMountError, String(p));
    assert.throws(() => containerHomeEnv(h), HomeMountError, String(p));
    assert.throws(() => prootHomeBind({ home: h }), HomeMountError, String(p));
  }
  for (const p of ['/home/aura', '/home/lukas', '/home/anna-b', '/home/_x1']) assert.equal(isMountableHomePath(p), true, p);
});

test('no resolved home: no mount, no HOME (no shared-home fallback)', () => {
  assert.throws(() => containerHomeEnv(undefined), HomeMountError);
  assert.throws(() => containerHomeMount({ appDataVolume: 'vol', home: undefined }), HomeMountError);
});
