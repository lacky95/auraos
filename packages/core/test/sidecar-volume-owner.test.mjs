// D19 (owner decision 2026-12-07, Option A, D57): the guarded ownership handover of a home sidecar's OWN
// volume subdirectories to the identity it runs as (app-manager/sidecarVolumeOwner.ts).
// Guard: own-volume subpaths only; never cross-app, cross-user or a Private Home; never through a symlink;
// fail closed (nothing changed, sidecar not created). The decisions run everywhere; the real chown needs root.
// Run via: node tools/run-tests.mjs --only=core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, chownSync, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dataAreaUser, handOverSidecarVolumes, ownVolumeRefusal, previousOwnerRefusal, readVolumeOwnerRecord, targetAreaRefusal,
  volumeOwnerRecordDir, volumeOwnerTarget, SidecarVolumeOwnerError,
} from '../dist/app-manager/sidecarVolumeOwner.js';

const APP = 'io.example.term';
const OWNER_ID = '01a245c3-c36a-7fa9-8e76-cf75d0fca595';
const AREA = `scopes/users/${OWNER_ID}/apps/${APP}`;
const APP_ID = { uid: 200009, gid: 200009, range: 'app' };
const OWNER = { uid: 1000, gid: 1000, range: 'owner', userId: OWNER_ID };
const MEMBER = { uid: 100004, gid: 100004, range: 'user', userId: 'm-1' };
const asRoot = { skip: process.getuid?.() !== 0 && 'needs root' };

function tree(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'aura-d19-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const vol = (name) => {
    const subpath = `${AREA}/.sidecars/terminal/${name}`;
    mkdirSync(join(dataDir, subpath), { recursive: true });
    return { name, subpath };
  };
  const req = (target, volumes, over = {}) => ({
    dataDir, appDataSubpath: AREA, appId: APP, template: 'terminal', volumes, target, recordDir: volumeOwnerRecordDir(dataDir), ...over,
  });
  return { dataDir, vol, req };
}

test('target: only a non-root kernel identity (root, approved root and none get no handover)', () => {
  assert.deepEqual(volumeOwnerTarget(APP_ID), { uid: 200009, gid: 200009, range: 'app' });
  assert.deepEqual(volumeOwnerTarget(OWNER), { uid: 1000, gid: 1000, range: 'owner', userId: OWNER_ID });
  assert.equal(volumeOwnerTarget(null), null);
  assert.equal(volumeOwnerTarget(undefined), null);
  assert.equal(volumeOwnerTarget({ uid: 0, gid: 0, range: 'root' }), null);
  assert.equal(volumeOwnerTarget({ uid: 0, gid: 0, range: 'app' }), null, 'an approved root request');
  assert.equal(volumeOwnerTarget({ uid: 5, gid: 0, range: 'app' }), null);
});

test('own volume subpaths only: the app\'s own .sidecars/<owner>/<volume>; never another app, a home or an escape', () => {
  assert.equal(ownVolumeRefusal(`${AREA}/.sidecars/terminal/home`, AREA, APP), null);
  assert.equal(ownVolumeRefusal('apps/io.example.term/.sidecars/terminal/home', 'apps/io.example.term', APP), null, 'system scope');
  const refused = [
    [`scopes/users/${OWNER_ID}/apps/io.other.app/.sidecars/terminal/home`, AREA, 'another app'],
    [`${AREA}/.sidecars/terminal/home`, `scopes/users/${OWNER_ID}/apps/io.other.app`, 'another app\'s area'],
    [`${AREA}/.sidecars/terminal/../../../io.other.app/x`, AREA, 'dot-dot'],
    [`${AREA}/.sidecars/terminal`, AREA, 'too short'],
    [`${AREA}/.sidecars/terminal/home/deeper`, AREA, 'too deep'],
    [`${AREA}/.sidecars/.seeded/home`, AREA, 'a kernel marker dir'],
    [`${AREA}/${APP}/home`, AREA, 'the instance data'],
    ['aura/home/default', AREA, 'a Private Home'],
    ['aura/apphomes/inst-1/global', AREA, 'an App Home'],
    [`${AREA}/.sidecars/terminal/home`, `scopes/users/${OWNER_ID}/../x/apps/${APP}`, 'an area with dot-dot'],
    [`${AREA}/.sidecars/terminal/home`, '', 'no area'],
  ];
  for (const [sub, area, why] of refused) assert.ok(ownVolumeRefusal(sub, area, APP), why);
});

test('cross-user: a user identity takes over only its own scope\'s volumes; another user\'s data is never handed over', () => {
  assert.equal(dataAreaUser(AREA), OWNER_ID);
  assert.equal(dataAreaUser(`apps/${APP}`), null);
  assert.equal(dataAreaUser(`scopes/global/apps/${APP}`), null);
  assert.equal(targetAreaRefusal(volumeOwnerTarget(OWNER), OWNER_ID), null);
  assert.match(targetAreaRefusal(volumeOwnerTarget(MEMBER), OWNER_ID), /another user's data area/);
  assert.match(targetAreaRefusal(volumeOwnerTarget(OWNER), null), /a shared data area/);
  assert.equal(targetAreaRefusal(volumeOwnerTarget(APP_ID), null), null, 'an app identity: its own installation');
  const app = volumeOwnerTarget(APP_ID);
  const owner = volumeOwnerTarget(OWNER);
  // Root, the target itself and an image uid (1001): handed over.
  for (const prev of [0, 200009, 1001]) assert.equal(previousOwnerRefusal(prev, app, false, OWNER_ID), null, String(prev));
  // uid 1000 (the base images' `node` user, the old open-terminal image): in a user's own scope only.
  assert.equal(previousOwnerRefusal(1000, app, false, OWNER_ID), null);
  assert.match(previousOwnerRefusal(1000, app, false, null), /shared data area/);
  // Another user's identity: never.
  assert.match(previousOwnerRefusal(100004, app, false, OWNER_ID), /another user's identity/);
  assert.match(previousOwnerRefusal(100004, owner, true, OWNER_ID), /another user's identity/);
  // Cross-app: an app identity only as the kernel recorded it for this app's volume.
  assert.match(previousOwnerRefusal(200011, app, false, OWNER_ID), /no record/);
  assert.equal(previousOwnerRefusal(200011, owner, true, OWNER_ID), null);
  // Reserved ids.
  for (const prev of [990, 300001, 400001]) assert.match(previousOwnerRefusal(prev, app, false, OWNER_ID), /reserved/, String(prev));
});

test('fail closed: a symlink on the path, another app\'s path or another user\'s area refuses before anything changes', (t) => {
  const { dataDir, vol, req } = tree(t);
  const home = vol('home');
  // The volume dir is a symlink (to a Private Home stand-in): never followed.
  const priv = join(dataDir, 'aura/home/default');
  mkdirSync(priv, { recursive: true });
  rmSync(join(dataDir, home.subpath), { recursive: true });
  symlinkSync(priv, join(dataDir, home.subpath));
  const before = statSync(priv);
  assert.throws(() => handOverSidecarVolumes(req(volumeOwnerTarget(APP_ID), [home])), (e) => e instanceof SidecarVolumeOwnerError
    && e.body.error === 'sidecar-volume-owner' && /symbolic link/.test(e.message) && /nothing was changed/.test(e.message));
  // A symlinked component higher up (.sidecars -> elsewhere).
  const t2 = tree(t);
  const other = join(t2.dataDir, 'elsewhere', 'terminal', 'home');
  mkdirSync(other, { recursive: true });
  mkdirSync(join(t2.dataDir, AREA), { recursive: true });
  symlinkSync(join(t2.dataDir, 'elsewhere'), join(t2.dataDir, AREA, '.sidecars'));
  assert.throws(() => handOverSidecarVolumes(t2.req(volumeOwnerTarget(APP_ID), [{ name: 'home', subpath: `${AREA}/.sidecars/terminal/home` }])), /symbolic link/);
  // Another app's path; a member on the owner's scope.
  const t3 = tree(t);
  const own = t3.vol('home');
  assert.throws(() => handOverSidecarVolumes(t3.req(volumeOwnerTarget(APP_ID), [own, { name: 'x', subpath: `scopes/users/${OWNER_ID}/apps/io.other.app/.sidecars/terminal/home` }])), /not under the app's own sidecar data/);
  assert.throws(() => handOverSidecarVolumes(t3.req(volumeOwnerTarget(MEMBER), [own])), /another user's data area/);
  assert.equal(readVolumeOwnerRecord(volumeOwnerRecordDir(t3.dataDir), own.subpath, APP), null, 'no record of a refused handover');
  const after = lstatSync(priv);
  assert.deepEqual([after.uid, after.gid, after.mode], [before.uid, before.gid, before.mode]);
  // Legacy per-app volumes (no subpath) are not touched.
  assert.deepEqual(handOverSidecarVolumes(t3.req(volumeOwnerTarget(APP_ID), [{ name: 'legacy' }])), { volumes: [] });
});

test('handover (root): fresh and legacy (700 1000:1000, the old image) volumes go to the identity; only root/previous entries change; symlinks, hardlinks and foreign owners stay', asRoot, (t) => {
  const { dataDir, vol, req } = tree(t);
  const home = vol('home');
  const ws = vol('workspace');
  const H = join(dataDir, home.subpath);
  const W = join(dataDir, ws.subpath);
  // Legacy home: 700 1000:1000 with content (the default open-terminal image).
  mkdirSync(join(H, '.config/open-terminal'), { recursive: true });
  writeFileSync(join(H, '.bashrc'), 'x');
  writeFileSync(join(H, '.config/open-terminal/config.toml'), 'y');
  for (const p of [H, join(H, '.bashrc'), join(H, '.config'), join(H, '.config/open-terminal'), join(H, '.config/open-terminal/config.toml')]) chownSync(p, 1000, 1000);
  chmodSync(H, 0o700);
  // A member's file inside (never handed over), a symlink to a Private Home stand-in, a hardlinked file.
  writeFileSync(join(H, 'member.txt'), 'm'); chownSync(join(H, 'member.txt'), 100004, 100004);
  const priv = join(dataDir, 'aura/home/default'); mkdirSync(priv, { recursive: true }); chownSync(priv, 1000, 1000);
  symlinkSync(priv, join(H, 'link'), 'dir'); const lnk = lstatSync(join(H, 'link'));
  writeFileSync(join(H, 'hard'), 'h'); chownSync(join(H, 'hard'), 1000, 1000); linkSync(join(H, 'hard'), join(dataDir, 'hard-other'));
  // Fresh workspace: root 755 (the kernel's mkdir) with a runtime mountpoint stub.
  mkdirSync(join(W, 'node_modules'));
  // Another app's sidecar volume next door.
  const sibling = join(dataDir, `scopes/users/${OWNER_ID}/apps/io.other.app/.sidecars/terminal/home`);
  mkdirSync(sibling, { recursive: true }); chownSync(sibling, 1000, 1000);

  const r = handOverSidecarVolumes(req(volumeOwnerTarget(APP_ID), [home, ws]));
  const own = (p) => { const s = lstatSync(p); return `${s.uid}:${s.gid}`; };
  assert.equal(own(H), '200009:200009');
  assert.equal(statSync(H).mode & 0o777, 0o700, 'modes are kept');
  assert.equal(own(join(H, '.config/open-terminal/config.toml')), '200009:200009');
  assert.equal(own(W), '200009:200009');
  assert.equal(own(join(W, 'node_modules')), '200009:200009');
  assert.equal(own(join(H, 'member.txt')), '100004:100004', 'another owner is left alone');
  assert.equal(own(join(H, 'hard')), '1000:1000', 'a file with two links is left alone');
  assert.ok(r.volumes.find((v) => v.name === 'home').skipped.some((s) => /2 links/.test(s)));
  assert.equal(own(priv), '1000:1000', 'a symlink is never followed');
  assert.equal(lstatSync(join(H, 'link')).ino, lnk.ino);
  assert.equal(own(sibling), '1000:1000', 'another app is never touched');
  assert.equal(readVolumeOwnerRecord(volumeOwnerRecordDir(dataDir), home.subpath, APP).uid, 200009);
  // Idempotent: recorded and owned: nothing walked.
  assert.ok(handOverSidecarVolumes(req(volumeOwnerTarget(APP_ID), [home, ws])).volumes.every((v) => v.unchanged));
  // A profile switch to the owner's Private Home instance (own scope): the recorded app identity's entries go to the owner.
  handOverSidecarVolumes(req(volumeOwnerTarget(OWNER), [home, ws]));
  assert.equal(own(H), '1000:1000');
  assert.equal(own(join(H, '.bashrc')), '1000:1000');
  assert.equal(own(join(H, 'member.txt')), '100004:100004');
  // And back (recorded owner uid, own scope).
  handOverSidecarVolumes(req(volumeOwnerTarget(APP_ID), [home, ws]));
  assert.equal(own(join(H, '.bashrc')), '200009:200009');
});

test('handover (root): an unrecorded app identity or a member owning the volume refuses; nothing changes', asRoot, (t) => {
  const { dataDir, vol, req } = tree(t);
  const home = vol('home');
  const ws = vol('workspace');
  const H = join(dataDir, home.subpath);
  const W = join(dataDir, ws.subpath);
  chownSync(W, 200011, 200011);   // another app's identity, no record
  assert.throws(() => handOverSidecarVolumes(req(volumeOwnerTarget(APP_ID), [home, ws])), /no record/);
  assert.equal(lstatSync(H).uid, 0, 'the first volume is not changed either (checked before any change)');
  chownSync(W, 100004, 100004);
  assert.throws(() => handOverSidecarVolumes(req(volumeOwnerTarget(OWNER), [home, ws])), /another user's identity/);
  assert.equal(lstatSync(W).uid, 100004);
});
