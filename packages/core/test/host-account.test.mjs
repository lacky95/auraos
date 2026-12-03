// ADR 0078 (identity/hostAccount.ts): a runtime whose provider runs every
// workload as its own host account (`identity: host-account`) starts only an
// app that declares it accepts that (manifest `hostAccount`) and whose
// installation the owner approved for it. The capability ladder, the
// manifest, the decision, the installation record and its compare-and-set,
// the remote wire and the privilege review.
//
// Run via: node tools/run-tests.mjs --only=core

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KvServer, createRedis } from '@aura/kv-store';
import { AppManifestSchema } from '../dist/types/manifest.js';
import { missingCapabilities, RUNTIME_IDENTITY_MODELS } from '../dist/runtimes/types.js';
import {
  HostAccountError, hostAccountApproved, hostAccountConfigOf, hostAccountDecision, hostAccountDigest, isHostAccountApproval,
} from '../dist/identity/hostAccount.js';
import { createAppHostRegistry } from '../dist/app-hosts/AppHostRegistry.js';
import { buildPrivilegeReview, manifestPrivilegeNeeds } from '../dist/identity/privilegeReview.js';
import { parseProviderMessage, OsEventBus, canHostActivity } from '../dist/index.js';
import { remoteCapabilities } from '../dist/runtimes/remote/index.js';

const TMP = mkdtempSync(join(tmpdir(), 'aura-hostacct-'));
const server = new KvServer();
let redis;
const r = () => redis;
before(async () => { redis = createRedis(await server.start({ dataDir: join(TMP, 'kv') })); });
after(async () => { redis?.disconnect(); await server.stop(); rmSync(TMP, { recursive: true, force: true }); });
beforeEach(async () => { await redis.flushdb(); });

const BASE = { id: 'org.h.app', name: 'H', version: '1.0.0' };
const SRC = { kind: 'local', ref: '/apps/org.h.app' };
const CONFIG = { v: 1, identity: 'host-account' };
const DIGEST = hostAccountDigest(CONFIG);
const APPROVAL = { digest: DIGEST, approvedAt: 5, via: 'admin.host-account' };
const HOST = { id: 'native', identity: 'host-account' };
const DECLARED = { hostAccount: { reason: 'a desktop application of the host' } };

test('capabilities: host-account is beside the ladder: it meets no identity need but its own', () => {
  assert.deepEqual([...RUNTIME_IDENTITY_MODELS], ['none', 'emulated', 'enforced', 'host-account']);
  const caps = remoteCapabilities({ isolation: 'none', identity: 'host-account', readOnlyBinds: false });
  assert.equal(caps.identity, 'host-account');
  assert.deepEqual(missingCapabilities(caps, { identity: 'emulated' }), ['identity'], 'never an app identity');
  assert.deepEqual(missingCapabilities(caps, { identity: 'enforced' }), ['identity']);
  assert.deepEqual(missingCapabilities(caps, { identity: 'none' }), []);
  assert.deepEqual(missingCapabilities(caps, { identity: 'host-account' }), []);
  for (const have of ['none', 'emulated', 'enforced']) {
    assert.deepEqual(missingCapabilities({ ...caps, identity: have }, { identity: 'host-account' }), ['identity'], `${have} is no host account`);
  }
});

test('manifest: hostAccount takes only a reason, and excludes a root request', () => {
  assert.equal(AppManifestSchema.safeParse({ ...BASE, ...DECLARED }).success, true);
  assert.equal(AppManifestSchema.safeParse({ ...BASE, hostAccount: {} }).success, false, 'a reason is required');
  assert.equal(AppManifestSchema.safeParse({ ...BASE, hostAccount: { reason: 'x', uid: 1000 } }).success, false, 'nothing else');
  const both = AppManifestSchema.safeParse({ ...BASE, ...DECLARED, execution: { runAs: 'root', reason: 'r' } });
  assert.equal(both.success, false);
  assert.match(both.error.issues.map((i) => i.message).join('\n'), /exclude each other/);
  assert.deepEqual(hostAccountConfigOf(DECLARED), CONFIG);
  assert.equal(hostAccountConfigOf({}), null);
  assert.match(DIGEST, /^sha256:[0-9a-f]{64}$/);
});

test('decision: only declared AND approved starts on a host-account runtime; other runtimes are untouched', () => {
  const d = (manifest, installation, opts) => hostAccountDecision('org.h.app', HOST, manifest, installation, opts);
  assert.deepEqual(d(DECLARED, { hostAccount: APPROVAL }), { kind: 'approved', digest: DIGEST });
  const undeclared = d({}, { hostAccount: APPROVAL });
  assert.deepEqual([undeclared.kind, undeclared.reason], ['refused', 'not-declared']);
  assert.match(undeclared.message, /no silent downgrade/);
  const unapproved = d(DECLARED, { runAs: 'app' });
  assert.deepEqual([unapproved.kind, unapproved.reason], ['refused', 'not-approved']);
  assert.match(unapproved.message, /aura admin apps host-account org\.h\.app/);
  assert.equal(d(DECLARED, { hostAccount: { ...APPROVAL, digest: `sha256:${'1'.repeat(64)}` } }).reason, 'not-approved', 'another config is no approval');
  assert.equal(d(DECLARED, null).kind, 'refused');
  assert.equal(d(DECLARED, { hostAccount: APPROVAL }, { approvedRoot: true }).reason, 'root-approved', 'never a different identity than approved');
  for (const identity of ['none', 'emulated', 'enforced']) {
    assert.deepEqual(hostAccountDecision('org.h.app', { id: 'x', identity }, {}, null), { kind: 'not-applicable' });
  }
  assert.equal(hostAccountApproved(CONFIG, { hostAccount: APPROVAL }), true);
  assert.equal(isHostAccountApproval(APPROVAL), true);
  assert.equal(isHostAccountApproval({ ...APPROVAL, via: 'nexus.install' }), false, 'an install never grants it');
  const err = new HostAccountError('org.h.app', 'not-approved', 'm');
  assert.deepEqual([err.code, err.name], ['host-account-not-approved', 'HostAccountError']);
});

test('record: setHostAccount records and removes the approval, compare-and-set, validated', async () => {
  const reg = createAppHostRegistry(r);
  const inst = await reg.createInstallation({ appId: 'org.h.app', originId: null, scope: 'user', source: SRC, runAs: 'app' });
  await assert.rejects(reg.setHostAccount(inst.installationId, { ...APPROVAL, digest: 'nope' }, null), /invalid host-account approval/);
  await assert.rejects(reg.setHostAccount(inst.installationId, { ...APPROVAL, via: 'admin.run-as' }, null), /invalid host-account approval/);
  assert.equal((await reg.setHostAccount(inst.installationId, APPROVAL, DIGEST)).ok, false, 'a stale decision is refused');
  const up = await reg.setHostAccount(inst.installationId, APPROVAL, null);
  assert.equal(up.ok, true);
  assert.deepEqual((await reg.getInstallation(inst.installationId)).hostAccount, APPROVAL);
  assert.equal((await reg.getInstallation(inst.installationId)).runAs, 'app', 'runAs is untouched');
  // A run-as flip keeps it (it is its own decision).
  await reg.setRunAs(inst.installationId, 'root', 'app');
  assert.deepEqual((await reg.getInstallation(inst.installationId)).hostAccount, APPROVAL);
  assert.equal((await reg.setHostAccount(inst.installationId, null, DIGEST)).ok, true);
  assert.equal((await reg.getInstallation(inst.installationId)).hostAccount, undefined);
  assert.equal((await reg.setHostAccount('nope', APPROVAL, null)).ok, false);
});

test('event: app:installationChanged after each committed approval, revoke and run-as flip; none for a refused or unchanged one', async () => {
  const reg = createAppHostRegistry(r);
  const inst = await reg.createInstallation({ appId: 'org.h.app', originId: null, scope: 'user', source: SRC, runAs: 'app' });
  const seen = [];
  const on = (ev) => seen.push(ev);
  OsEventBus.on('app:installationChanged', on);
  try {
    await reg.setHostAccount(inst.installationId, APPROVAL, DIGEST);           // stale: refused
    await reg.setHostAccount(inst.installationId, APPROVAL, null);             // approved
    await reg.setRunAs(inst.installationId, 'app', 'app');                     // unchanged: no commit
    await reg.setRunAs(inst.installationId, 'root', 'app');                    // flipped
    await reg.setHostAccount(inst.installationId, null, DIGEST);               // revoked
  } finally { OsEventBus.off('app:installationChanged', on); }
  const id = inst.installationId;
  assert.deepEqual(seen, [
    { appId: 'org.h.app', installationId: id, change: 'host-account' },
    { appId: 'org.h.app', installationId: id, change: 'run-as' },
    { appId: 'org.h.app', installationId: id, change: 'host-account' },
  ]);
  // A listener's failure never fails the owner's write.
  const bad = () => { throw new Error('listener'); };
  OsEventBus.on('app:installationChanged', bad);
  try { assert.equal((await reg.setHostAccount(id, APPROVAL, null)).ok, true); } finally { OsEventBus.off('app:installationChanged', bad); }
});

test('lifecycle: an instance whose start was refused or failed, or that is going away, hosts no activity', () => {
  for (const s of ['error', 'destroying', 'destroyed']) assert.equal(canHostActivity(s), false, s);
  for (const s of ['creating', 'created', 'starting', 'started', 'resuming', 'resumed', 'pausing', 'paused', 'stopping', 'stopped']) assert.equal(canHostActivity(s), true, s);
});

test('remote wire: a provider may declare host-account; an unknown identity model is refused', () => {
  const hello = (identity) => parseProviderMessage(JSON.stringify({
    op: 'hello', v: 1, runtime: 'native', namespace: 'native', key: 'A'.repeat(43) + '=',
    descriptor: { title: 't', description: 'd', version: '1' }, capabilities: { isolation: 'none', identity, readOnlyBinds: false },
  }));
  assert.equal(hello('host-account').capabilities.identity, 'host-account');
  assert.equal(hello('session-user'), null);
});

test('privilege review: a host-account runtime shows the decision; unapproved is not-approved', () => {
  const needs = manifestPrivilegeNeeds({ id: 'org.h.app' }, { id: 'native', identity: 'host-account' }, 'aura-base');
  assert.deepEqual(needs, [], 'no "can\'t enforce an app identity" block: it is its own decision');
  const row = (appId, hostAccount) => ({ appId, scope: 'user', installationId: `i-${appId}`, runAs: 'app', identity: null, needs: [], instances: [], hostAccount });
  const rv = buildPrivilegeReview([
    row('org.h.ok', { runtime: 'native', declared: true, approved: true }),
    row('org.h.pending', { runtime: 'native', declared: true, approved: false }),
    row('org.h.undeclared', { runtime: 'native', declared: false, approved: false }),
    row('org.h.other', null),
  ], () => 0);
  const by = Object.fromEntries(rv.rows.map((x) => [x.appId, x]));
  assert.equal(by['org.h.ok'].verdict, 'app');
  assert.match(by['org.h.ok'].elevated.join('\n'), /host account of runtime native .*by your approval/);
  assert.equal(by['org.h.pending'].verdict, 'not-approved');
  assert.match(by['org.h.pending'].elevated.join('\n'), /aura admin apps host-account org\.h\.pending/);
  assert.equal(by['org.h.undeclared'].verdict, 'not-approved');
  assert.equal(by['org.h.other'].verdict, 'app');
});
