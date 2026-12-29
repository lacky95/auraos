import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { PortManager } from '../dist/app-manager/PortManager.js';
import { containerEndpoints } from '../dist/runtimes/container/endpoints.js';
import { OWNERSHIP_READ_KEYS, ownershipMetadata } from '../dist/runtimes/ownership.js';
import { deriveScope } from '../dist/runtimes/container/ownership.js';

const SID = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';

const spec = { kind: 'host', sourceAppId: 'test.source', sourcePort: 5174, port: 15174, bindAddr: '192.0.2.10' };
function fixture(t, failure, { ps = '', inspect } = {}) {
  const calls = [];
  let probes = 0;
  t.mock.method(net, 'createServer', () => {
    probes++;
    const server = new EventEmitter();
    server.listen = () => { queueMicrotask(() => server.emit('error', Object.assign(new Error('container has no host NIC'), { code: 'EADDRNOTAVAIL' }))); return server; };
    server.close = callback => { callback?.(); return server; };
    return server;
  });
  t.mock.method(childProcess, 'execFileSync', (command, args) => {
    assert.equal(command, 'docker');
    calls.push(args);
    failure?.(args);
    if (args[0] === 'ps') return ps;
    if (args[0] === 'create') return Buffer.from('new-forwarder-id\n');
    if (args[0] === 'inspect') return inspect && args.includes('{{.Id}}\t{{json .Config.Labels}}') ? inspect(args.at(-1)) : 'true\n';
    return Buffer.from('');
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  // The container module's endpoints (5b-2 D-P): the Docker mechanism the manager drives.
  const endpoints = containerEndpoints(() => ({ image: 'aura-base', network: 'aura-net', rawSocketArgs: ['--cap-drop', 'NET_RAW'] }), { systemId: () => SID });
  const manager = new PortManager({ dataDir: '/unused', runner: { isRunning: () => true }, endpoints, registry: {}, resolveRunningInstance: () => ({ instanceId: 'test.source' }), mayExpose: () => true, owner: (appId) => ({ appId, lifetime: 'L1' }) });
  return { manager, calls, probes: () => probes };
}
function dockerError(message) { return Object.assign(new Error('docker failed'), { stderr: Buffer.from(message) }); }

test('publishes a host interface absent from the shell container', async t => {
  const { manager, calls, probes } = fixture(t);
  const result = await manager.expose('test.source', spec);
  assert.equal(result.bindAddr, '192.0.2.10');
  assert.equal(result.port, 15174);
  assert.equal(probes(), 0, 'host ports must not be probed inside the shell network namespace');
  const create = calls.find(args => args[0] === 'create');
  assert.equal(create[create.indexOf('-p') + 1], '192.0.2.10:15174:5000');
  assert.ok(calls.some(args => args[0] === 'start' && args[1] === 'new-forwarder-id'));
});

test('reports a real Docker bind conflict and removes only the newly created forwarder', async t => {
  const { manager, calls } = fixture(t, args => { if (args[0] === 'start') throw dockerError('bind: address already in use'); });
  await assert.rejects(manager.expose('test.source', spec), /conflicts: bind: address already in use/);
  assert.deepEqual(calls.filter(args => args[0] === 'rm'), [['rm', '-f', 'new-forwarder-id']]);
});

test('preserves address-unavailable errors instead of claiming the port is occupied', async t => {
  const { manager, calls } = fixture(t, args => { if (args[0] === 'start') throw dockerError('bind: cannot assign requested address'); });
  await assert.rejects(manager.expose('test.source', spec), /could not start forwarder: bind: cannot assign requested address/);
  assert.deepEqual(calls.filter(args => args[0] === 'rm'), [['rm', '-f', 'new-forwarder-id']]);
});

test('does not remove an existing container on a Docker create/name conflict', async t => {
  const { manager, calls } = fixture(t, args => { if (args[0] === 'create') throw dockerError('Conflict. Container name already in use'); });
  await assert.rejects(manager.expose('test.source', spec), /conflicts/);
  assert.equal(calls.filter(args => args[0] === 'rm').length, 0);
});

test('into forwarding still joins the target namespace without publishing a host port', async t => {
  const { manager, calls } = fixture(t);
  const result = await manager.expose('test.target', { kind: 'into', sourceAppId: 'test.source', sourcePort: 5174 });
  assert.equal(result.kind, 'into');
  const create = calls.find(args => args[0] === 'create');
  assert.equal(create[create.indexOf('--network') + 1], `container:aura-${deriveScope(SID)}-test.target`);
  assert.equal(create.includes('-p'), false);
  assert.equal(create[create.indexOf('--cap-drop') + 1], 'NET_RAW', 'no raw sockets in the target namespace (D88 S1)');
});

// ─── D121 F2: forwarders of this installation only ──────────────────────────

const fwdLabels = (systemId, owner, id) => ownershipMetadata({ systemId, kind: 'forwarder', logical: `${owner}/${id}`, parent: owner, app: 'test.source' });
const psRow = (rec, labels) => [JSON.stringify(rec), ...OWNERSHIP_READ_KEYS.map((k) => labels[k] ?? '')].join('\t');

test('a forwarder is created with this installation\'s ownership labels (parent = its owner)', async t => {
  const { manager, calls } = fixture(t);
  await manager.expose('test.target', { kind: 'into', sourceAppId: 'test.source', sourcePort: 5174 });
  const create = calls.find(args => args[0] === 'create');
  for (const [k, v] of Object.entries(fwdLabels(SID, 'test.target', 'into-5174'))) assert.ok(create.includes(`${k}=${v}`), `${k}=${v}`);
  assert.ok(create.includes('aura.port=1'));
  manager.list();
  const ps = calls.filter(a => a[0] === 'ps');
  assert.ok(ps.at(-1).includes(`label=aura.system-id=${SID}`) && ps[0].includes('label=aura.kind=forwarder'), 'the list is filtered by this systemId and kind');
});

test('list counts owned forwarders only: foreign, legacy unlabelled and half-labelled rows are skipped', t => {
  const rec = (owner, id) => ({ id, kind: 'into', ownerInstanceId: owner, containerName: `aura-port--${owner}--1`, sourceAppId: 'test.source' });
  const half = { ...fwdLabels(SID, 'o4', 'into-4') };
  delete half['aura.contract'];
  const ps = [
    psRow(rec('o1', 'into-1'), fwdLabels(SID, 'o1', 'into-1')),
    psRow(rec('o2', 'into-2'), fwdLabels(OTHER, 'o2', 'into-2')),
    psRow(rec('o3', 'into-3'), {}),
    psRow(rec('o4', 'into-4'), half),
  ].join('\n');
  const { manager, calls } = fixture(t, undefined, { ps, inspect: () => `fid1\t${JSON.stringify(fwdLabels(SID, 'o1', 'into-1'))}\n` });
  assert.deepEqual(manager.list().map(e => e.ownerInstanceId), ['o1']);
  // The dead-owner reap removes nothing it did not list (o2-o4 are not this installation's).
  assert.equal(manager.reconcile(new Set()).reaped, 1);
  assert.deepEqual(calls.filter(a => a[0] === 'rm'), [['rm', '-f', 'fid1']], 'removed by the inspected id');
});

test('remove re-verifies ownership: a foreign or unlabelled holder of the name is never removed (D105 collision)', t => {
  const rec = { id: 'into-1', kind: 'into', ownerInstanceId: 'o1', containerName: 'aura-port--o1--1', sourceAppId: 'test.source' };
  const ps = psRow(rec, fwdLabels(SID, 'o1', 'into-1'));
  let held;
  const { manager, calls } = fixture(t, undefined, { ps, inspect: () => `fid9\t${JSON.stringify(held)}\n` });
  for (held of [fwdLabels(OTHER, 'o1', 'into-1'), {}]) {
    assert.throws(() => manager.remove('o1', 'into-1'), (err) => err.code === 'runtime-ownership-collision');
    assert.equal(calls.filter(a => a[0] === 'rm').length, 0);
  }
});

// ─── Saved exposures: replayed under the current permission, ended with the installation ─────

/** A manager over a real state dir and an in-memory runtime; `held` = the apps that hold `apps.port` now. */
function stickyWorld(t, held) {
  const dataDir = mkdtempSync(join(tmpdir(), 'aura-ports-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const live = [];
  const gone = new Set();
  const lifetimes = new Map();
  const during = { expose: null }; // what happens while the runtime works on an exposure
  const endpoints = {
    list: () => [...live],
    expose: async (e) => { during.expose?.(e); const r = { ...e, containerName: `fwd-${e.ownerInstanceId}-${e.id}` }; live.push(r); return r; },
    remove: (name) => { live.splice(live.findIndex((e) => e.containerName === name), 1); },
  };
  const manager = new PortManager({
    dataDir, runner: { isRunning: () => true }, endpoints, registry: {},
    resolveRunningInstance: (appId) => ({ instanceId: appId }), mayExpose: (appId) => held.has(appId),
    owner: (id) => (gone.has(id) ? null : { appId: id.replace(/-\d+$/, ''), lifetime: lifetimes.get(id) ?? 'L1' }),
  });
  const warnings = [];
  t.mock.method(console, 'warn', (m) => warnings.push(m));
  t.mock.method(console, 'log', () => {});
  const file = (instanceId) => join(dataDir, 'aura', 'ports', '.state', `${instanceId}.json`);
  return { manager, live, warnings, file, gone, lifetimes, during, endpoints, ids: () => live.map((e) => `${e.ownerInstanceId}/${e.id}`).sort() };
}
const PUBLIC = { kind: 'host', sourceAppId: 'com.x.notes', sourcePort: 80, port: 8080, bindAddr: '0.0.0.0', sticky: true };
const PULLED = { kind: 'into', sourceAppId: 'com.x.db', sourcePort: 5432, sticky: true };

test('a saved exposure is replayed only while the app holds apps.port; the refusal is logged and a new grant brings it back', async t => {
  const held = new Set(['com.x.notes']);
  const w = stickyWorld(t, held);
  await w.manager.expose('com.x.notes', PUBLIC);
  await w.manager.expose('com.x.notes', PULLED);
  w.manager.removeAll('com.x.notes');
  assert.deepEqual(await w.manager.reapply('com.x.notes', 'com.x.notes'), { restored: 2, failed: 0 }, 'permitted: a restart keeps them');
  assert.deepEqual(w.ids(), ['com.x.notes/host-0.0.0.0-8080', 'com.x.notes/into-5432']);

  w.manager.removeAll('com.x.notes');
  held.clear();
  assert.deepEqual(await w.manager.reapply('com.x.notes', 'com.x.notes'), { restored: 0, failed: 0 });
  assert.deepEqual(w.ids(), [], 'revoked: nothing is exposed');
  assert.equal(w.warnings.length, 1);
  assert.match(w.warnings[0], /com\.x\.notes: not restoring host-0\.0\.0\.0-8080, into-5432: com\.x\.notes does not hold 'apps\.port' \(aura grant perms com\.x\.notes apps\.port\)/);

  held.add('com.x.notes');
  assert.equal((await w.manager.reapply('com.x.notes', 'com.x.notes')).restored, 2, 'granted again');
});

test('the permission is the app\'s, not the instance id\'s: a multi-instance app replays for each instance', async t => {
  const w = stickyWorld(t, new Set(['com.x.notes']));
  await w.manager.expose('com.x.notes-3', PULLED);
  w.manager.removeAll('com.x.notes-3');
  assert.equal((await w.manager.reapply('com.x.notes-3', 'com.x.notes')).restored, 1);
});

test('an old saved host exposure does not open at the start of its own app, permitted or not', async t => {
  const w = stickyWorld(t, new Set(['com.x.notes']));
  await w.manager.expose('com.x.notes', PUBLIC);
  w.manager.removeAll('com.x.notes');
  w.manager.opts.resolveRunningInstance = () => null; // its own instance is not `started` during the replay
  assert.deepEqual(await w.manager.reapply('com.x.notes', 'com.x.notes'), { restored: 0, failed: 1 });
  assert.deepEqual(w.ids(), []);
});

test('forgetApp ends the saved exposures of every instance of exactly that app', async t => {
  const w = stickyWorld(t, new Set(['com.x.notes', 'com.x.notes.pro', 'com.x.notes2']));
  const mine = ['com.x.notes', 'com.x.notes-1', 'com.x.notes-12'];
  const others = ['com.x.notes.pro', 'com.x.notes.pro-1', 'com.x.notes2'];
  for (const id of [...mine, ...others]) await w.manager.expose(id, PULLED);
  assert.equal(w.manager.forgetApp('com.x.notes'), 3);
  assert.deepEqual(mine.filter((id) => existsSync(w.file(id))), []);
  assert.deepEqual(others.filter((id) => existsSync(w.file(id))), others, 'apps whose id only starts the same keep theirs');
  for (const id of mine) w.manager.removeAll(id);
  assert.equal((await w.manager.reapply('com.x.notes', 'com.x.notes')).restored, 0, 'the next app under the id gets nothing');
  assert.equal(w.manager.forgetApp('com.x.notes'), 0, 'nothing left');
});

test('an exposure under way across an uninstall or a new run of the id is closed and saves nothing', async t => {
  const w = stickyWorld(t, new Set(['com.x.notes']));
  w.during.expose = () => { w.manager.forgetApp('com.x.notes'); w.gone.add('com.x.notes'); };
  await assert.rejects(w.manager.expose('com.x.notes', PULLED), /into-5432 was closed again: com\.x\.notes stopped meanwhile/);
  assert.deepEqual([w.ids(), existsSync(w.file('com.x.notes'))], [[], false]);
  w.gone.clear();
  w.during.expose = () => w.lifetimes.set('com.x.notes', 'L2');
  await assert.rejects(w.manager.expose('com.x.notes', PULLED), /stopped meanwhile/, 'the next app already runs under the id');
  assert.deepEqual([w.ids(), existsSync(w.file('com.x.notes'))], [[], false]);
});

test('a revoke while exposures are replayed ends the replay with nothing open', async t => {
  const held = new Set(['com.x.notes']);
  const w = stickyWorld(t, held);
  await w.manager.expose('com.x.notes', PULLED);
  await w.manager.expose('com.x.notes', { ...PULLED, sourcePort: 6379 });
  w.manager.removeAll('com.x.notes');
  w.during.expose = () => held.clear();
  assert.deepEqual(await w.manager.reapply('com.x.notes', 'com.x.notes'), { restored: 0, failed: 2 });
  assert.deepEqual(w.ids(), []);
  assert.ok(w.warnings.some((m) => /lost 'apps\.port' meanwhile/.test(m)), 'and said so');
});

test('revoke closes what one instance has open; a failed close or an unreadable runtime is an error, never silence', async t => {
  const w = stickyWorld(t, new Set(['com.x.notes', 'com.x.other']));
  await w.manager.expose('com.x.notes', PUBLIC);
  await w.manager.expose('com.x.notes', PULLED);
  await w.manager.expose('com.x.other', PULLED);
  const remove = w.endpoints.remove;
  w.endpoints.remove = (name) => { if (name.includes('host-')) throw new Error('docker says no'); remove(name); };
  assert.throws(() => w.manager.revoke('com.x.notes'), /still open on com\.x\.notes: host-0\.0\.0\.0-8080: docker says no/);
  assert.deepEqual(w.ids(), ['com.x.notes/host-0.0.0.0-8080', 'com.x.other/into-5432'], 'the others are closed all the same');
  w.endpoints.remove = remove;
  w.manager.revoke('com.x.notes');
  assert.deepEqual(w.ids(), ['com.x.other/into-5432']);
  assert.ok(existsSync(w.file('com.x.notes')), 'the declarations stay for a new grant');
  w.endpoints.list = (o) => { if (o?.strict) throw new Error("the port exposures can't be read"); return []; };
  assert.throws(() => w.manager.revoke('com.x.notes'), /can't be read/);
});

test('the runtime\'s strict list throws when Docker cannot be asked; the plain one stays []', t => {
  const { manager } = fixture(t, args => { if (args[0] === 'ps') throw dockerError('daemon is down'); });
  assert.deepEqual(manager.list(), []);
  assert.throws(() => manager.revoke('test.source'), /can't be read: daemon is down/);
});

test('the heartbeat closes what an app without apps.port still has open, and retries a failure after a pause', async t => {
  const held = new Set(['com.x.notes', 'com.x.other']);
  const w = stickyWorld(t, held);
  await w.manager.expose('com.x.notes', PULLED);
  await w.manager.expose('com.x.other', PULLED);
  const now = Date.now();
  w.manager.closeUnpermitted(now);
  assert.equal(w.live.length, 2, 'held: nothing closes');
  held.delete('com.x.notes');
  const remove = w.endpoints.remove;
  let tries = 0;
  w.endpoints.remove = () => { tries++; throw new Error('docker says no'); };
  w.manager.closeUnpermitted(now + 5_000);
  w.manager.closeUnpermitted(now + 10_000);
  assert.equal(tries, 1, 'a failing runtime is not asked every beat');
  assert.ok(w.warnings.some((m) => /com\.x\.notes does not hold 'apps\.port' any more, but: still open/.test(m)));
  w.endpoints.remove = remove;
  w.manager.closeUnpermitted(now + 40_000);
  assert.deepEqual(w.ids(), ['com.x.other/into-5432']);
});

test('the heartbeat after a kernel restart: survivors are read once; an app not seen with the permission gets a minute', async t => {
  const held = new Set();
  const w = stickyWorld(t, held);
  for (const id of ['com.x.lost', 'com.x.profile']) w.live.push({ id: 'into-1', ownerInstanceId: id, containerName: `f-${id}` });
  const now = Date.now();
  w.manager.closeUnpermitted(now);
  held.add('com.x.profile'); // the setup engine has recovered its profile
  w.manager.closeUnpermitted(now + 30_000);
  assert.equal(w.live.length, 2);
  w.manager.closeUnpermitted(now + 61_000);
  assert.deepEqual(w.ids(), ['com.x.profile/into-1']);
});
