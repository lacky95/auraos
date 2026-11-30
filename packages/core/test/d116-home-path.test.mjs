// D116 WP0: every runtime mounts a home at the Home Resolver's `logicalPath`
// (no runner-side constant), and refuses a path it must not mount at.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { containerHomeEnv, containerHomeMount, prootHomeBind, HomeMountError } from '../dist/runtimes/spawn/homeArgs.js';
import { APP_HOME_PATH, isMountableHomePath } from '../dist/homes/types.js';
import { SHARED_HOME_PATH } from '../dist/builds/tool-provision.js';

const home = (logicalPath) => ({
  kind: 'private', hostPath: '/data/aura/home/u1', volumeSubpath: 'aura/home/u1', logicalPath, uid: 100000, gid: 100000, mode: 0o700,
});

test('the App Home path is one constant; the runners take the target from the resolved home', () => {
  assert.equal(APP_HOME_PATH, '/home/aura');
  assert.equal(SHARED_HOME_PATH, APP_HOME_PATH);
  const h = home('/home/lukas');
  assert.deepEqual(containerHomeMount({ appDataVolume: 'vol', home: h }),
    ['--mount', 'type=tmpfs,destination=/home,tmpfs-mode=0755,tmpfs-size=1m', '--mount', 'type=volume,source=vol,target=/home/lukas,volume-subpath=aura/home/u1'],
    'a person\'s home: an empty /home under it (D116 Q5), so /home holds only that home');
  assert.deepEqual(containerHomeMount({ appDataVolume: 'vol', home: { ...h, kind: 'app-global', logicalPath: '/home/aura', volumeSubpath: 'aura/apphomes/x' } }),
    ['--mount', 'type=volume,source=vol,target=/home/aura,volume-subpath=aura/apphomes/x'], 'an App Home: unchanged');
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

// D116 M-e (owner 2026-11-30): the master operator context has its own HOME (/home/master) and never a
// user's Private Home: neither shell entry links /home/aura (or anything) to a user's home any more.
test('M-e: the master entries link only /home/master, never a user home', async () => {
  const { readFileSync: read } = await import('node:fs');
  const root = new URL('../../../', import.meta.url);
  for (const f of ['os/boot.sh', 'os/release-entry.sh']) {
    const text = read(new URL(f, root), 'utf-8');
    const links = [...text.matchAll(/ln -s\s+(\S+)\s+(\S+)/g)].map((m) => `${m[1]} ${m[2]}`);
    assert.deepEqual(links.map((l) => l.split(' ')[1]).filter((t) => t.startsWith('/home')), ['/home/master'], `${f}: only the master home is linked`);
    assert.ok(!/aura\/home\/default/.test(text), `${f}: no user home is created or linked`);
  }
  assert.match(read(new URL('Dockerfile', root), 'utf-8'), /^ENV HOME=\/home\/master$/m);
});
