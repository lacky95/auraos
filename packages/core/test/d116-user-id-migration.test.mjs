// D116 M2 tooling (plan §11 + N16): the step journal (crash-resumable, exact rollback until finalized)
// and the dry-run report generator (a generated inventory; unclassified keys block). No Valkey: plain data.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StepJournal, StepJournalError } from '../dist/system/stepJournal.js';
import { candidateWhy, legacyStoragePaths, redactKey, scanValkeyKeys, userIdMigrationReport } from '../dist/system/userIdMigrationReport.js';
import { rekeyAppHostUser } from '../dist/app-hosts/keys.js';
import { userHomeSubpath } from '../dist/scopes/index.js';

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'd116-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A rename step over a real directory: idempotent apply and revert (the storage-dir shape of M2). */
const renameStep = (root, from, to, log) => ({
  id: `rename-${from}`,
  capture: async () => ({ from: existsSync(join(root, from)), to: existsSync(join(root, to)) }),
  apply: async () => {
    log.push(`apply ${from}`);
    if (existsSync(join(root, from))) renameSync(join(root, from), join(root, to));
    return { to: existsSync(join(root, to)) };
  },
  revert: async (pre) => {
    log.push(`revert ${from}`);
    if (pre.from && !existsSync(join(root, from)) && existsSync(join(root, to))) renameSync(join(root, to), join(root, from));
  },
  verify: async (post) => post.to,
});

test('journal: runs in order, records pre/post, 0600 in a 0700 dir; a finished journal is not rerun', async (t) => {
  const root = tmp(t);
  const jdir = join(root, 'journal');
  for (const d of ['a', 'b']) mkdirSync(join(root, d));
  const log = [];
  const steps = [renameStep(root, 'a', 'A', log), renameStep(root, 'b', 'B', log)];
  const j = StepJournal.create(jdir, { kind: 'user-id', id: 'm1', planDigest: 'd1', steps: steps.map((s) => s.id) });
  const out = await j.run('d1', steps);
  assert.equal(out.state, 'applied');
  assert.deepEqual(out.steps.map((s) => [s.id, s.state, s.pre, s.post]), [
    ['rename-a', 'applied', { from: true, to: false }, { to: true }], ['rename-b', 'applied', { from: true, to: false }, { to: true }]]);
  assert.equal(statSync(jdir).mode & 0o777, 0o700);
  assert.equal(statSync(join(jdir, 'm1.json')).mode & 0o777, 0o600);
  await assert.rejects(StepJournal.open(jdir, 'm1').run('d1', steps), (e) => e.code === 'state');
  assert.throws(() => StepJournal.create(jdir, { kind: 'user-id', id: 'm1', planDigest: 'd1', steps: ['x'] }), /exists/);
  assert.deepEqual(StepJournal.list(jdir, 'user-id').map((x) => x.id), ['m1']);
});

test('journal: a crash mid-step resumes deterministically from the recorded pre-state; another plan is refused', async (t) => {
  const root = tmp(t);
  const jdir = join(root, 'journal');
  for (const d of ['a', 'b']) mkdirSync(join(root, d));
  const log = [];
  const a = renameStep(root, 'a', 'A', log);
  // Step b "crashes" after its effect but before the journal recorded it applied.
  const crashing = { ...renameStep(root, 'b', 'B', log), apply: async () => { renameSync(join(root, 'b'), join(root, 'B')); throw new Error('power loss'); } };
  const j = StepJournal.create(jdir, { kind: 'user-id', id: 'm2', planDigest: 'd1', steps: [a.id, crashing.id] });
  await assert.rejects(j.run('d1', [a, crashing]), (e) => e instanceof StepJournalError && e.code === 'step-failed');
  const mid = StepJournal.open(jdir, 'm2').view();
  assert.deepEqual(mid.steps.map((s) => s.state), ['applied', 'failed']);
  assert.deepEqual(mid.steps[1].pre, { from: true, to: false }, 'the pre-state is from before the first attempt');
  await assert.rejects(StepJournal.open(jdir, 'm2').run('d2', [a, renameStep(root, 'b', 'B', log)]), (e) => e.code === 'plan-changed');
  await assert.rejects(StepJournal.open(jdir, 'm2').run('d1', [a]), (e) => e.code === 'steps-changed');
  const done = await StepJournal.open(jdir, 'm2').run('d1', [a, renameStep(root, 'b', 'B', log)]);
  assert.equal(done.state, 'applied');
  assert.deepEqual(done.steps[1].pre, { from: true, to: false }, 'resume keeps the original pre-state');
  assert.ok(existsSync(join(root, 'B')) && !existsSync(join(root, 'b')));
  assert.equal(log.filter((l) => l === 'apply a').length, 1, 'an applied step never runs twice');
});

test('journal: rollback restores every started step newest first, resumable; finalize ends the window', async (t) => {
  const root = tmp(t);
  const jdir = join(root, 'journal');
  for (const d of ['a', 'b']) { mkdirSync(join(root, d)); writeFileSync(join(root, d, 'f'), d); }
  const log = [];
  const steps = [renameStep(root, 'a', 'A', log), renameStep(root, 'b', 'B', log)];
  const j = StepJournal.create(jdir, { kind: 'user-id', id: 'm3', planDigest: 'd1', steps: steps.map((s) => s.id) });
  await j.run('d1', steps);
  log.length = 0;
  const back = await StepJournal.open(jdir, 'm3').rollback(steps);
  assert.equal(back.state, 'rolled-back');
  assert.deepEqual(log, ['revert b', 'revert a']);
  assert.equal(readFileSync(join(root, 'a', 'f'), 'utf-8'), 'a');
  assert.ok(!existsSync(join(root, 'A')));
  // A second journal, finalized: rollback is refused (restore from backup).
  const j2 = StepJournal.create(jdir, { kind: 'user-id', id: 'm4', planDigest: 'd1', steps: steps.map((s) => s.id) });
  await j2.run('d1', steps);
  assert.equal(StepJournal.open(jdir, 'm4').finalize().state, 'finalized');
  await assert.rejects(StepJournal.open(jdir, 'm4').rollback(steps), /finalized/);
  assert.throws(() => StepJournal.open(jdir, 'm3').finalize(), /only an applied journal/);
});

const k = (key, text = null, type = 'string') => ({ key, type, text });

test('candidates: the legacy id as a name segment or an id value; ordinary words never', () => {
  assert.equal(candidateWhy(k('user:default'), 'default'), 'name');
  assert.equal(candidateWhy(k('user/default:prefs'), 'default'), 'name');
  assert.equal(candidateWhy(k('os:scopes/users/default'), 'default'), 'name');
  assert.equal(candidateWhy(k('ident:owner', 'default\nMAC'), 'default'), 'value');
  assert.equal(candidateWhy(k('ident:username:lukas', 'default'), 'default'), 'value');
  assert.equal(candidateWhy(k('grant:x', '{"subject":{"kind":"user","id":"default"}}'), 'default'), 'value');
  assert.equal(candidateWhy(k('audit:admin', '{"by":"user:default@sys1"}', 'list'), 'default'), 'value');
  assert.equal(candidateWhy(k('approval:apr_1', '{"userId":"default"}'), 'default'), 'value');
  assert.equal(candidateWhy(k('os:theme', '{"name":"default"}'), 'default'), null, 'a theme named default is no user');
  assert.equal(candidateWhy(k('os:layout', '"default"'), 'default'), null);
  assert.equal(candidateWhy(k('os:defaults'), 'default'), null);
  assert.equal(candidateWhy(k('user:default-ish'), 'default'), null);
});

test('report: families with owner and action, unclassified keys block, members counted for M-a, a stable digest', async () => {
  const keys = [
    k('user:default', 'sealed'), k('user:default:profile', '{}'), k('user/default:prefs', '{}'),
    k('ident:owner', 'default\nMAC'), k('ident:username:lukas', 'default'), k('ident:user:home:default', '/home/lukas'),
    k('ident:linux:user:default', '{"uid":1000}'), k('ident:linux:uid:1000', 'user:default'),
    k('grant:abc', '{"subject":{"kind":"user","id":"default"}}'), k('usersess:s1', '{"userId":"default"}'),
    k('audit:admin', '{"by":"user:default"}', 'list'), k('os:scopes/users/default', '{}'),
    k('user:policy:security', '{"by":"user:default"}'),
    k('mystery:default:thing', '1'),
    // App Host state of the owner's installations (by name: the binding; by value: install, hosts, label).
    k('apphost:bind:user:default:com.example.notes', 'inst-1'), k('apphost:install:inst-1', '{"installationId":"inst-1","userId":"default"}'),
    k('apphost:hosts:inst-1', '{"user:default":"{}"}', 'hash'), k('apphost:label:notes', '{"installationId":"inst-1","scopeKey":"user:default","slot":1}'),
    k('os:theme', '{"name":"default"}'), k('user:0190a0b0-0000-7000-8000-000000000001', 'sealed'),
  ];
  const input = {
    keys, userIds: ['default', '0190a0b0-0000-7000-8000-000000000001', 'u12ab'],
    paths: legacyStoragePaths('default', userHomeSubpath, ['inst-1']).map((path) => ({ path, exists: path.startsWith('aura/home') })),
    open: { approvals: 0, tickets: 0 },
  };
  assert.equal(legacyStoragePaths('u-9', userHomeSubpath)[0], userHomeSubpath('u-9'), 'the home path is the Home Resolver layout, handed in');
  const r = await userIdMigrationReport(input);
  const fam = Object.fromEntries(r.families.map((f) => [f.family, [f.owner, f.action, f.keys]]));
  assert.deepEqual(fam, {
    'app-hosts': ['app-hosts', 'module-rekey', 4], audit: ['auth', 'keep-alias', 1], grants: ['auth', 'rewrite-subject', 1], 'home-index': ['auth', 'rename-key', 1],
    'linux-identity': ['identity', 'module-rekey', 2], 'login-sessions': ['auth', 'revoke', 1], 'owner-index': ['auth', 'rewrite-value', 1],
    'user-policies': ['security, runtimes, auth, capabilities', 'keep-alias', 1], 'user-prefs': ['users', 'module-rekey', 1],
    'user-record': ['auth', 're-seal', 2], 'user-scope': ['scopes', 'module-rekey', 1], 'username-index': ['auth', 'rewrite-value', 1],
  });
  assert.deepEqual(r.unclassified, [{ key: 'mystery:default:thing', why: 'name' }]);
  assert.ok(r.blockers.some((b) => /no family owns them/.test(b)), 'an unowned key blocks: no state is silently missed');
  assert.deepEqual(r.members, { total: 3, uuidv7: 1, legacy: 1, legacySample: ['u12ab'] });
  assert.deepEqual(r.storage.map((p) => p.path), ['aura/apphomes/inst-1/users/default', 'aura/home/default', 'aura/workspaces/default', 'scopes/users/default']);
  assert.match(r.digest, /^[0-9a-f]{64}$/);
  // Deterministic: the same state in another order gives the same digest; a change gives another.
  assert.equal((await userIdMigrationReport({ ...input, keys: [...keys].reverse() })).digest, r.digest);
  // Open approvals are cancelled by the run (counted, never a blocker); history and revoked families do not move the digest.
  assert.equal((await userIdMigrationReport({ ...input, open: { approvals: 1, tickets: 0 } })).digest, r.digest);
  assert.equal((await userIdMigrationReport({ ...input, keys: [...keys, k('usersess:s2', '{"userId":"default"}')] })).digest, r.digest);
  assert.notEqual((await userIdMigrationReport({ ...input, keys: [...keys, k('user/default:theme', '{}')] })).digest, r.digest);
  const blocked = await userIdMigrationReport({ ...input, keys: keys.filter((x) => !x.key.startsWith('mystery')), open: { approvals: 2, tickets: 1 } });
  assert.deepEqual(blocked.blockers, ['1 open setup/reset ticket(s): none may be pending']);
  // A value naming the id in a family no owner rewrites blocks (fail closed).
  const val = await userIdMigrationReport({ ...input, keys: [...keys.filter((x) => !x.key.startsWith('mystery')), k('context:x', '{"userId":"default"}')] });
  assert.ok(val.blockers.some((b) => /no owner rewrites/.test(b)));
  const none = await userIdMigrationReport({ ...input, userIds: ['0190a0b0-0000-7000-8000-000000000001'] });
  assert.ok(none.blockers.some((b) => /nothing to migrate/.test(b)));
});

test('report: key names never carry a credential (long opaque segments masked); UUIDs stay readable', async () => {
  const sid = 'Zk3n0pQ7rS2tU5vW8xY1zA4bC6dE9fG';
  assert.match(redactKey(`usersess:${sid}`), /^usersess:…[0-9a-f]{8}$/);
  assert.equal(redactKey('user:0190a0b0-0000-7000-8000-000000000001'), 'user:0190a0b0-0000-7000-8000-000000000001');
  const r = await userIdMigrationReport({ keys: [k(`usersess:${sid}`, '{"userId":"default"}'), k(`mystery:default:${sid}`)], userIds: ['default'], paths: [], open: { approvals: 0, tickets: 0 } });
  assert.ok(!JSON.stringify(r).includes(sid), 'no session id in the report');
});

test('scanValkeyKeys: SCAN to the end, every type read bounded, never a write', async () => {
  const db = { a: ['string', 'default'], b: ['hash', { userId: 'default' }], c: ['list', ['x', 'user:default']], d: ['set', ['m']], e: ['zset', ['z']], f: ['stream', null] };
  const calls = [];
  const names = Object.keys(db);
  const fake = new Proxy({}, { get: (_, op) => async (...a) => {
    calls.push(op);
    if (op === 'scan') return a[0] === '0' ? ['7', names.slice(0, 3)] : ['0', names.slice(3)];
    const [type, v] = db[a[0]];
    if (op === 'type') return type;
    if (op === 'strlen') return v.length;
    return v;
  } });
  const got = [];
  for await (const x of scanValkeyKeys(fake)) got.push(x);
  assert.deepEqual(got.map((x) => [x.key, x.type, x.text]), [
    ['a', 'string', 'default'], ['b', 'hash', '{"userId":"default"}'], ['c', 'list', 'x\nuser:default'], ['d', 'set', 'm'], ['e', 'zset', 'z'], ['f', 'stream', null]]);
  assert.ok(calls.every((c) => ['scan', 'type', 'strlen', 'get', 'hgetall', 'lrange', 'smembers', 'zrange'].includes(c)), 'read-only calls only');
});

test('rekeyAppHostUser: the owner\'s bindings, installations, host records and labels move to the new id; nothing else', () => {
  const NEW = '0190a0b0-0000-7000-8000-000000000001';
  const rec = (userId) => JSON.stringify({ installationId: 'i1', appId: 'com.x', instanceScope: { kind: 'user', userId }, baseName: 'x', state: 'active', slots: [], createdAt: 1 });
  const entries = [
    { key: 'apphost:bind:user:default:com.x', type: 'string', value: 'i1' },
    { key: 'apphost:bind:user:u2:com.x', type: 'string', value: 'i2' },
    { key: 'apphost:install:i1', type: 'string', value: JSON.stringify({ installationId: 'i1', userId: 'default', scope: 'user' }) },
    { key: 'apphost:install:i2', type: 'string', value: JSON.stringify({ installationId: 'i2', userId: 'u2', scope: 'user' }) },
    { key: 'apphost:hosts:i1', type: 'hash', fields: { 'user:default': rec('default'), shared: JSON.stringify({ instanceScope: { kind: 'shared' } }) } },
    { key: 'apphost:label:x', type: 'string', value: JSON.stringify({ installationId: 'i1', scopeKey: 'user:default', slot: 1 }) },
    { key: 'apphost:label:old', type: 'string', value: JSON.stringify({ tombstone: { label: 'old', installationId: 'i0', appId: 'com.x', retiredAt: 1 } }) },
  ];
  const out = rekeyAppHostUser(entries, 'default', NEW);
  assert.deepEqual(out.map((w) => `${w.from} -> ${w.key}`), [
    `apphost:bind:user:default:com.x -> apphost:bind:user:${NEW}:com.x`, 'apphost:install:i1 -> apphost:install:i1',
    'apphost:hosts:i1 -> apphost:hosts:i1', 'apphost:label:x -> apphost:label:x',
  ]);
  assert.equal(out[0].value, 'i1', 'the binding still names the same installation');
  assert.equal(JSON.parse(out[1].value).userId, NEW);
  assert.deepEqual(Object.keys(out[2].fields).sort(), ['shared', `user:${NEW}`]);
  assert.equal(JSON.parse(out[2].fields[`user:${NEW}`]).instanceScope.userId, NEW);
  assert.equal(out[2].fields.shared, entries[4].fields.shared);
  assert.equal(JSON.parse(out[3].value).scopeKey, `user:${NEW}`);
  for (const w of out) assert.equal(candidateWhy({ key: w.key, type: w.type, text: w.type === 'hash' ? JSON.stringify(w.fields) : w.value }, 'default'), null, w.key);
  assert.throws(() => rekeyAppHostUser([{ key: 'apphost:hosts:i1', type: 'hash', fields: { 'user:default': rec('default'), [`user:${NEW}`]: rec(NEW) } }], 'default', NEW), /both/);
});
