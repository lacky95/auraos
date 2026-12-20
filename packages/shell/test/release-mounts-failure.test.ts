// @security-test inv.refusal-no-leak
// C18 security gate (errors/raw-error, runs 20261220-202920.746660-vm7-ops / 20261220-203119.758272-vm8-ops):
// POST /api/admin/release-mounts answered a failed releaseAllMounts with the error's raw text. Both of its
// failure answers now come from lib/releaseMounts.ts: the 409 builds its own sentence and lists the survivors
// as data; every other failure goes through failureResponse (redacted for anyone but the owner).
//
//   node tools/run-tests.mjs --only=shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { releaseMountsFailure } from '../src/lib/releaseMounts.ts';

/** A request nobody identified: errorAudience answers 'app' (the redacted view). */
const ctx = () => ({ request: new Request('http://shell.test/api/admin/release-mounts', { method: 'POST' }) }) as never;

/** Same shape as core MountReleaseError (app-manager/MountManager.ts): code, survivors, a message naming them. */
function incomplete(survivors: string[]): Error {
  const e = new Error(`mount-release-incomplete: ${survivors.length} bind(s) remain under the mount roots, do not remove the volume: ${survivors.join(', ')}`);
  return Object.assign(e, { code: 'mount-release-incomplete', survivors });
}

test('mount-release-incomplete: 409 with its own sentence and the survivors as data, never the error text', async () => {
  const survivors = ['/data/aura/mounts/com.aura.terminal-1/com.example.a', '/data/.mnt/com.example.b'];
  const err = incomplete(survivors);
  const res = await releaseMountsFailure(ctx(), err);
  assert.equal(res.status, 409);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const body = await res.json() as { error: string; category: string; message: string; survivors: string[] };
  assert.equal(body.error, 'mount-release-incomplete');
  assert.equal(body.category, 'conflict');
  assert.deepEqual(body.survivors, survivors);
  assert.match(body.message, /^2 bind\(s\) remain under the mount roots/);
  assert.ok(!body.message.includes(err.message), 'the raw error text is not echoed');
  for (const s of survivors) assert.ok(!body.message.includes(s), 'the sentence names no path');
});

test('mount-release-incomplete: survivors that are not strings are dropped, a missing list is empty', async () => {
  const odd = Object.assign(new Error('mount-release-incomplete: x'), { code: 'mount-release-incomplete', survivors: ['/a', 7, null] });
  assert.deepEqual((await (await releaseMountsFailure(ctx(), odd)).json() as { survivors: unknown[] }).survivors, ['/a']);
  const none = Object.assign(new Error('mount-release-incomplete'), { code: 'mount-release-incomplete' });
  const b = await (await releaseMountsFailure(ctx(), none)).json() as { survivors: unknown[]; message: string };
  assert.deepEqual(b.survivors, []);
  assert.match(b.message, /^0 bind\(s\) remain/);
});

test('any other failure: 500 mount-release-failed through failureResponse, redacted for a reader who is not the owner', async () => {
  const err = new Error('umount /var/lib/docker/volumes/aura-1234abcd-app-data/_data/aura/mounts/x failed: Bearer abc.def.ghi');
  const res = await releaseMountsFailure(ctx(), err);
  assert.equal(res.status, 500);
  const body = await res.json() as { error: string; message: string };
  assert.equal(body.error, 'mount-release-failed');
  assert.ok(!body.message.includes('/var/lib/docker'), `no host path for an app reader: ${body.message}`);
  assert.ok(!body.message.includes('abc.def.ghi'), 'no credential');
});

test('a thrown non-Error is still answered (500), never crashes the route', async () => {
  const res = await releaseMountsFailure(ctx(), undefined);
  assert.equal(res.status, 500);
  assert.equal((await res.json() as { error: string }).error, 'mount-release-failed');
});

test('the route answers its failures only through releaseMountsFailure (no raw error text)', () => {
  const src = readFileSync(new URL('../src/pages/api/admin/release-mounts.ts', import.meta.url), 'utf8');
  assert.match(src, /return releaseMountsFailure\(ctx, err\)/);
  assert.doesNotMatch(src, /\berr(?:or)?\.message\b|\be\.message\b|String\(err\)/);
});
