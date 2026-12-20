// SidecarManager against a fake docker: the create argv (labels, network,
// identity + the sidecar's own token, no socket without the docker tool),
// adopt-on-equal-spec, recreate-on-change, cleanup when start fails or the
// runtime dies on boot, grandchild removal, reconcile after a shell restart,
// exec plumbing, and the app-managed name collision.
//
//   pnpm --filter @aura/core test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SidecarManager, ImageAuthError } from '../dist/app-manager/SidecarManager.js';
import { containerSidecars, execRefusedHint } from '../dist/runtimes/container/sidecars.js';
import { deriveScope } from '../dist/runtimes/container/ownership.js';
import { resolvePullCredential, sealedLoginValue } from '../dist/nexus/RegistryAuth.js';
import { InstanceTokens } from '../dist/app-manager/InstanceTokens.js';
import { OWNERSHIP_READ_KEYS, ownershipMetadata } from '../dist/runtimes/ownership.js';

const APP = 'io.test.app';
const INST = 'io.test.app-2';
/** D121: this installation's systemId, and another installation's. */
const SID = '11111111-2222-4333-8444-555555555555';
/** D121 O6: this installation's sidecar containers are named `aura-<scope>-<inst>--<name>`; `aura-<inst>--<name>` is their alias. */
const SC = `aura-${deriveScope(SID)}-`;
const OTHER = '99999999-2222-4333-8444-555555555555';
const own = (c) => OWNERSHIP_READ_KEYS.map((k) => c.labels[k] ?? '').join('\t');
/** The ownership labels of an OS sidecar `<parent>--<name>` of installation `systemId`. */
const sidecarLabels = (systemId, parent, name) => ownershipMetadata({ systemId, kind: 'sidecar', logical: `${parent}--${name}`, parent, app: APP });

/** In-memory docker: just enough of the CLI for SidecarManager. */
function fakeDocker(t, { failStart = false, dieOnBoot = false, missingImages = [], onCreate, onPull, imageUsers = {}, volumes = {} } = {}) {
  const containers = new Map();   // name → { id, state, labels, args }
  const calls = [];
  let nextId = 1;
  const byRef = (ref) => containers.get(ref) ?? [...containers.values()].find((c) => c.id === ref);
  const reply = (cb, code, stdout = '', stderr = '') => queueMicrotask(() => {
    if (code === 0) cb(null, stdout, stderr);
    else cb(Object.assign(new Error(stderr || 'failed'), { code }), stdout, stderr);
  });
  t.mock.method(childProcess, 'execFile', (cmd, args, _opts, cb) => {
    assert.equal(cmd, 'docker');
    calls.push(args);
    const [verb] = args;
    if (verb === 'volume') {
      // `volume inspect --format {{json .Labels}} <name>`: the volumes given (name → labels; null: no labels).
      const name = args.at(-1);
      const v = volumes[name];
      if (args[1] === 'inspect' && v?.__daemonError) reply(cb, 1, '', v.__daemonError);
      else if (args[1] === 'inspect' && v?.__raw !== undefined) reply(cb, 0, v.__raw);
      else if (args[1] === 'inspect' && name in volumes) reply(cb, 0, `${JSON.stringify(v)}\n`);
      else reply(cb, 1, '', `Error response from daemon: get ${name}: no such volume`);
    }
    else if (verb === 'image') {
      if (args.includes('{{.Id}}') && missingImages.includes(args.at(-1))) reply(cb, 1, '', 'No such image');
      else if (args.includes('{{.Config.User}}')) reply(cb, 0, `${imageUsers[args[2]] ?? ''}\n`);
      else reply(cb, 0, args.includes('{{.Id}}') ? 'sha256:x' : 'PATH=/usr/bin:/bin\n');
    }
    else if (verb === 'pull' || verb === '--config') {
      // `[--config <dir>] pull <image>`; onPull may answer for the registry.
      const r = onPull?.(args) ?? { code: 0 };
      const i = missingImages.indexOf(args.at(-1));
      if (r.code === 0 && i >= 0) missingImages.splice(i, 1);
      reply(cb, r.code, '', r.stderr ?? '');
    }
    else if (verb === 'inspect') {
      const ref = args[args.length - 1];
      if (args[2]?.startsWith('{{range .Config.Env}}')) { reply(cb, 0, 'PARENT_ONLY=yes\nK1=from-parent\nUNGRANTED_KEY=leaked-from-a-pre-C-container\n'); return { stdin: { end() {} } }; }
      const c = byRef(ref);
      if (!c) reply(cb, 1, '', `No such object: ${ref}`);
      else reply(cb, 0, `/${c.name}\t${c.state}\t${JSON.stringify(c.labels)}\t${c.restarts ?? 0}\t${c.id}\n`);
    } else if (verb === 'ps') {
      const filters = args.flatMap((a, i) => (args[i - 1] === '--filter' ? [a.replace(/^label=/, '')] : []));
      const match = [...containers.values()].filter((c) => filters.every((f) => {
        const [k, v] = f.split('=');
        return c.labels[k] === v;
      }));
      const fmt = args[args.indexOf('--format') + 1];
      if (args.includes('-aq')) reply(cb, 0, match.map((c) => c.id).join('\n'));
      else if (fmt?.includes('{{.State}}')) reply(cb, 0, match.map((c) => `${c.name}\t${c.state}\t${c.labels['aura.sidecar.spec']}\t${own(c)}`).join('\n'));
      else reply(cb, 1, '', `unexpected ps format ${fmt}`);
    } else if (verb === 'create') {
      const name = args[args.indexOf('--name') + 1];
      const labels = {};
      args.forEach((a, i) => { if (args[i - 1] === '--label') { const j = a.indexOf('='); labels[a.slice(0, j)] = a.slice(j + 1); } });
      const id = `id${nextId++}`;
      onCreate?.(name, args);
      containers.set(name, { id, name, state: 'created', labels, args, env: dockerEnv(args) });
      reply(cb, 0, `${id}\n`);
    } else if (verb === 'start') {
      const c = byRef(args[1]);
      if (failStart) reply(cb, 1, '', 'port is already allocated');
      else { c.state = dieOnBoot ? 'exited' : 'running'; reply(cb, 0); }
    } else if (verb === 'rm') {
      const c = byRef(args[args.length - 1]);
      if (c) containers.delete(c.name);
      reply(cb, 0);
    } else if (verb === 'logs') reply(cb, 0, 'boom: config missing\n');
    else if (verb === 'exec') reply(cb, args.includes('fail') ? 3 : 0, 'hi\n', '');
    else reply(cb, 0);
    return { stdin: { end() {} } };
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return { containers, calls };
}

/** P5-3: an installation's own app identity (B12: its home sidecars run as it). */
const APP_IDENTITY = { uid: 200001, gid: 200001, range: 'app' };

function fixture(t, opts = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'aura-sc-'));
  const tokens = new InstanceTokens(join(dataDir, 'aura', 'secrets', 'k'));
  const mountCalls = [];
  const services = [
    { name: 'box', image: 'alpine:3', command: ['sleep', 'infinity'], env: { A: '1' }, envInherit: ['CTX_KEY', 'K1', 'UNGRANTED_KEY'],
      volumes: [{ name: 'data', target: '/data' }], inheritIdentity: true, inheritMounts: true },
    ...(opts.services ?? []),
  ];
  const perms = opts.perms ?? [];
  // A toolchain mirror to hardlink from (tools tests).
  if (opts.mirror) {
    mkdirSync(join(dataDir, 'aura', 'toolchain', 'bin'), { recursive: true });
    for (const b of opts.mirror) writeFileSync(join(dataDir, 'aura', 'toolchain', 'bin', b), `#!/bin/sh\necho ${b}\n`);
  }
  const isolated = [];
  const runner = {
    sidecarRuntime: () => ({ dataDir, appDataVolume: 'appvol', network: 'aura-net',
      osApiBase: 'http://aura-shell:3000', shellHostname: 'aura-shell', systemTree: { kind: 'checkout', hostRoot: '/ws', nodeModulesVolume: 'nm' }, toolsMode: 'hardlink' }),
    mountRootDir: (k) => join(dataDir, 'aura', 'mounts', k),
    mountRootSubpath: (k) => `aura/mounts/${k}`,
    // D107: the instance network the runner would ensure (InstanceNetworks), recorded instead.
    isolatedNetwork: (id) => { isolated.push(id); return `aura-inst-${id}`; },
    toolsDir: (k) => join(dataDir, 'aura', 'runtime', k, 'tools'),
    clearToolsDir: (k) => rmSync(join(dataDir, 'aura', 'runtime', k, 'tools'), { recursive: true, force: true }),
  };
  const mgr = new SidecarManager({
    runner,
    workloads: containerSidecars(runner, { baseImage: 'aura-base', systemId: () => SID, ...(opts.claims ? { claims: () => new Set(opts.claims) } : {}) }),
    registry: { getById: (id) => (id === APP ? { id: APP, scopeId: opts.scopeId ?? 'system', services, tools: opts.appTools?.() ?? opts.tools ?? [], permissions: ['sidecars.spawn'] } : undefined) },
    permissions: { hasPermission: (_app, p) => perms.includes(p) },
    tokens,
    mounts: {
      reapplyConsumer: async (k, o) => { mountCalls.push(['reapply', k, o]); return { restored: 0, inherited: 0, failed: 0 }; },
      removeAll: (k) => mountCalls.push(['removeAll', k]),
      forgetConsumer: (k) => mountCalls.push(['forget', k]),
    },
    // Stream C: the parent's granted Context keys, and every Context key name.
    context: async () => ({ env: { CTX_KEY: 'ctx-value' }, known: new Set(['CTX_KEY', 'UNGRANTED_KEY']) }),
    instance: (id) => (id === INST ? { appId: APP, instanceDataDir: join(dataDir, 'scopes/users/default/apps', APP, INST), ...(opts.identity ? { identity: opts.identity } : {}) } : null),
    // B12b: the templates granted home.inherit.sidecar:<template>.
    ...(opts.homeGrants ? { homeInheritGranted: async (appId, template) => appId === APP && opts.homeGrants.includes(template) } : {}),
    // D65: the parent's App Home (AppManager.appHomeOf).
    appHome: async (id) => (opts.appHome !== undefined ? opts.appHome : id === INST ? {
      kind: 'app-global', hostPath: join(dataDir, 'aura/apphomes/inst-1/global'), volumeSubpath: 'aura/apphomes/inst-1/global',
      logicalPath: '/home/aura', uid: 200001, gid: 200001, mode: 0o700,
    } : null),
    ...(opts.pullCredential ? { pullCredential: opts.pullCredential } : {}),
    ...(opts.infraView ? { infraView: opts.infraView } : {}),
  });
  return { mgr, tokens, mountCalls, dataDir, perms };
}

const flag = (args, name) => args.flatMap((a, i) => (args[i - 1] === name ? [a] : []));
/**
 * The env docker gives a create, in its order: the env file (read while the
 * call runs; L5: never `-e K=V` for it), then every `-e`.
 */
const dockerEnv = (args) => [
  ...flag(args, '--env-file').flatMap((f) => readFileSync(f, 'utf-8').split('\n').filter(Boolean)),
  ...flag(args, '-e'),
];

test('spawn: labels, network, env order, own token, mount root, no socket', async (t) => {
  const d = fakeDocker(t);
  const { mgr, tokens, mountCalls } = fixture(t);
  const res = await mgr.spawn(INST, { template: 'box', env: { A: '2' } }, { instanceId: INST });
  assert.equal(res.created, true);
  assert.equal(res.sidecar.containerName, `${SC}${INST}--box`);
  assert.equal(res.sidecar.host, `aura-${INST}--box`, 'D121 O6: the app reaches it at its alias');
  const c = d.containers.get(`${SC}${INST}--box`);
  assert.equal(c.state, 'running');
  assert.equal(c.labels['aura.parent'], INST);
  assert.equal(c.labels['aura.app'], APP);
  assert.equal(c.labels['aura.service'], 'box');
  assert.equal(c.labels['aura.managed'], 'os');
  // D121 (F2): this installation's ownership labels, the parent as the lifecycle parent.
  assert.deepEqual(Object.fromEntries(Object.entries(c.labels).filter(([k]) => OWNERSHIP_READ_KEYS.includes(k))), sidecarLabels(SID, INST, 'box'));
  assert.equal(flag(c.args, '--network')[0], 'aura-net');
  assert.deepEqual(flag(c.args, '--cap-drop'), ['NET_RAW'], 'no raw sockets on a shell network (D88 S1)');
  const env = Object.fromEntries(c.env.map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
  assert.equal(env.A, '2', 'request env wins over the template');
  assert.equal(env.CTX_KEY, 'ctx-value', 'envInherit from OS Context');
  assert.equal(env.K1, 'from-parent', 'envInherit falls back to the app container env');
  assert.equal(env.UNGRANTED_KEY, undefined, 'a Context key the app does not hold never comes from its container env (stream C)');
  assert.equal(env.AURA_INSTANCE_ID, INST);
  assert.equal(env.AURA_SIDECAR_NAME, 'box');
  assert.deepEqual(tokens.verify(env.AURA_INSTANCE_TOKEN), { instanceId: INST, sidecar: 'box' }, 'the sidecar gets its OWN token');
  assert.ok(!c.args.some((a) => a.includes(env.AURA_INSTANCE_TOKEN)), 'L5: the token is in the env file, never on the command line');
  assert.ok(!c.args.includes('/var/run/docker.sock:/var/run/docker.sock'));
  assert.ok(flag(c.args, '--mount').some((m) => m.includes('target=/mnt/aura') && m.includes(`volume-subpath=aura/mounts/${INST}--box`)));
  assert.ok(flag(c.args, '--mount').some((m) => m.includes('target=/data') && m.includes('/.sidecars/box/data')));
  assert.deepEqual(mountCalls.at(-1), ['reapply', `${INST}--box`, { own: false, inherit: true, exclude: [], forceRo: false }]);
  assert.deepEqual(mgr.fanoutTargets(INST), [{ consumer: `${INST}--box`, exclude: [], forceRo: false }]);
  assert.equal(c.args.at(-3), 'alpine:3');
});

test('same spec → adopted (no create); changed spec → recreated, own mounts kept', async (t) => {
  const d = fakeDocker(t);
  const { mgr, mountCalls } = fixture(t);
  await mgr.spawn(INST, { template: 'box' }, { instanceId: INST });
  const creates = () => d.calls.filter((a) => a[0] === 'create').length;
  const again = await mgr.spawn(INST, { template: 'box' }, { instanceId: INST });
  assert.equal(again.created, false);
  assert.equal(creates(), 1);
  const changed = await mgr.spawn(INST, { template: 'box', env: { NEW: 'x' } }, { instanceId: INST });
  assert.equal(changed.created, true);
  assert.equal(creates(), 2);
  assert.ok(mountCalls.some((c) => c[0] === 'removeAll' && c[1] === `${INST}--box`), 'binds dropped, declarations kept');
  await assert.rejects(mgr.spawn(INST, { template: 'box', env: { NEW: 'y' }, replace: false }, { instanceId: INST }), /different spec/);
});

test('a failing start is cleaned up by container id', async (t) => {
  const d = fakeDocker(t, { failStart: true });
  const { mgr } = fixture(t);
  await assert.rejects(mgr.spawn(INST, { template: 'box' }, { instanceId: INST }), /port is already allocated/);
  assert.equal(d.containers.size, 0);
  assert.ok(d.calls.some((a) => a[0] === 'rm' && a.at(-1) === 'id1'));
});

test('a runtime that dies on boot fails the spawn with its logs and is removed', async (t) => {
  const d = fakeDocker(t, { dieOnBoot: true });
  const { mgr, tokens } = fixture(t);
  await assert.rejects(mgr.spawn(INST, { template: 'box' }, { instanceId: INST }), /exited right after start:\nboom: config missing/);
  assert.equal(d.containers.size, 0);
  assert.equal(tokens.hasNonce(INST, 'box'), false);
});

test('an exec refused under no-new-privileges (file capabilities in the image) is named, never weakened', () => {
  // Open WebUI's open-terminal: /app/entrypoint.sh runs a script whose interpreter /usr/local/bin/python3-ot has
  // cap_setgid=ep; under --cap-drop ALL + no-new-privileges execve answers EPERM (vm4, R4 RC6 triage).
  const words = '/app/entrypoint.sh: /usr/local/bin/x: /usr/local/bin/python3-ot: bad interpreter: Operation not permitted\n/app/entrypoint.sh: line 184: /usr/local/bin/x: Success';
  assert.match(execRefusedHint(words), /exec refused: .*file capabilities .*never grants .*--cap-drop ALL, no-new-privileges.*setcap -r/);
  assert.match(execRefusedHint('exec /usr/bin/foo: operation not permitted'), /exec refused/);
  assert.equal(execRefusedHint('boom: config missing'), '');
  assert.equal(execRefusedHint('open /data/x: permission denied'), '');
});

/** A template with a readiness path, and a fetch that never sees it ready. */
function readinessFixture(t, onProbe) {
  const f = fixture(t, { services: [{ name: 'web', image: 'alpine:3', port: 8080, readiness: { path: '/health', timeoutMs: 600_000 } }] });
  t.mock.method(globalThis, 'fetch', async (url) => { onProbe?.(String(url)); throw new TypeError('fetch failed'); });
  return f;
}

test('readiness: a crash-looping sidecar fails the spawn with its logs, not at the timeout', async (t) => {
  const d = fakeDocker(t);
  let crash = (c) => { c.restarts = 3; };
  const { mgr } = readinessFixture(t, () => crash(d.containers.get(`${SC}${INST}--web`)));
  const started = Date.now();
  await assert.rejects(mgr.spawn(INST, { template: 'web', wait: { ready: true } }, { instanceId: INST }),
    /io\.test\.app-2--web restarted 3 time\(s\) before it became ready:\nboom: config missing/);
  assert.ok(Date.now() - started < 5_000, 'failed fast');
  crash = (c) => { c.state = 'exited'; };   // restart policy "no": it just stops
  await assert.rejects(mgr.spawn(INST, { template: 'web', wait: { ready: true } }, { instanceId: INST }), /is exited before it became ready/);
});

test('readiness: the wait does not hold the per-container lock (remove and spawn go through)', async (t) => {
  const d = fakeDocker(t);
  let probing;
  const probed = new Promise((r) => { probing = r; });
  const { mgr } = readinessFixture(t, () => probing());
  const waiting = mgr.spawn(INST, { template: 'web', wait: { ready: true } }, { instanceId: INST });
  const outcome = waiting.then(() => 'ready', (e) => e.message);
  await probed;   // the first spawn now sits in its readiness wait
  const again = await mgr.spawn(INST, { template: 'web' }, { instanceId: INST });
  assert.equal(again.created, false, 'a second spawn adopts it at once');
  await mgr.remove(INST, 'web');   // would block for the readiness timeout under the lock
  assert.equal(d.containers.size, 0);
  assert.match(await outcome, /was removed before it became ready/);
});

test('remove deletes grandchildren, mounts and the token', async (t) => {
  const d = fakeDocker(t);
  const { mgr, tokens, mountCalls } = fixture(t);
  await mgr.spawn(INST, { template: 'box' }, { instanceId: INST });
  await mgr.spawn(INST, { template: 'box', suffix: 'kid' }, { instanceId: INST, sidecar: 'box' });
  assert.equal(d.containers.get(`${SC}${INST}--box-kid`).labels['aura.sidecar.owner'], 'box');
  await mgr.remove(INST, 'box');
  assert.equal(d.containers.size, 0);
  assert.equal(tokens.hasNonce(INST, 'box'), false);
  assert.ok(mountCalls.some((c) => c[0] === 'forget' && c[1] === `${INST}--box-kid`));
  assert.ok(mountCalls.some((c) => c[0] === 'forget' && c[1] === `${INST}--box`));
  await assert.rejects(mgr.remove(INST, 'box'), /no OS sidecar 'box'/);
});

test('reconcile re-learns live sidecars (token, fan-out) and reaps dead parents', async (t) => {
  const d = fakeDocker(t);
  const first = fixture(t);
  await first.mgr.spawn(INST, { template: 'box' }, { instanceId: INST });
  const env = d.containers.get(`${SC}${INST}--box`).env.find((kv) => kv.startsWith('AURA_INSTANCE_TOKEN='));
  const token = env.slice('AURA_INSTANCE_TOKEN='.length);
  const spec = (name, nonce) => JSON.stringify({ name, template: 'x', image: 'i', specHash: 'h', ...(nonce ? { nonce } : {}), mounts: { own: false, inherit: false, exclude: [], forceRo: false }, createdAt: '' });
  d.containers.set('aura-gone.app--x', { id: 'zz', name: 'aura-gone.app--x', state: 'running',
    labels: { ...sidecarLabels(SID, 'gone.app', 'x'), 'aura.managed': 'os', 'aura.sidecar.spec': spec('x') } });
  // D121 (F2): another installation's, a legacy unlabelled and a half-labelled OS sidecar with dead parents are
  // never reaped, and their nonces are never registered (F8).
  const half = { ...sidecarLabels(SID, 'gone.app', 'h') };
  delete half['aura.contract'];
  for (const [name, labels] of [['f', sidecarLabels(OTHER, 'gone.app', 'f')], ['l', { 'aura.parent': 'gone.app' }], ['h', half], ['g', sidecarLabels(OTHER, INST, 'g')]]) {
    d.containers.set(`aura-x--${name}`, { id: `foreign-${name}`, name: `aura-x--${name}`, state: 'running', labels: { ...labels, 'aura.managed': 'os', 'aura.sidecar.spec': spec(name, `n-${name}`) } });
  }

  // "Shell restart": fresh manager + fresh token memory, same key file.
  const tokens2 = new InstanceTokens(join(first.dataDir, 'aura', 'secrets', 'k'));
  const mgr2 = new SidecarManager({ ...first.mgr.opts, tokens: tokens2 });
  assert.equal(tokens2.verify(token), null);
  const res = await mgr2.reconcile(new Set([INST]));
  assert.deepEqual(res, { adopted: 1, reaped: 1 });
  assert.ok(!d.containers.has('aura-gone.app--x'));
  for (const name of ['f', 'l', 'h', 'g']) assert.ok(d.containers.has(`aura-x--${name}`), `${name} is not this installation's: untouched`);
  assert.ok(!d.calls.some((a) => a[0] === 'rm' && String(a.at(-1)).startsWith('foreign-')));
  assert.equal(tokens2.hasNonce(INST, 'g'), false, 'a foreign sidecar\'s nonce is never registered');
  assert.deepEqual(tokens2.verify(token), { instanceId: INST, sidecar: 'box' });
  assert.deepEqual(mgr2.liveConsumerKeys(), [`${INST}--box`]);
});

test('exec: -i only with stdin, exit codes pass through, cmd validated', async (t) => {
  const d = fakeDocker(t);
  const { mgr } = fixture(t);
  await mgr.spawn(INST, { template: 'box' }, { instanceId: INST });
  const ok = await mgr.exec(INST, 'box', { cmd: ['echo', 'hi'] });
  assert.deepEqual(ok, { exitCode: 0, stdout: 'hi\n', stderr: '', truncated: false, timedOut: false });
  assert.ok(!d.calls.at(-1).includes('-i'));
  await mgr.exec(INST, 'box', { cmd: ['cat'], stdin: 'x' });
  assert.ok(d.calls.at(-1).includes('-i'));
  assert.equal((await mgr.exec(INST, 'box', { cmd: ['fail'] })).exitCode, 3);
  await assert.rejects(mgr.exec(INST, 'box', { cmd: [] }), /non-empty array/);
  await assert.rejects(mgr.exec(INST, 'nope', { cmd: ['x'] }), /no OS sidecar/);
  await assert.rejects(mgr.exec(INST, 'box', { cmd: ['x'], stdin: 'y'.repeat(70_000) }), /64 KiB/);
});

test("a container of the same name that is not this installation's is never touched, takeover included (D121 F2)", async (t) => {
  const d = fakeDocker(t);
  const { mgr } = fixture(t);
  // An app-managed sibling (SDK docker mode: no ownership labels), a foreign OS sidecar, a legacy unlabelled one.
  for (const labels of [{ 'aura.parent': INST, 'aura.service': 'box' }, { ...sidecarLabels(OTHER, INST, 'box'), 'aura.managed': 'os' }, { 'aura.parent': INST, 'aura.managed': 'os' }]) {
    d.containers.set(`${SC}${INST}--box`, { id: 'held1', name: `${SC}${INST}--box`, state: 'running', labels });
    for (const takeover of [false, true]) {
      await assert.rejects(mgr.spawn(INST, { template: 'box', takeover }, { instanceId: INST }), (err) => err.code === 'runtime-ownership-collision');
      assert.equal(d.containers.get(`${SC}${INST}--box`).id, 'held1');
    }
    assert.equal(await mgr.get(INST, 'box'), null, 'not reported as an OS sidecar of this installation');
    await assert.rejects(mgr.remove(INST, 'box'), /no OS sidecar 'box'/);
    assert.equal(d.containers.get(`${SC}${INST}--box`).id, 'held1');
  }
  assert.ok(!d.calls.some((a) => a[0] === 'rm' && a.at(-1) === 'held1'));
});

test('no sidecar gets the docker socket, whatever the app\'s tools (J.7, stream C)', async (t) => {
  const d = fakeDocker(t);
  const svc = [{ name: 'sock', image: 'x:1', inheritDockerSocket: true, command: [], env: {}, volumes: [] }];
  await assert.rejects(fixture(t, { services: svc }).mgr.spawn(INST, { template: 'sock' }, { instanceId: INST }), /no sidecar gets the Docker socket/);
  await assert.rejects(fixture(t, { services: svc, tools: ['docker'] }).mgr.spawn(INST, { template: 'sock' }, { instanceId: INST }), /no sidecar gets the Docker socket/);
  assert.equal(d.containers.has(`${SC}${INST}--sock`), false);
});

test('a sidecar caller manages only its own subtree; sidecars.manageAll lifts that', async (t) => {
  fakeDocker(t);
  const { mgr, perms } = fixture(t);
  const app = { instanceId: INST };
  const agent = { instanceId: INST, sidecar: 'agent' };
  await mgr.spawn(INST, { template: 'box', name: 'agent' }, app);
  await mgr.spawn(INST, { template: 'box', name: 'sibling' }, app);
  await mgr.spawn(INST, { template: 'box', name: 'kid' }, agent);
  await mgr.spawn(INST, { template: 'box', name: 'grandkid' }, { instanceId: INST, sidecar: 'kid' });

  assert.deepEqual((await mgr.list(INST, agent)).map((s) => s.name).sort(), ['grandkid', 'kid']);
  assert.equal((await mgr.list(INST, app)).length, 4, 'the app sees everything');
  await mgr.authorize(INST, 'kid', agent);
  await mgr.authorize(INST, 'grandkid', agent);
  for (const other of ['sibling', 'agent']) {
    await assert.rejects(mgr.authorize(INST, other, agent), (e) => e.status === 403 && /only manage the sidecars it spawned/.test(e.message));
  }
  await assert.rejects(mgr.spawn(INST, { template: 'box', name: 'sibling', env: { X: '1' } }, agent),
    (e) => e.status === 403 && /may not replace 'sibling'/.test(e.message));
  await mgr.spawn(INST, { template: 'box', name: 'kid', env: { X: '1' } }, agent);   // its own: recreate is fine

  perms.push('sidecars.manageAll');
  await mgr.authorize(INST, 'sibling', agent);
  assert.equal((await mgr.list(INST, agent)).length, 4);
});

test('the limit counts running sidecars only (default 32 without the OS setting)', async (t) => {
  const d = fakeDocker(t);
  const saved = process.env.AURA_SIDECAR_MAX_PER_INSTANCE;
  process.env.AURA_SIDECAR_MAX_PER_INSTANCE = '2';
  t.after(() => { if (saved === undefined) delete process.env.AURA_SIDECAR_MAX_PER_INSTANCE; else process.env.AURA_SIDECAR_MAX_PER_INSTANCE = saved; });
  const { mgr } = fixture(t);
  await mgr.spawn(INST, { template: 'box', suffix: '1' }, { instanceId: INST });
  await mgr.spawn(INST, { template: 'box', suffix: '2' }, { instanceId: INST });
  await assert.rejects(mgr.spawn(INST, { template: 'box', suffix: '3' }, { instanceId: INST }), (e) => e.status === 429 && /limit 2/.test(e.message));
  d.containers.get(`${SC}${INST}--box-1`).state = 'exited';
  await mgr.spawn(INST, { template: 'box', suffix: '3' }, { instanceId: INST });
});

test('seed markers follow the data: shared dirs seed once, legacy volumes never, no volumes per name', async (t) => {
  const { dataDir } = fixture(t);
  const vol = (name, subpath) => ({ name, target: '/d', source: 'appvol', ...(subpath ? { subpath } : {}) });
  const spec = (name, volumes) => ({ name, volumes });
  const a = SidecarManager.seedMarker(dataDir, 'apps/x', spec('w-1', [vol('cache', 'apps/x/.sidecars/w/cache')]));
  const b = SidecarManager.seedMarker(dataDir, 'apps/x', spec('w-2', [vol('cache', 'apps/x/.sidecars/w/cache')]));
  const c = SidecarManager.seedMarker(dataDir, 'apps/x', spec('w-3', [vol('cache', 'apps/x/.sidecars/w-3/cache')]));
  assert.equal(a, b, 'two sidecars on the same shared dir share one marker');
  assert.notEqual(a, c);
  assert.equal(SidecarManager.seedMarker(dataDir, 'apps/x', spec('db', [{ name: 'data', target: '/d', source: 'aura-x-data' }])), null, 'legacy volume: already seeded');
  assert.match(SidecarManager.seedMarker(dataDir, 'apps/x', spec('plain', [])), /\.seeded\/name-plain$/);
});

test('prePull pulls only missing images of prePull templates', async (t) => {
  const d = fakeDocker(t, { missingImages: ['big:1', 'other:1'] });
  const { mgr } = fixture(t);
  await mgr.prePull({ id: APP, services: [
    { name: 'a', image: 'big:1', prePull: true }, { name: 'b', image: 'other:1' }, { name: 'c', image: 'alpine:3', prePull: true },
  ] });
  assert.deepEqual(d.calls.filter((a) => a[0] === 'pull').map((a) => a[1]), ['big:1']);
});

test('spawn and remove notify `changed` (AppManager refreshes its sidecar cache at once)', async (t) => {
  fakeDocker(t);
  const f = fixture(t);
  let n = 0;
  f.mgr.opts.changed = () => { n++; };
  await f.mgr.spawn(INST, { template: 'box' }, { instanceId: INST });
  assert.equal(n, 1);
  await f.mgr.spawn(INST, { template: 'box' }, { instanceId: INST });   // adopted: nothing changed
  assert.equal(n, 1);
  await f.mgr.remove(INST, 'box');
  assert.equal(n, 2);
});

test('inheritHome mounts the parent\'s App Home (D65) and sets HOME after the template env', async (t) => {
  const d = fakeDocker(t);
  const svc = [{ name: 'home', image: 'alpine:3', command: ['sleep', 'infinity'], env: { HOME: '/elsewhere' }, volumes: [], inheritHome: true }];
  await fixture(t, { services: svc, identity: APP_IDENTITY }).mgr.spawn(INST, { template: 'home' }, { instanceId: INST });
  const c = d.containers.get(`${SC}${INST}--home`);
  const mounts = flag(c.args, '--mount');
  assert.ok(mounts.some((m) => m === 'type=volume,source=appvol,target=/home/aura,volume-subpath=aura/apphomes/inst-1/global'), mounts.join(' | '));
  assert.ok(!mounts.some((m) => m.includes('aura/home/')), 'never a Private Home');
  const homes = c.env.filter((kv) => kv.startsWith('HOME='));
  assert.equal(homes.at(-1), 'HOME=/home/aura', 'the last HOME wins in docker');
  const plain = d.containers.get(`${SC}${INST}--box`);
  assert.equal(plain, undefined);
  await fixture(t).mgr.spawn(INST, { template: 'box' }, { instanceId: INST });
  assert.ok(!flag(d.containers.get(`${SC}${INST}--box`).args, '--mount').some((m) => m.includes('target=/home/aura')), 'no home without the flag');
});

test('inheritHome fails closed: no resolvable App Home, or a Private Home, creates no sidecar', async (t) => {
  const d = fakeDocker(t);
  const svc = [{ name: 'home', image: 'alpine:3', command: ['sleep', 'infinity'], volumes: [], inheritHome: true }];
  await assert.rejects(fixture(t, { services: svc, appHome: null, identity: APP_IDENTITY }).mgr.spawn(INST, { template: 'home' }, { instanceId: INST }), /inheritHome has nothing to mount/);
  const priv = { kind: 'private', hostPath: '/data/aura/home/default', volumeSubpath: 'aura/home/default', logicalPath: '/home/aura', uid: 1000, gid: 1000, mode: 0o700 };
  // D108 P9: a Private Home only for an authorized owner-environment sidecar of a Private Home instance (B12b: with the app identity).
  await assert.rejects(fixture(t, { services: svc, appHome: priv, identity: APP_IDENTITY }).mgr.spawn(INST, { template: 'home' }, { instanceId: INST }), /only an authorized owner-environment sidecar shares/);
  assert.equal(d.containers.get(`${SC}${INST}--home`), undefined);
});

// B12b (owner decision 7): a root installation's home sidecar only if granted for its template and
// installation, verifiably non-root and unable to escalate; otherwise refused with its D105 body.
test('B12b: a root installation\'s home sidecar fails closed (no grant; root user; no nosuid home here)', async (t) => {
  const d = fakeDocker(t, { imageUsers: { 'ghcr.io/x/nonroot:1': '1001:1001', 'ghcr.io/x/named:1': 'node' } });
  const svc = [
    { name: 'home', image: 'alpine:3', command: ['sleep', 'infinity'], volumes: [], inheritHome: true, inheritIdentity: true },
    { name: 'homeuser', image: 'alpine:3', command: [], volumes: [], inheritHome: true, user: '1000:1000' },
    { name: 'homeroot', image: 'alpine:3', command: [], volumes: [], inheritHome: true, user: '0:0' },
    { name: 'homenonroot', image: 'ghcr.io/x/nonroot:1', command: [], volumes: [], inheritHome: true },
    { name: 'homenamed', image: 'ghcr.io/x/named:1', command: [], volumes: [], inheritHome: true },
    { name: 'plain', image: 'alpine:3', command: ['sleep', 'infinity'], volumes: [] },
  ];
  const code = (p) => p.then(() => null, (e) => [e.status, e.body?.error]);
  // (b) no grant: refused before anything is pulled or made, whatever the user.
  const none = fixture(t, { services: svc });
  assert.deepEqual(await code(none.mgr.spawn(INST, { template: 'home' }, { instanceId: INST })), [403, 'sidecar-home-not-authorized']);
  assert.deepEqual(await code(none.mgr.spawn(INST, { template: 'homenonroot' }, { instanceId: INST })), [403, 'sidecar-home-not-authorized']);
  // A grant for another template does not count.
  const other = fixture(t, { services: svc, homeGrants: ['homeuser'] });
  assert.deepEqual(await code(other.mgr.spawn(INST, { template: 'home' }, { instanceId: INST })), [403, 'sidecar-home-not-authorized']);
  // (a) granted, but root: the image's empty user, an explicit 0:0, or a name that can't be verified.
  const f = fixture(t, { services: svc, homeGrants: ['home', 'homeuser', 'homeroot', 'homenonroot', 'homenamed'] });
  const forgot = [];
  const forget = f.tokens.forget.bind(f.tokens);
  f.tokens.forget = (i, sc) => { forgot.push(sc); return forget(i, sc); };
  for (const template of ['home', 'homeroot', 'homenamed']) {
    assert.deepEqual(await code(f.mgr.spawn(INST, { template }, { instanceId: INST })), [409, 'sidecar-home-root-user'], template);
  }
  // (c) granted and verifiably non-root (template user or image user), but no nosuid home on this runtime.
  for (const template of ['homeuser', 'homenonroot']) {
    assert.deepEqual(await code(f.mgr.spawn(INST, { template }, { instanceId: INST })), [409, 'sidecar-home-escalation'], template);
  }
  assert.ok(!d.calls.some((c) => c[0] === 'create'), 'nothing is created');
  assert.ok(forgot.includes('home'), 'its token is forgotten again');
  // A home sidecar made before B12b (same spec, running) is not adopted: it is removed and refused.
  const made = fixture(t, { services: svc, identity: APP_IDENTITY });
  await made.mgr.spawn(INST, { template: 'homenonroot' }, { instanceId: INST });
  assert.ok(d.containers.get(`${SC}${INST}--homenonroot`), 'made under an app identity');
  const label = d.containers.get(`${SC}${INST}--homenonroot`).labels['aura.sidecar.spec'];
  const rec = JSON.parse(label);
  const asRoot = fixture(t, { services: svc, homeGrants: ['homenonroot'] });
  // The same spec hash as a root installation computes it (the record does not carry the identity).
  assert.deepEqual(await code(asRoot.mgr.spawn(INST, { template: 'homenonroot' }, { instanceId: INST })), [409, 'sidecar-home-escalation']);
  assert.equal(d.containers.get(`${SC}${INST}--homenonroot`), undefined, `the old one (${rec.specHash}) is gone, not adopted`);
  // A sidecar without the home is not affected.
  await f.mgr.spawn(INST, { template: 'plain' }, { instanceId: INST });
  // Under an app identity the grant is not needed: the sidecar runs as the app.
  await fixture(t, { services: svc, identity: APP_IDENTITY }).mgr.spawn(INST, { template: 'home' }, { instanceId: INST });
  assert.ok(d.containers.get(`${SC}${INST}--home`));
});

// ─── Tools of a sidecar ──────────────────────────────────────────────────

const WORKER = { name: 'worker', image: 'alpine:3', command: ['sleep', 'infinity'], volumes: [], inheritIdentity: true, tools: ['jq'] };
const toolsOf = (dataDir, name) => {
  const dir = join(dataDir, 'aura', 'runtime', `${INST}--${name}`, 'tools');
  return existsSync(dir) ? readdirSync(dir).filter((n) => !n.startsWith('.')).sort() : null;
};

function toolsFixture(t, over = {}) {
  let appTools = over.appTools ?? ['bash', 'node', 'jq', 'git'];
  const f = fixture(t, {
    services: [WORKER, { name: 'plain', image: 'alpine:3', command: [], volumes: [] },
      { name: 'inh', image: 'alpine:3', command: [], volumes: [], inheritTools: true }, ...(over.services ?? [])],
    mirror: ['bash', 'node', 'jq', 'git', 'rg'],
    appTools: () => appTools,
    perms: over.perms ?? ['sidecars.tools'],
  });
  return { ...f, setAppTools: (v) => { appTools = v; } };
}

test('tools: own dir at /aura/my-tools (consumer key), provisioned before create', async (t) => {
  let atCreate = null;
  const d = fakeDocker(t, { onCreate: (name) => { if (name.endsWith('--worker')) atCreate = toolsOf(f.dataDir, 'worker'); } });
  const f = toolsFixture(t);
  await f.mgr.spawn(INST, { template: 'worker' }, { instanceId: INST });
  assert.deepEqual(atCreate, ['jq'], 'dir filled before docker create');
  const c = d.containers.get(`${SC}${INST}--worker`);
  const mounts = flag(c.args, '--mount');
  assert.ok(mounts.includes(`type=volume,source=appvol,target=/aura/my-tools,volume-subpath=aura/runtime/${INST}--worker/tools,readonly`), mounts.join(' | '));
  assert.ok(c.env.includes('PATH=/aura/my-tools:/usr/bin:/bin'));
  assert.equal(JSON.parse(c.labels['aura.sidecar.spec']).ownTools, true);
  // inheritTools keeps the app's dir; a plain template gets none.
  await f.mgr.spawn(INST, { template: 'inh' }, { instanceId: INST });
  assert.ok(flag(d.containers.get(`${SC}${INST}--inh`).args, '--mount').some((m) => m.includes(`volume-subpath=aura/runtime/${INST}/tools,`)));
  await f.mgr.spawn(INST, { template: 'plain' }, { instanceId: INST });
  assert.ok(!flag(d.containers.get(`${SC}${INST}--plain`).args, '--mount').some((m) => m.includes('/aura/my-tools')));
  assert.equal(toolsOf(f.dataDir, 'plain'), null);
});

test('tools: adopt re-provisions; runtime grants persist across a recreate; revoke and the template rule', async (t) => {
  const d = fakeDocker(t);
  const f = toolsFixture(t);
  await f.mgr.spawn(INST, { template: 'worker' }, { instanceId: INST });
  unlinkSync(join(f.dataDir, 'aura', 'runtime', `${INST}--worker`, 'tools', 'jq'));
  assert.equal((await f.mgr.spawn(INST, { template: 'worker' }, { instanceId: INST })).created, false);
  assert.deepEqual(toolsOf(f.dataDir, 'worker'), ['jq'], 'adopt refills the dir');

  const g = await f.mgr.grantTools(INST, 'worker', ['git', 'rg']);
  assert.deepEqual(g.granted, ['git', 'rg']);
  assert.deepEqual(g.effective, ['git', 'jq']);
  assert.deepEqual(g.ignored, ['rg'], 'the app does not hold rg');
  assert.deepEqual(toolsOf(f.dataDir, 'worker'), ['git', 'jq'], 'live, no recreate');
  assert.equal(d.calls.filter((a) => a[0] === 'create').length, 1);

  // Recreate (changed spec): the grants come back.
  assert.equal((await f.mgr.spawn(INST, { template: 'worker', env: { X: '1' } }, { instanceId: INST })).created, true);
  assert.deepEqual(toolsOf(f.dataDir, 'worker'), ['git', 'jq']);
  assert.deepEqual((await f.mgr.listTools(INST, 'worker')).runtime, ['git', 'rg']);

  const r = await f.mgr.revokeTools(INST, 'worker', ['git']);
  assert.deepEqual(r.revoked, ['git']);
  assert.deepEqual(toolsOf(f.dataDir, 'worker'), ['jq']);
  await assert.rejects(f.mgr.revokeTools(INST, 'worker', ['jq']), (e) => e.status === 409 && /from template 'worker'.*--template worker/.test(e.message));
  await assert.rejects(f.mgr.grantTools(INST, 'worker', ['#']), (e) => e.status === 400);
  await assert.rejects(f.mgr.grantTools(INST, 'worker', ['../x']), (e) => e.status === 400);

  await f.mgr.spawn(INST, { template: 'plain' }, { instanceId: INST });
  await assert.rejects(f.mgr.grantTools(INST, 'plain', ['jq']), (e) => e.status === 409 && /tools: \[\]/.test(e.message));
  assert.deepEqual(await f.mgr.listTools(INST, 'plain'), { own: false, inherited: false, template: [], runtime: [], effective: [], ignored: [] });
  await assert.rejects(f.mgr.listTools(INST, 'nope'), (e) => e.status === 404);
});

test('tools: the app revoking a tool takes it from the sidecar (refreshTools)', async (t) => {
  fakeDocker(t);
  const f = toolsFixture(t);
  await f.mgr.spawn(INST, { template: 'worker' }, { instanceId: INST });
  await f.mgr.grantTools(INST, 'worker', ['git']);
  f.setAppTools(['bash', 'git']);
  assert.deepEqual(f.mgr.refreshTools(INST), ['worker']);
  assert.deepEqual(toolsOf(f.dataDir, 'worker'), ['git']);
  f.setAppTools(['bash', 'git', 'jq']);
  f.mgr.refreshTools(INST);
  assert.deepEqual(toolsOf(f.dataDir, 'worker'), ['git', 'jq'], 'and gives it back when the app holds it again');
});

test('tools: cleanup on remove, on instance stop (not on a crash), and when reconcile reaps', async (t) => {
  const d = fakeDocker(t);
  const f = toolsFixture(t);
  const state = (n) => join(f.dataDir, 'aura', 'runtime', '.state', `${INST}--${n}.tools.json`);
  await f.mgr.spawn(INST, { template: 'worker' }, { instanceId: INST });
  await f.mgr.grantTools(INST, 'worker', ['git']);
  assert.ok(existsSync(state('worker')));
  await f.mgr.remove(INST, 'worker');
  assert.equal(toolsOf(f.dataDir, 'worker'), null);
  assert.equal(existsSync(state('worker')), false);

  await f.mgr.spawn(INST, { template: 'worker', name: 'w2' }, { instanceId: INST });
  await f.mgr.grantTools(INST, 'w2', ['git']);
  // A crash (removeAll) keeps the grants for the respawn; a stop (forget) drops them.
  f.mgr.removeAll(INST);
  assert.ok(existsSync(state('w2')));
  f.mgr.forget(INST);
  d.containers.delete(`${SC}${INST}--w2`);   // the reaper's part (reapSiblingsOf)
  assert.equal(toolsOf(f.dataDir, 'w2'), null);
  assert.equal(existsSync(state('w2')), false);

  // Shell restart: a live parent re-provisions, a dead one is reaped with its tools.
  await f.mgr.spawn(INST, { template: 'worker', name: 'w3' }, { instanceId: INST });
  unlinkSync(join(f.dataDir, 'aura', 'runtime', `${INST}--w3`, 'tools', 'jq'));
  await f.mgr.reconcile(new Set([INST]));
  assert.deepEqual(toolsOf(f.dataDir, 'w3'), ['jq']);
  assert.deepEqual(f.mgr.refreshTools(INST), ['w3'], 'reconcile tracks own-tools sidecars for refresh');
  await f.mgr.reconcile(new Set());
  assert.equal(toolsOf(f.dataDir, 'w3'), null);
  assert.equal(d.containers.size, 0);
});

test('tools: own tools need sidecars.tools — spawn 403s, inheritTools does not; a revoked permission empties the dir', async (t) => {
  const d = fakeDocker(t);
  const f = toolsFixture(t, { perms: [], services: [{ name: 'empty', image: 'alpine:3', command: [], volumes: [], tools: [] }] });
  for (const template of ['worker', 'empty']) {
    await assert.rejects(f.mgr.spawn(INST, { template }, { instanceId: INST }),
      (e) => e.status === 403 && /needs 'sidecars\.tools'.*aura grant perms io\.test\.app sidecars\.tools/.test(e.message), template);
  }
  assert.equal(d.calls.filter((a) => a[0] === 'create').length, 0);
  assert.equal((await f.mgr.spawn(INST, { template: 'inh' }, { instanceId: INST })).created, true, 'inheritTools is unchanged');

  f.perms.push('sidecars.tools');
  await f.mgr.spawn(INST, { template: 'worker' }, { instanceId: INST });
  assert.deepEqual(toolsOf(f.dataDir, 'worker'), ['jq']);
  f.perms.length = 0;                                  // permission revoked
  f.mgr.refreshTools(INST);
  assert.deepEqual(toolsOf(f.dataDir, 'worker'), [], 'nothing provisioned without the permission');
  const view = await f.mgr.listTools(INST, 'worker');
  assert.equal(view.needsPermission, 'sidecars.tools');
  assert.deepEqual(view.effective, []);
  await assert.rejects(f.mgr.grantTools(INST, 'worker', ['git']), (e) => e.status === 403);
  // Adopt re-checks it too (the spec resolves again).
  await assert.rejects(f.mgr.spawn(INST, { template: 'worker' }, { instanceId: INST }), (e) => e.status === 403);
  // …and so does reconcile after a shell restart.
  writeFileSync(join(f.dataDir, 'aura', 'runtime', `${INST}--worker`, 'tools', 'stale'), '');
  await f.mgr.reconcile(new Set([INST]));
  assert.deepEqual(toolsOf(f.dataDir, 'worker'), []);
});

test('tools at spawn: initial runtime grants, not in the hash, merged on adopt, undone when the spawn fails', async (t) => {
  const d = fakeDocker(t);
  const f = toolsFixture(t);
  const state = join(f.dataDir, 'aura', 'runtime', '.state', `${INST}--worker.tools.json`);
  const grants = () => (existsSync(state) ? JSON.parse(readFileSync(state, 'utf-8')) : []);

  const r = await f.mgr.spawn(INST, { template: 'worker', tools: ['git', 'jq', 'rg'] }, { instanceId: INST });
  assert.equal(r.created, true);
  assert.deepEqual(r.tools, { effective: ['git', 'jq'], ignored: ['rg'] });
  assert.deepEqual(grants(), ['git', 'rg'], "the template's own jq is not copied into the runtime grants");
  assert.deepEqual(toolsOf(f.dataDir, 'worker'), ['git', 'jq'], 'in place before the container starts');
  const hash = r.sidecar.specHash;

  // Same spec + other tools → adopted (tools are not part of the spec), merged.
  const again = await f.mgr.spawn(INST, { template: 'worker', tools: ['node'] }, { instanceId: INST });
  assert.equal(again.created, false);
  assert.equal(again.sidecar.specHash, hash);
  assert.deepEqual(again.tools, { effective: ['git', 'jq', 'node'], ignored: ['rg'] });
  assert.deepEqual(grants(), ['git', 'rg', 'node']);
  assert.equal(d.calls.filter((a) => a[0] === 'create').length, 1);
  // Without tools: adopt keeps what it has.
  assert.deepEqual((await f.mgr.spawn(INST, { template: 'worker' }, { instanceId: INST })).tools.effective, ['git', 'jq', 'node']);

  await assert.rejects(f.mgr.spawn(INST, { template: 'plain', tools: ['jq'] }, { instanceId: INST }),
    (e) => e.status === 409 && /declares no tools.*"tools": \[\]/.test(e.message));
  await assert.rejects(f.mgr.spawn(INST, { template: 'worker', tools: ['#'] }, { instanceId: INST }), (e) => e.status === 400);
  assert.equal((await f.mgr.spawn(INST, { template: 'plain' }, { instanceId: INST })).tools, undefined);
});

test('tools at spawn: a failed start leaves no grants behind', async (t) => {
  fakeDocker(t, { failStart: true });
  const f = toolsFixture(t);
  await assert.rejects(f.mgr.spawn(INST, { template: 'worker', tools: ['git'] }, { instanceId: INST }));
  assert.equal(existsSync(join(f.dataDir, 'aura', 'runtime', '.state', `${INST}--worker.tools.json`)), false);
});

// ─── Private sidecar images: the install source's registry login ──────────

// The app io.test.app was installed from source `acme` (prefix team/apps): its artifact repo is
// registry.acme.com/team/apps/io.test.app; its runtime image lives inside it (GitLab: <project>/runtime).
const PRIVATE = 'registry.acme.com/team/apps/io.test.app/runtime:1';
const SECRET = 'dt-s3cret-Pw';
const SECRET_B64 = Buffer.from(`deploy-token:${SECRET}`).toString('base64');

/** Sources as Nexus keeps them: `acme` (the app's source) and `other`, both with a login. */
const SOURCES = { sources: [
  { kind: 'oci', name: 'acme',  url: 'https://registry.acme.com', appRepoPrefix: 'team/apps', priority: 1, auth: { type: 'basic', username: 'deploy-token', secret: 'NEXUS_SRC_ACME_PASSWORD' } },
  { kind: 'oci', name: 'other', url: 'https://registry.other.io', priority: 2, auth: { type: 'basic', username: 'deploy-token', secret: 'NEXUS_SRC_OTHER_PASSWORD' } },
] };
const SEALED = { NEXUS_SRC_ACME_PASSWORD: sealedLoginValue('registry.acme.com', SECRET), NEXUS_SRC_OTHER_PASSWORD: sealedLoginValue('registry.other.io', SECRET) };
const ORIGIN = { id: APP, source: 'index', ref: APP, sourceName: 'acme' };
/** AppManager.pullCredentialFor with a fixed install origin. */
const credentialFrom = (origin, asked = []) => (appId, image) => {
  asked.push([appId, image]);
  return resolvePullCredential(origin, image, { sources: async () => SOURCES, secret: async (k) => SEALED[k] ?? null });
};

/** Records each pull: its argv, and the docker config it was given (read while the pull runs). */
function pullRecorder(answer = () => ({ code: 0 })) {
  const pulls = [];
  return {
    pulls,
    onPull: (args) => {
      const dir = args[0] === '--config' ? args[1] : null;
      const file = dir ? join(dir, 'config.json') : null;
      pulls.push({
        args: [...args], dir,
        config: file ? JSON.parse(readFileSync(file, 'utf-8')) : null,
        dirMode: dir ? statSync(dir).mode & 0o777 : null,
        fileMode: file ? statSync(file).mode & 0o777 : null,
      });
      return answer(args);
    },
  };
}

/** console.log/warn/error output while `fn` runs. */
async function captureConsole(t, fn) {
  const lines = [];
  for (const m of ['log', 'warn', 'error']) t.mock.method(console, m, (...a) => { lines.push(a.map(String).join(' ')); });
  try { return { result: await fn(), lines }; } finally { for (const m of ['log', 'warn', 'error']) console[m].mock?.restore?.(); }
}

const privateBox = { name: 'priv', image: PRIVATE, command: ['sleep', 'infinity'], env: { MODE: 'x' } };
const noSecret = (text, what) => assert.ok(!text.includes(SECRET) && !text.includes(SECRET_B64), `no secret in ${what}`);

test('private image: pulled with the install source login in a temp docker config, never in argv/env, removed afterwards', async (t) => {
  const rec = pullRecorder();
  const d = fakeDocker(t, { missingImages: [PRIVATE], onPull: rec.onPull });
  const asked = [];
  const { mgr } = fixture(t, { services: [privateBox], pullCredential: credentialFrom(ORIGIN, asked) });
  await mgr.spawn(INST, { template: 'priv' }, { instanceId: INST });
  assert.deepEqual(asked, [[APP, PRIVATE]], 'asked for this image, on behalf of this app');
  assert.equal(rec.pulls.length, 1);
  const [p] = rec.pulls;
  assert.deepEqual(p.args, ['--config', p.dir, 'pull', PRIVATE]);
  assert.deepEqual(Object.keys(p.config.auths), ['registry.acme.com'], 'only the image host is in the config');
  assert.equal(Buffer.from(p.config.auths['registry.acme.com'].auth, 'base64').toString(), `deploy-token:${SECRET}`);
  assert.equal(p.dirMode, 0o700);
  assert.equal(p.fileMode, 0o600);
  assert.equal(existsSync(p.dir), false, 'the temp config is removed after the pull');
  // Nothing of it reaches the sidecar: not its create argv (env, labels, mounts), not any other docker call.
  for (const args of d.calls) noSecret(args.join(' '), 'a docker argv');
  const c = d.containers.get(`${SC}${INST}--priv`);
  assert.ok(c, 'the sidecar was created');
  assert.ok(!c.args.some((a) => a.includes('regauth') || a.includes('.docker')), 'no auth file mounted into the sidecar');
});

test('private image: foreign host, foreign repository, another source or no source pulls anonymously', async (t) => {
  const rec = pullRecorder();
  const foreignHost = 'registry.other.io/team/apps/io.test.app/runtime:1';   // other's host has a login: not borrowed
  const foreignRepo = 'registry.acme.com/team/apps/io.other.app/runtime:1'; // another app's repo on the same source
  const outsidePrefix = 'registry.acme.com/someone/else:1';
  fakeDocker(t, { missingImages: [foreignHost, foreignRepo, outsidePrefix, 'alpine:3.20', PRIVATE], onPull: rec.onPull });
  const a = fixture(t, { pullCredential: credentialFrom(ORIGIN) });
  await a.mgr.prePull({ id: APP, services: [foreignHost, foreignRepo, outsidePrefix, 'alpine:3.20'].map((image, i) => ({ name: `s${i}`, image, prePull: true })) });
  // A copy Nexus did not install (aura dev new / clone): no origin → anonymous even for its own repo path.
  const b = fixture(t, { pullCredential: credentialFrom(null) });
  await b.mgr.prePull({ id: APP, services: [{ name: 'p', image: PRIVATE, prePull: true }] });
  assert.deepEqual(rec.pulls.map((p) => p.args), [['pull', foreignHost], ['pull', foreignRepo], ['pull', outsidePrefix], ['pull', 'alpine:3.20'], ['pull', PRIVATE]]);
});

test('private image: a token without read access fails closed as image_auth naming the source, no secret anywhere, temp config removed', async (t) => {
  // GitLab's answer for a deploy token without read_registry; the registry even echoes the credentials back.
  const rec = pullRecorder(() => ({ code: 1, stderr: `Error response from daemon: error from registry: denied: access forbidden (${SECRET} ${SECRET_B64})` }));
  const d = fakeDocker(t, { missingImages: [PRIVATE], onPull: rec.onPull });
  const { mgr } = fixture(t, { services: [privateBox], pullCredential: credentialFrom(ORIGIN) });
  const { lines } = await captureConsole(t, async () => {
    await assert.rejects(mgr.spawn(INST, { template: 'priv' }, { instanceId: INST }), (err) => {
      assert.ok(err instanceof ImageAuthError);
      assert.equal(err.code, 'image_auth');
      assert.equal(err.status, 502);
      assert.match(err.message, /^image_auth: the login of Nexus source 'acme' may not read registry\.acme\.com\/team\/apps\/io\.test\.app\/runtime/);
      assert.match(err.message, /read_registry/);
      assert.match(err.message, /aura nexus registry login acme/);
      noSecret(err.message, 'the error');
      return true;
    });
    // prePull logs the same failure: no secret in the log either.
    await mgr.prePull({ id: APP, services: [{ ...privateBox, prePull: true }] });
  });
  assert.equal(rec.pulls.length, 2);
  for (const p of rec.pulls) assert.equal(existsSync(p.dir), false, 'the temp config is removed after a failed pull');
  assert.ok(lines.some((l) => l.includes('image_auth')), 'prePull logged the failure');
  for (const l of lines) noSecret(l, `the log line ${l}`);
  assert.equal(d.containers.size, 0, 'nothing was created');
});

test('a rejected login and an anonymous refusal are image_auth with their own advice; other pull failures stay plain', async (t) => {
  let answer = { code: 1, stderr: 'Error response from daemon: Head "https://registry.acme.com/v2/…": unauthorized: HTTP Basic: Access denied' };
  fakeDocker(t, { missingImages: [PRIVATE], onPull: () => answer });
  const withCred = fixture(t, { services: [privateBox], pullCredential: credentialFrom(ORIGIN) });
  await assert.rejects(withCred.mgr.spawn(INST, { template: 'priv' }, { instanceId: INST }),
    (err) => err instanceof ImageAuthError && /rejected the login of Nexus source 'acme'/.test(err.message));
  answer = { code: 1, stderr: 'Error response from daemon: error from registry: access forbidden' };
  const anon = fixture(t, { services: [privateBox] });
  await assert.rejects(anon.mgr.spawn(INST, { template: 'priv' }, { instanceId: INST }),
    (err) => err instanceof ImageAuthError && /without a login/.test(err.message) && /aura nexus registry login <source>/.test(err.message));
  answer = { code: 1, stderr: 'Error response from daemon: manifest unknown' };
  await assert.rejects(anon.mgr.spawn(INST, { template: 'priv' }, { instanceId: INST }),
    (err) => !(err instanceof ImageAuthError) && /docker pull .*manifest unknown/.test(err.message));
});

// L5 (Sentinel snapshot, security fix): a sidecar's env (template env, inherited
// Context keys, its token) and an exec's env never travel as `-e K=V`: the
// create, the seed and the exec each hand docker an env file (envFile.ts).
test('L5: no secret, Context value or token on any docker command line (create, seed, exec)', async (t) => {
  const d = fakeDocker(t);
  const CANARY = 'canary-not-a-real-value';
  const svc = [{ name: 'db', image: 'postgres:16', command: [], env: { POSTGRES_PASSWORD: CANARY }, envInherit: ['CTX_KEY'],
    volumes: [{ name: 'pg', target: '/var/lib/postgresql/data' }], seed: { command: ['init-db'] }, inheritIdentity: true }];
  const { mgr } = fixture(t, { services: svc });
  await mgr.spawn(INST, { template: 'db' }, { instanceId: INST });
  await mgr.exec(INST, 'db', { cmd: ['psql'], env: { PGPASSWORD: CANARY } });
  const c = d.containers.get(`${SC}${INST}--db`);
  const token = c.env.find((kv) => kv.startsWith('AURA_INSTANCE_TOKEN=')).slice('AURA_INSTANCE_TOKEN='.length);
  assert.ok(c.env.includes(`POSTGRES_PASSWORD=${CANARY}`) && c.env.includes('CTX_KEY=ctx-value'), 'the values reach the sidecar');
  for (const call of d.calls) {
    for (const a of call) for (const x of [CANARY, 'ctx-value', token]) assert.ok(!String(a).includes(x), `on the command line: ${call.join(' ')}`);
  }
  assert.deepEqual(d.calls.filter((a) => a[1] === '--env-file').map((a) => a[0]).sort(), ['create', 'exec', 'run'], 'create, seed and exec each use an env file');
  for (const a of d.calls.filter((x) => x[1] === '--env-file')) assert.ok(!existsSync(a[2]), 'the env file is removed after the call');
});

test('D94 fail closed: an unreadable infrastructure render refuses the sidecar spawn (D105 code + fix), nothing is created', async (t) => {
  const d = fakeDocker(t);
  const broken = Object.assign(new Error('the rendered infrastructure config (sha256:ab) is tampered'), { code: 'infra-not-propagated' });
  const { mgr } = fixture(t, { infraView: async () => { throw broken; } });
  await assert.rejects(mgr.spawn(INST, { template: 'box' }, { instanceId: INST }), (e) => e.code === 'infra-not-propagated'
    && e.status === 503 && /sidecar 'box' of io\.test\.app not started/.test(e.message) && /tampered/.test(e.message)
    && e.body?.error === 'infra-not-propagated' && /aura admin infra doctor/.test(e.body?.hint));
  assert.equal(d.containers.has(`${SC}${INST}--box`), false, 'no sidecar without its infrastructure defaults');
  // A refusal that names its own code and fix (a DNS share the runtime can't take) keeps them.
  const dns = Object.assign(new Error('m'), { code: 'infra-network-unsupported', fix: 'drop network.hosts' });
  const { mgr: m2 } = fixture(t, { infraView: async () => { throw dns; } });
  await assert.rejects(m2.spawn(INST, { template: 'box' }, { instanceId: INST }), (e) => e.code === 'infra-network-unsupported' && e.body.hint === 'drop network.hosts');
  // No config (null): the spawn goes ahead exactly as before.
  const { mgr: m3 } = fixture(t, { infraView: async () => null });
  assert.equal((await m3.spawn(INST, { template: 'box' }, { instanceId: INST })).created, true);
});

// ─── D121 F1 (C18 P2): the per-app sidecar volume, owned only ──────────────────
// Lookup order: the scoped `aura-<scope>-aura-<appId>-<vol>` when owned; else the unscoped legacy volume when owned
// or D-6 claimed; else (neither exists) the subpath; else refused (D105), never mounted, never an empty subpath.

const LEGACY_VOL = `aura-${APP}-data`;
const SCOPED_VOL = `aura-${deriveScope(SID)}-${LEGACY_VOL}`;
/** The labels the D121 migration gives its scoped copy (migrate-d121.mjs ownershipLabels, logical without the scope). */
const volLabels = (systemId, logical = LEGACY_VOL) => ownershipMetadata({ systemId, kind: 'volume', logical });
const dataMount = (d) => flag(d.containers.get(`${SC}${INST}--box`).args, '--mount').find((m) => m.includes('target=/data,') || m.endsWith('target=/data'));
const spawnBox = async (t, volumes, opts = {}) => {
  const d = fakeDocker(t, { volumes });
  const { mgr } = fixture(t, opts);
  return { d, spawn: () => mgr.spawn(INST, { template: 'box' }, { instanceId: INST }) };
};
const refusedWith = (code, re) => (e) => e?.name === 'RuntimeOwnershipError' && e.code === code && re.test(e.message) && /aura runtime/.test(e.hint);

test('P2: the owned scoped volume is mounted', async (t) => {
  const { d, spawn } = await spawnBox(t, { [SCOPED_VOL]: volLabels(SID) });
  await spawn();
  assert.match(dataMount(d), new RegExp(`source=${SCOPED_VOL}(,|$)`));
});

test('P2: an owned (labelled) legacy volume is mounted when no scoped one exists', async (t) => {
  const { d, spawn } = await spawnBox(t, { [LEGACY_VOL]: volLabels(SID) });
  await spawn();
  assert.match(dataMount(d), new RegExp(`source=${LEGACY_VOL}(,|$)`));
});

test('P2: an unlabelled legacy volume recorded in the D-6 claim is mounted', async (t) => {
  const { d, spawn } = await spawnBox(t, { [LEGACY_VOL]: null }, { claims: [`volume:${LEGACY_VOL}`] });
  await spawn();
  assert.match(dataMount(d), new RegExp(`source=${LEGACY_VOL}(,|$)`));
});

test("P2: a legacy volume labelled for another installation is refused (D105), nothing is created", async (t) => {
  const { d, spawn } = await spawnBox(t, { [LEGACY_VOL]: volLabels(OTHER) });
  await assert.rejects(spawn(), refusedWith('runtime-ownership-foreign', new RegExp(LEGACY_VOL)));
  assert.equal(d.calls.some((a) => a[0] === 'create' || a[0] === 'run'), false);
});

test('P2: an unlabelled, unclaimed legacy volume is refused (runtime-ownership-ambiguous, hint aura runtime adopt)', async (t) => {
  const { d, spawn } = await spawnBox(t, { [LEGACY_VOL]: null });
  await assert.rejects(spawn(), (e) => refusedWith('runtime-ownership-ambiguous', /unlabelled/)(e) && /aura runtime adopt/.test(e.hint)
    && e.resource?.ref === `volume:${LEGACY_VOL}`);
  assert.equal(d.calls.some((a) => a[0] === 'create'), false);
});

test('P2: an unowned scoped volume (own systemId, incomplete or other logical) is refused, not skipped', async (t) => {
  const { spawn } = await spawnBox(t, { [SCOPED_VOL]: volLabels(SID, 'aura-other.app-data') });
  await assert.rejects(spawn(), refusedWith('runtime-ownership-ambiguous', /logical-mismatch/));
  const { spawn: spawn2 } = await spawnBox(t, { [SCOPED_VOL]: { 'aura.system-id': SID } });
  await assert.rejects(spawn2(), refusedWith('runtime-ownership-ambiguous', new RegExp(SCOPED_VOL)));
});

test('P2: neither volume exists → the subpath of the app data volume', async (t) => {
  const { d, spawn } = await spawnBox(t, {});
  await spawn();
  const m = dataMount(d);
  assert.match(m, /source=appvol/);
  assert.match(m, /\/\.sidecars\/box\/data/);
});

test('P2: a migrated install (owned scoped copy + unlabelled original) mounts the copy, never the rollback original', async (t) => {
  const { d, spawn } = await spawnBox(t, { [SCOPED_VOL]: volLabels(SID), [LEGACY_VOL]: null });
  await spawn();
  assert.match(dataMount(d), new RegExp(`source=${SCOPED_VOL}(,|$)`));
  const touching = d.calls.filter((a) => a[0] !== 'volume' && a.some((x) => x.includes(`source=${LEGACY_VOL},`) || x.endsWith(`source=${LEGACY_VOL}`) || x === LEGACY_VOL || x.startsWith(`${LEGACY_VOL}:`)));
  assert.deepEqual(touching, [], 'the unscoped original is never mounted (no create, seed or run names it)');
});

test('P2: a suffixed sidecar never looks at the per-app volumes (subpath, no probe)', async (t) => {
  const d = fakeDocker(t, { volumes: { [LEGACY_VOL]: null } });
  const { mgr } = fixture(t);
  await mgr.spawn(INST, { template: 'box', suffix: 'a1' }, { instanceId: INST });
  assert.equal(d.calls.some((a) => a[0] === 'volume'), false);
});

test('P2: a daemon failure on the volume probe refuses (runtime-unreachable), never reads as absent, nothing runs', async (t) => {
  const { d, spawn } = await spawnBox(t, { [SCOPED_VOL]: { __daemonError: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock' } });
  await assert.rejects(spawn(), (e) => e?.name === 'RuntimeUnavailableError' && e.code === 'runtime-unreachable' && !/docker\.sock/.test(e.message));
  assert.equal(d.calls.some((a) => a[0] === 'create' || a[0] === 'run'), false, 'no subpath fallback, no run');
});

test('P2: unreadable volume labels refuse as ambiguous', async (t) => {
  const { d, spawn } = await spawnBox(t, { [LEGACY_VOL]: { __raw: 'not json{' } });
  await assert.rejects(spawn(), refusedWith('runtime-ownership-ambiguous', /unreadable-labels/));
  assert.equal(d.calls.some((a) => a[0] === 'create'), false);
});

test('P2: an unowned scoped volume refuses even beside an owned legacy volume (F2)', async (t) => {
  const { d, spawn } = await spawnBox(t, { [SCOPED_VOL]: null, [LEGACY_VOL]: volLabels(SID) });
  await assert.rejects(spawn(), refusedWith('runtime-ownership-ambiguous', new RegExp(SCOPED_VOL)));
  assert.equal(d.calls.some((a) => a[0] === 'create'), false);
});

test("P2: a foreign refusal never shows the other installation's systemId to the app", async (t) => {
  const { spawn } = await spawnBox(t, { [LEGACY_VOL]: volLabels(OTHER) });
  await assert.rejects(spawn(), (e) => e.code === 'runtime-ownership-foreign' && !JSON.stringify({ m: e.message, h: e.hint, r: e.resource }).includes(OTHER));
});
