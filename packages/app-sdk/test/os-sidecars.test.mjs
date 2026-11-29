// osSidecars(): the SDK client for OS-managed sidecars, against a fake OS
// (local HTTP server). Pins the routes and bodies it sends, the Bearer
// token, the env fallbacks (also the ones an OS sidecar gets), error mapping,
// and createSidecars() delegating to it (the only mode since 6B.SDK: the
// direct-Docker mode is removed).
//
//   pnpm --filter @aura/app-sdk test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { osSidecars, OsSidecarError } from '../dist/os-sidecars.js';
import { createSidecars } from '../dist/sidecars.js';

async function fakeOs(t, handler) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const rec = { method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : undefined };
    seen.push(rec);
    const [status, data] = handler(rec);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.address().port}`, seen };
}

const sidecar = (name) => ({ name, template: 'box', image: 'alpine:3', containerName: `aura-a.b-2--${name}`, host: `aura-a.b-2--${name}`, state: 'running', createdAt: '', managedBy: 'os', mounts: { own: true, inherit: false, exclude: [], forceRo: false }, specHash: 'h' });

test('every call carries the bearer and hits the instance route', async (t) => {
  const os = await fakeOs(t, ({ method, url }) => {
    if (method === 'POST' && url.endsWith('/sidecars')) return [201, { ok: true, created: true, sidecar: sidecar('box-1') }];
    if (url.includes('view=managed')) return [200, { sidecars: [sidecar('box-1')] }];
    if (url.endsWith('/exec')) return [200, { exitCode: 0, stdout: 'hi\n', stderr: '', truncated: false, timedOut: false }];
    if (url.includes('/logs')) return [200, { stdout: 'l\n', stderr: '' }];
    if (method === 'GET' && url.endsWith('/mounts')) return [200, { capable: true, mounts: [] }];
    if (method === 'POST' && url.endsWith('/mounts')) return [200, { ok: true, mount: { id: 'com.x' } }];
    if (method === 'GET' && url.endsWith('/sidecars/box-1')) return [200, { sidecar: sidecar('box-1') }];
    return [200, { ok: true }];
  });
  const sc = osSidecars({ base: os.base, instanceId: 'a.b-2', token: 'tok' });
  const spawned = await sc.spawn({ template: 'box', suffix: '1', mounts: { own: true } });
  assert.equal(spawned.created, true);
  assert.equal(spawned.sidecar.host, 'aura-a.b-2--box-1');
  assert.equal((await sc.list()).length, 1);
  assert.equal((await sc.get('box-1')).name, 'box-1');
  assert.equal((await sc.exec('box-1', ['echo', 'hi'], { timeoutMs: 5000 })).stdout, 'hi\n');
  assert.equal((await sc.logs('box-1', { tail: 5, timestamps: true })).stdout, 'l\n');
  await sc.mounts('box-1').list();
  await sc.mounts('box-1').add('com.x', { mode: 'rw' });
  await sc.mounts('box-1').remove('com.x:data');
  await sc.remove('box-1');

  assert.ok(os.seen.every((r) => r.auth === 'Bearer tok'));
  assert.deepEqual(os.seen.map((r) => `${r.method} ${r.url}`), [
    'POST /api/instances/a.b-2/sidecars',
    'GET /api/instances/a.b-2/sidecars?view=managed',
    'GET /api/instances/a.b-2/sidecars/box-1',
    'POST /api/instances/a.b-2/sidecars/box-1/exec',
    'GET /api/instances/a.b-2/sidecars/box-1/logs?tail=5&timestamps=1',
    'GET /api/instances/a.b-2/sidecars/box-1/mounts',
    'POST /api/instances/a.b-2/sidecars/box-1/mounts',
    'DELETE /api/instances/a.b-2/sidecars/box-1/mounts/com.x%3Adata',
    'DELETE /api/instances/a.b-2/sidecars/box-1',
  ]);
  assert.deepEqual(os.seen[0].body, { template: 'box', suffix: '1', mounts: { own: true } });
  assert.deepEqual(os.seen[3].body, { cmd: ['echo', 'hi'], timeoutMs: 5000 });
  assert.deepEqual(os.seen[6].body, { targetAppId: 'com.x', mode: 'rw' });
});

test('errors carry the HTTP status and the OS message; get() maps 404 to null', async (t) => {
  const os = await fakeOs(t, ({ url }) => (url.endsWith('/nope') ? [404, { error: "no OS sidecar 'nope' in a.b-2" }]
    : url.includes('/gone.app/') ? [404, { error: 'Instance not found: gone.app' }]
    : [403, { error: "io.x is not granted 'sidecars.spawn'" }]));
  const sc = osSidecars({ base: os.base, instanceId: 'a.b-2', token: 'tok' });
  assert.equal(await sc.get('nope'), null);
  await assert.rejects(osSidecars({ base: os.base, instanceId: 'gone.app', token: 'tok' }).get('x'), /Instance not found/, 'a missing instance is an error, not absence');
  await assert.rejects(sc.spawn({ template: 'box' }), (e) => e instanceof OsSidecarError && e.status === 403 && /sidecars\.spawn/.test(e.message));
});

test('env fallbacks: app vars first, then the ones an OS sidecar receives', async (t) => {
  const os = await fakeOs(t, () => [200, { sidecars: [] }]);
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  delete process.env.OS_API_BASE; delete process.env.APP_INSTANCE_ID;
  process.env.AURA_OS_URL = os.base;
  process.env.AURA_INSTANCE_ID = 'parent.app';
  process.env.AURA_INSTANCE_TOKEN = 'sidecar-token';
  const sc = osSidecars();
  assert.equal(sc.instanceId, 'parent.app');
  await sc.list();
  assert.equal(os.seen[0].url, '/api/instances/parent.app/sidecars?view=managed');
  assert.equal(os.seen[0].auth, 'Bearer sidecar-token');

  delete process.env.AURA_INSTANCE_TOKEN;
  await assert.rejects(osSidecars().list(), /no AURA_INSTANCE_TOKEN/);
  delete process.env.AURA_OS_URL;
  assert.throws(() => osSidecars(), /no OS API base/);
});

test("createSidecars({ mode: 'os' }) spawns templates through the OS, never docker", async (t) => {
  const os = await fakeOs(t, ({ method, url }) => {
    if (method === 'POST') return [201, { ok: true, created: true, sidecar: sidecar('db') }];
    if (method === 'GET' && url.endsWith('/sidecars/db')) return [200, { sidecar: sidecar('db') }];
    return [200, { ok: true }];
  });
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  process.env.OS_API_BASE = os.base;
  process.env.AURA_INSTANCE_TOKEN = 'tok';
  const host = createSidecars({ appId: 'a.b', instanceId: 'a.b-2', appPort: 4001, mode: 'os',
    services: [{ name: 'db', image: 'postgres:17' }], log: () => {} });
  assert.equal(host.mode, 'os');
  await host.ensureAll();
  assert.equal(await host.isRunning('db'), true);
  await host.teardownAll();
  assert.deepEqual(os.seen.map((r) => `${r.method} ${r.url}`), [
    'POST /api/instances/a.b-2/sidecars',
    'GET /api/instances/a.b-2/sidecars/db',
    'DELETE /api/instances/a.b-2/sidecars/db',
  ]);
  assert.deepEqual(os.seen[0].body, { template: 'db', takeover: true }, 'takes over its own docker-mode container');
  assert.throws(() => createSidecars({ appId: 'a.b', instanceId: 'a.b-2', appPort: 1, mode: 'os', services: [], onSeed() {} }), /onSeed is removed/);
});

test("6B.SDK: the OS path is the default and the only one; the docker mode and its options are refused by name", (t) => {
  const base = { appId: 'a.b', instanceId: 'a.b-2', appPort: 1, services: [] };
  assert.equal(createSidecars(base).mode, 'os', 'the default is the OS');
  assert.equal(createSidecars({ ...base, mode: 'os' }).mode, 'os');
  for (const mode of ['docker', 'auto']) {
    assert.throws(() => createSidecars({ ...base, mode }), (e) => e.code === 'invalid-option' && /mode '\w+' is removed/.test(e.message) && /sidecars\.spawn/.test(e.message), mode);
  }
  assert.throws(() => createSidecars({ ...base, onSeed() {} }), (e) => e.code === 'invalid-option' && /onSeed is removed/.test(e.message) && /services\[\]\.seed/.test(e.message));
  for (const opt of ['volumePrefix', 'helperImage', 'appDataVolume', 'appDataSubpath', 'workspaceRoot', 'nodeModulesVolume', 'network', 'permissions']) {
    assert.throws(() => createSidecars({ ...base, [opt]: 'x' }), (e) => e.code === 'invalid-option' && e.message.includes(opt), opt);
  }
});

test("containerName is the host the OS reported; before that a name that never resolves", async (t) => {
  const os = await fakeOs(t, ({ method }) => (method === 'POST'
    ? [201, { ok: true, created: true, sidecar: { ...sidecar('web'), host: 'os-named-web' } }]
    : [200, { sidecar: { ...sidecar('web'), host: 'os-named-web' } }]));
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  process.env.OS_API_BASE = os.base;
  process.env.AURA_INSTANCE_TOKEN = 'tok';
  const host = createSidecars({ appId: 'a.b', instanceId: 'a.b-2', appPort: 1, log: () => {}, services: [{ name: 'web', image: 'nginx', port: 80 }] });
  assert.equal(host.containerName('web'), 'web.not-started.invalid', 'RFC 6761: never resolves');
  await host.ensureAll();
  assert.equal(host.containerName('web'), 'os-named-web');
  const fresh = createSidecars({ appId: 'a.b', instanceId: 'a.b-2', appPort: 1, log: () => {}, services: [{ name: 'web', image: 'nginx' }] });
  assert.equal(await fresh.isRunning('web'), true);
  assert.equal(fresh.containerName('web'), 'os-named-web', 'learned from get too');
});

test("mode 'os' waits for a template's readiness", async (t) => {
  const os = await fakeOs(t, () => [201, { ok: true, created: true, sidecar: sidecar('web') }]);
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  process.env.OS_API_BASE = os.base;
  process.env.AURA_INSTANCE_TOKEN = 'tok';
  const host = createSidecars({ appId: 'a.b', instanceId: 'a.b-2', appPort: 1, mode: 'os', log: () => {},
    services: [{ name: 'web', image: 'nginx', port: 80, readiness: { path: '/health' } }] });
  await host.ensureAll();
  assert.deepEqual(os.seen[0].body, { template: 'web', takeover: true, wait: { ready: true } });
  assert.equal(host.phase, 'ready');
});

test('tools(name): list / grant / revoke hit the tools route; ok is stripped', async (t) => {
  const view = { own: true, inherited: false, template: ['jq'], runtime: ['git'], effective: ['git', 'jq'], ignored: [] };
  const os = await fakeOs(t, ({ method }) => {
    if (method === 'GET') return [200, view];
    if (method === 'POST') return [200, { ok: true, ...view, granted: ['git'] }];
    return [200, { ok: true, ...view, runtime: [], effective: ['jq'], revoked: ['git'] }];
  });
  const sc = osSidecars({ base: os.base, instanceId: 'a.b-2', token: 'tok' });
  assert.deepEqual(await sc.tools('w 1').list(), view);
  const g = await sc.tools('w 1').grant('git', 'rg');
  assert.deepEqual(g.granted, ['git']);
  assert.equal('ok' in g, false);
  const r = await sc.tools('w 1').revoke('git', 'node');
  assert.deepEqual(r.revoked, ['git']);
  assert.deepEqual(os.seen.map((x) => `${x.method} ${x.url}`), [
    'GET /api/instances/a.b-2/sidecars/w%201/tools',
    'POST /api/instances/a.b-2/sidecars/w%201/tools',
    'DELETE /api/instances/a.b-2/sidecars/w%201/tools?tool=git&tool=node',
  ]);
  assert.deepEqual(os.seen[1].body, { tools: ['git', 'rg'] });
  assert.ok(os.seen.every((x) => x.auth === 'Bearer tok'));
});

test('tools(name): a 409 (no own tools dir) surfaces as OsSidecarError', async (t) => {
  const os = await fakeOs(t, () => [409, { error: 'aura-a.b-2--box has no tools of its own' }]);
  const sc = osSidecars({ base: os.base, instanceId: 'a.b-2', token: 'tok' });
  await assert.rejects(sc.tools('box').grant('jq'), (e) => e instanceof OsSidecarError && e.status === 409 && /no tools of its own/.test(e.message));
});

test('spawn({ tools }): sent as-is, the answer carries tools; a missing permission is named on the error', async (t) => {
  let deny = false;
  const os = await fakeOs(t, () => (deny
    ? [403, { error: "template 'worker' declares tools — a.b needs 'sidecars.tools' to grant tools to its sidecars (aura grant perms a.b sidecars.tools)" }]
    : [201, { ok: true, created: true, sidecar: sidecar('worker'), tools: { effective: ['git', 'jq'], ignored: ['rg'] } }]));
  const sc = osSidecars({ base: os.base, instanceId: 'a.b-2', token: 'tok' });
  const r = await sc.spawn({ template: 'worker', tools: ['git', 'rg'] });
  assert.deepEqual(os.seen[0].body, { template: 'worker', tools: ['git', 'rg'] });
  assert.deepEqual(r.tools, { effective: ['git', 'jq'], ignored: ['rg'] });
  assert.equal(r.created, true);
  deny = true;
  await assert.rejects(sc.spawn({ template: 'worker' }), (e) => e instanceof OsSidecarError && e.status === 403 && e.permission === 'sidecars.tools' && /aura grant perms/.test(e.message));
  // The shell gate's wording names it too.
  assert.equal(new OsSidecarError(403, "a.b is not granted 'sidecars.spawn'. Add it to the app's manifest permissions[].").permission, 'sidecars.spawn');
  assert.equal(new OsSidecarError(409, "needs 'x.y'").permission, undefined);
});

test("createSidecars mode 'os' passes services[].tools as spawn tools; an empty list sends none", async (t) => {
  const os = await fakeOs(t, () => [201, { ok: true, created: true, sidecar: sidecar('worker') }]);
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  process.env.OS_API_BASE = os.base;
  process.env.AURA_INSTANCE_TOKEN = 'tok';
  const host = createSidecars({ appId: 'a.b', instanceId: 'a.b-2', appPort: 1, mode: 'os', log: () => {},
    services: [{ name: 'worker', image: 'alpine:3', tools: ['jq', 'git'] }, { name: 'plain', image: 'alpine:3', tools: [] }] });
  await host.ensureAll();
  const bodies = os.seen.filter((r) => r.method === 'POST').map((r) => r.body);
  assert.deepEqual(bodies.find((b) => b.template === 'worker'), { template: 'worker', takeover: true, tools: ['jq', 'git'] });
  assert.deepEqual(bodies.find((b) => b.template === 'plain'), { template: 'plain', takeover: true }, 'an empty list sends nothing');
});

test("createSidecars sends a service's env with the spawn (runtime values, merged by the OS); none sends none", async (t) => {
  const os = await fakeOs(t, () => [201, { ok: true, created: true, sidecar: sidecar('steel') }]);
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  process.env.OS_API_BASE = os.base;
  process.env.AURA_INSTANCE_TOKEN = 'tok';
  // The app derives a value at runtime (here from its port) and passes the services with it.
  const host = createSidecars({ appId: 'a.b', instanceId: 'a.b-2', appPort: 4141, mode: 'os', log: () => {},
    services: [
      { name: 'steel', image: 'steel:1', env: { LOG: 'true', DOMAIN: 'aura-a.b-2:4141' } },
      { name: 'plain', image: 'alpine:3', env: {} },
      { name: 'bare', image: 'alpine:3' },
    ] });
  await host.ensureAll();
  const bodies = os.seen.filter((r) => r.method === 'POST').map((r) => r.body);
  assert.deepEqual(bodies.find((b) => b.template === 'steel'), { template: 'steel', takeover: true, env: { LOG: 'true', DOMAIN: 'aura-a.b-2:4141' } });
  assert.deepEqual(bodies.find((b) => b.template === 'plain'), { template: 'plain', takeover: true }, 'an empty env sends nothing');
  assert.deepEqual(bodies.find((b) => b.template === 'bare'), { template: 'bare', takeover: true });
});

test("owner 2026-11-29: the removed docker mode's ./sidecars exports stay, deprecated, and touch no Docker", async () => {
  const mod = await import('../dist/sidecars.js');
  assert.equal(mod.defaultSidecarSubpath('apps/a.b', 'db', 'data'), 'apps/a.b/.sidecars/db/data', 'the pure function, as it was');
  // "undefined when it can't be told": the SDK has no socket to ask any more, whatever the instance.
  assert.equal(mod.discoverHomeMount('a.b-2'), undefined);
  assert.equal(mod.discoverAppDataSubpath('a.b-2'), undefined);
  // HelperRun is a type: present in the published typings, nothing at runtime.
  const { readFileSync } = await import('node:fs');
  const dts = readFileSync(new URL('../dist/sidecars.d.ts', import.meta.url), 'utf8');
  for (const name of ['defaultSidecarSubpath', 'discoverHomeMount', 'discoverAppDataSubpath', 'HelperRun']) {
    assert.match(dts, new RegExp(`export (declare )?(function|type) ${name}\\b`), `${name} is in the published typings`);
    assert.match(dts, new RegExp(`@deprecated[^\\n]*\\n\\s*\\*/\\s*export (declare )?(function|type) ${name}\\b`), `${name} is marked deprecated`);
  }
  const js = readFileSync(new URL('../dist/sidecars.js', import.meta.url), 'utf8');
  // The code, not its comments (which tell the docker mode's history).
  const code = js.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /child_process|docker\.sock|\bexecFile|\bspawn\(\s*['"]docker['"]/, 'no Docker mechanism in the module');
});
