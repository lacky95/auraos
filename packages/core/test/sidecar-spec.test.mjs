// sidecar-spec: what an app may ask the OS to start. Pins the containment
// rules of OS-managed sidecars — templates only, a fixed override whitelist,
// privilege gated even when the template declares it, volumes in the app's
// own area (with the SDK's legacy-volume precedence), and a spec hash that is
// stable across key order.
//
//   pnpm --filter @aura/core test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSpawnRequest, perAppVolumeSource, resolveSidecarSpec, specHash, SpecError } from '../dist/app-manager/sidecar-spec.js';

/** What the runtime's perAppStorage reports for `aura-io.test.app-data`: legacy state, scoped state. */
const st = (name, state, extra = {}) => (state === 'unowned' ? { name, state, class: 'ambiguous', reason: 'unlabelled', ...extra }
  : state === 'owned' ? { name, state, reason: 'verified' } : { name, state });
const found = (legacy, scoped = 'absent', extra = {}) => ({ runtime: 'container', logical: 'aura-io.test.app-data',
  scoped: st('aura-0a1b2c3d-aura-io.test.app-data', scoped, extra.scoped), legacy: st('aura-io.test.app-data', legacy, extra.legacy) });

const services = [
  { name: 'box', image: 'alpine:3', command: ['sleep', 'infinity'], env: { A: '1' }, envInherit: ['K1'],
    volumes: [{ name: 'data', target: '/data' }, { name: 'cache', target: '/cache', shared: true }],
    inheritIdentity: true, inheritMounts: true, port: 8080 },
  { name: 'priv', image: 'x:1', privileged: true, command: [], env: {}, volumes: [] },
  { name: 'pub', image: 'x:1', publish: [{ host: 8080, container: 80 }], command: [], env: {}, volumes: [] },
  { name: 'sock', image: 'x:1', inheritDockerSocket: true, command: [], env: {}, volumes: [] },
  { name: 'escape', image: 'x:1', command: [], env: {}, volumes: [{ name: 'v', target: '/v', subpath: 'aura/secrets' }] },
];

const ctx = (over = {}) => ({
  appId: 'io.test.app',
  instanceId: 'io.test.app-2',
  manifest: { services, tools: [] },
  can: () => false,
  appDataSubpath: 'scopes/users/default/apps/io.test.app',
  appDataVolume: 'aura_aura-app-data',
  perAppVolume: () => undefined,
  ...over,
});

const rejects = (fn, status, re) => assert.throws(fn, (e) => e instanceof SpecError && e.status === status && re.test(e.message));

test('template resolves with defaults; request env wins, envInherit merges', () => {
  const s = resolveSidecarSpec({ template: 'box', env: { A: '2', B: '3' }, envInherit: ['K2', 'K1'] }, ctx());
  assert.equal(s.name, 'box');
  assert.equal(s.image, 'alpine:3');
  assert.deepEqual(s.command, ['sleep', 'infinity']);
  assert.deepEqual(s.env, { A: '2', B: '3' });
  assert.deepEqual(s.envInherit, ['K1', 'K2']);
  assert.equal(s.restart, 'unless-stopped');
  assert.equal(s.port, 8080);
  assert.equal(s.inheritIdentity, true);
  assert.deepEqual(s.mounts, { own: false, inherit: true, exclude: [], forceRo: false }, 'inherit defaults to the template');
});

test('unknown template → 404 listing the templates', () => {
  rejects(() => resolveSidecarSpec({ template: 'nope' }, ctx()), 404, /templates: box, priv/);
});

test('names: default, suffix, explicit; invalid and conflicting', () => {
  assert.equal(resolveSidecarSpec({ template: 'box', suffix: 'a1' }, ctx()).name, 'box-a1');
  assert.equal(resolveSidecarSpec({ template: 'box', name: 'job-7' }, ctx()).name, 'job-7');
  rejects(() => resolveSidecarSpec({ template: 'box', name: 'Bad_Name' }, ctx()), 400, /must match/);
  rejects(() => resolveSidecarSpec({ template: 'box', name: 'x'.repeat(49) }, ctx()), 400, /must match/);
  rejects(() => resolveSidecarSpec({ template: 'box', name: 'a', suffix: 'b' }, ctx()), 400, /either name or suffix/);
});

test('override whitelist: anything but name/suffix/env/envInherit/command/mounts/image/… is refused', () => {
  // D121 (lead 8 gate item 2): the ownership labels of an SDK-spawned sibling are the kernel's (own systemId, the
  // calling instance as parent, its app); a request can name none of them.
  for (const key of ['volumes', 'privileged', 'capabilities', 'devices', 'publish', 'inheritDockerSocket', 'user', 'restart',
    'labels', 'label', 'systemId', 'owner', 'parent', 'app', 'instanceId']) {
    rejects(() => parseSpawnRequest({ template: 'box', [key]: true }), 400, new RegExp(`'${key}' cannot be set per request`));
  }
  rejects(() => parseSpawnRequest({}), 400, /template is required/);
  rejects(() => parseSpawnRequest({ template: 'box', env: { A: 1 } }), 400, /env must be an object of strings/);
  rejects(() => parseSpawnRequest({ template: 'box', mounts: { inherit: { mode: 'rw' } } }), 400, /can only be 'ro'/);
  assert.deepEqual(parseSpawnRequest({ template: 'box', suffix: 'x', mounts: { own: true } }), { template: 'box', suffix: 'x', mounts: { own: true } });
});

test('a free image needs sidecars.anyImage (the template image itself is always fine)', () => {
  rejects(() => resolveSidecarSpec({ template: 'box', image: 'evil:latest' }, ctx()), 403, /sidecars\.anyImage/);
  assert.equal(resolveSidecarSpec({ template: 'box', image: 'alpine:3' }, ctx()).image, 'alpine:3');
  const can = (p) => p === 'sidecars.anyImage';
  assert.equal(resolveSidecarSpec({ template: 'box', image: 'other:1' }, ctx({ can })).image, 'other:1');
});

test('privileged / publish need sidecars.privileged even when the template declares them', () => {
  rejects(() => resolveSidecarSpec({ template: 'priv' }, ctx()), 403, /sidecars\.privileged/);
  rejects(() => resolveSidecarSpec({ template: 'pub' }, ctx()), 403, /sidecars\.privileged/);
  const can = (p) => p === 'sidecars.privileged';
  assert.equal(resolveSidecarSpec({ template: 'priv' }, ctx({ can })).privileged, true);
  assert.deepEqual(resolveSidecarSpec({ template: 'pub' }, ctx({ can })).publish, [{ host: 8080, container: 80 }]);
});

test('no sidecar gets the docker socket (J.7); the spec has no socket field (stream C)', () => {
  rejects(() => resolveSidecarSpec({ template: 'sock' }, ctx()), 403, /no sidecar gets the Docker socket/);
  rejects(() => resolveSidecarSpec({ template: 'sock' }, ctx({ manifest: { services, tools: ['docker'] } })), 403, /no sidecar gets the Docker socket/);
  assert.equal('inheritDockerSocket' in resolveSidecarSpec({ template: 'box' }, ctx()), false);
});

test('volumes: per sidecar by default, per template when shared, legacy per-app volume wins; overrides refused', () => {
  const base = 'scopes/users/default/apps/io.test.app/.sidecars';
  const a = resolveSidecarSpec({ template: 'box', suffix: 'a1' }, ctx());
  assert.deepEqual(a.volumes, [
    { name: 'data', target: '/data', source: 'aura_aura-app-data', subpath: `${base}/box-a1/data` },
    { name: 'cache', target: '/cache', source: 'aura_aura-app-data', subpath: `${base}/box/cache` },
  ]);
  const legacy = resolveSidecarSpec({ template: 'box' }, ctx({ perAppVolume: (n) => (n === 'aura-io.test.app-data' ? found('owned', 'absent') : undefined) }));
  assert.deepEqual(legacy.volumes[0], { name: 'data', target: '/data', source: 'aura-io.test.app-data' });
  const notForSuffixed = resolveSidecarSpec({ template: 'box', suffix: 'z' }, ctx({ perAppVolume: () => found('unowned', 'unowned') }));
  assert.ok(notForSuffixed.volumes[0].subpath, 'only the template-named sidecar takes over the legacy volume');
  rejects(() => resolveSidecarSpec({ template: 'escape' }, ctx()), 400, /only the SDK docker path/);
});

test('mounts: own, inherit off, exclude + read-only cap', () => {
  assert.deepEqual(resolveSidecarSpec({ template: 'box', mounts: { own: true, inherit: false } }, ctx()).mounts,
    { own: true, inherit: false, exclude: [], forceRo: false });
  assert.deepEqual(resolveSidecarSpec({ template: 'box', mounts: { inherit: { exclude: ['b.b', 'a.a'], mode: 'ro' } } }, ctx()).mounts,
    { own: false, inherit: true, exclude: ['a.a', 'b.b'], forceRo: true });
  assert.equal(resolveSidecarSpec({ template: 'priv', mounts: {} }, ctx({ can: () => true })).mounts.inherit, false);
});

test('specHash: stable across key order, changes with the spec', () => {
  const h1 = specHash(resolveSidecarSpec({ template: 'box', env: { X: '1', Y: '2' } }, ctx()));
  const h2 = specHash(resolveSidecarSpec({ env: { Y: '2', X: '1' }, template: 'box' }, ctx()));
  const h3 = specHash(resolveSidecarSpec({ template: 'box', env: { X: '1', Y: '3' } }, ctx()));
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.match(h1, /^[0-9a-f]{16}$/);
});

test('readiness passes through with defaults; wait is validated', () => {
  const svc = [{ name: 'web', image: 'nginx', port: 80, readiness: { path: '/health', timeoutMs: 5000 }, command: [], env: {}, volumes: [] },
    { name: 'raw', image: 'nginx', port: 80, command: [], env: {}, volumes: [] }];
  const c = ctx({ manifest: { services: svc, tools: [] } });
  assert.deepEqual(resolveSidecarSpec({ template: 'web' }, c).readiness, { path: '/health', timeoutMs: 5000 });
  assert.equal(resolveSidecarSpec({ template: 'raw' }, c).readiness, undefined);
  assert.deepEqual(parseSpawnRequest({ template: 'web', wait: { ready: true, timeoutMs: 100 } }).wait, { ready: true, timeoutMs: 100 });
  rejects(() => parseSpawnRequest({ template: 'web', wait: { ready: 'yes' } }), 400, /wait\.ready must be a boolean/);
  rejects(() => parseSpawnRequest({ template: 'web', wait: { timeoutMs: -1 } }), 400, /positive number/);
});

test('inheritHome: resolves when set; absent otherwise, so existing spec hashes stay the same', () => {
  const tpl = { name: 'box', image: 'alpine:3', command: ['sleep', 'infinity'], env: { A: '1' }, volumes: [{ name: 'data', target: '/data' }], inheritTools: true };
  const c = (svc) => ctx({ manifest: { services: [svc], tools: [] } });
  const plain = resolveSidecarSpec({ template: 'box' }, c(tpl));
  assert.equal('inheritHome' in plain, false);
  // Snapshot taken with the code BEFORE inheritHome existed: a template that
  // doesn't use the flag must keep its hash, or every running OS sidecar would
  // be recreated on its next spawn.
  assert.equal(specHash(plain), 'c1fad8f5982c7e60');
  assert.equal(specHash(resolveSidecarSpec({ template: 'box' }, c({ ...tpl, inheritHome: false }))), 'c1fad8f5982c7e60');
  const home = resolveSidecarSpec({ template: 'box' }, c({ ...tpl, inheritHome: true }));
  assert.equal(home.inheritHome, true);
  assert.notEqual(specHash(home), 'c1fad8f5982c7e60');
  rejects(() => resolveSidecarSpec({ template: 'box' }, c({ ...tpl, inheritHome: true, volumes: [{ name: 'h', target: '/home/aura/' }] })),
    400, /inheritHome and also mounts a volume at \/home\/aura/);
});

test('tools: ownTools only when the template declares them; the list is not in the hash', () => {
  const tpl = { name: 'worker', image: 'alpine:3', command: ['sleep', 'infinity'], env: {}, volumes: [], inheritIdentity: true, inheritMounts: true, inheritHome: true };
  const c = (svc) => ctx({ manifest: { services: [svc], tools: ['jq'] }, can: (p) => p === 'sidecars.tools' });
  const plain = resolveSidecarSpec({ template: 'worker' }, c({ ...tpl, network: 'shared' }));
  assert.equal('ownTools' in plain, false);
  // Snapshot taken with the code BEFORE `tools` existed: templates without
  // it keep their hash, so no running OS sidecar is recreated (D107: a
  // `shared` sidecar keeps it; an inheritHome one moves to its instance network once).
  assert.equal(specHash(plain), '181fb1c6937b8d58');
  assert.equal(resolveSidecarSpec({ template: 'worker' }, c(tpl)).network, 'instance', 'D107: inheritHome defaults to the instance network');
  assert.notEqual(specHash(resolveSidecarSpec({ template: 'worker' }, c(tpl))), '181fb1c6937b8d58');
  const own = resolveSidecarSpec({ template: 'worker' }, c({ ...tpl, tools: ['jq'] }));
  assert.equal(own.ownTools, true);
  assert.notEqual(specHash(own), '181fb1c6937b8d58');
  // Changing the list never changes the spec (it is applied live, in place).
  assert.equal(specHash(resolveSidecarSpec({ template: 'worker' }, c({ ...tpl, tools: [] }))), specHash(own));
  assert.equal(specHash(resolveSidecarSpec({ template: 'worker' }, c({ ...tpl, tools: ['jq', 'git', '*'] }))), specHash(own));
  rejects(() => resolveSidecarSpec({ template: 'worker' }, c({ ...tpl, tools: [], inheritTools: true })), 400, /both tools and inheritTools/);
});

test('tools: own tools need sidecars.tools; spawn-time tools are validated, need a template with tools, and stay out of the hash', () => {
  const tpl = { name: 'worker', image: 'alpine:3', command: ['sleep', 'infinity'], env: {}, volumes: [], inheritIdentity: true, inheritMounts: true, inheritHome: true };
  const c = (svc, can = () => false) => ctx({ manifest: { services: [svc], tools: ['jq'] }, can });
  const yes = (p) => p === 'sidecars.tools';
  rejects(() => resolveSidecarSpec({ template: 'worker' }, c({ ...tpl, tools: [] })), 403, /needs 'sidecars\.tools'/);
  rejects(() => resolveSidecarSpec({ template: 'worker' }, c({ ...tpl, tools: ['jq'] })), 403, /aura grant perms io\.test\.app sidecars\.tools/);
  // inheritTools is unchanged: no permission needed.
  assert.equal(resolveSidecarSpec({ template: 'worker' }, c({ ...tpl, inheritTools: true })).inheritTools, true);
  // A plain template keeps working without the permission — and keeps its hash (on the shared network, D107).
  assert.equal(specHash(resolveSidecarSpec({ template: 'worker' }, c({ ...tpl, network: 'shared' }))), '181fb1c6937b8d58');

  assert.deepEqual(parseSpawnRequest({ template: 'worker', tools: ['git', '*'] }).tools, ['git', '*']);
  rejects(() => parseSpawnRequest({ template: 'worker', tools: 'git' }), 400, /tools must be an array of strings/);
  rejects(() => resolveSidecarSpec({ template: 'worker', tools: ['git'] }, c(tpl, yes)), 409, /declares no tools.*"tools": \[\]/);
  const own = { ...tpl, tools: ['jq'] };
  assert.equal(specHash(resolveSidecarSpec({ template: 'worker', tools: ['git', 'node'] }, c(own, yes))),
    specHash(resolveSidecarSpec({ template: 'worker' }, c(own, yes))), 'spawn-time tools are not part of the spec');
});

test('D107: services[].network: instance only when asked, or by default for an inheritHome sidecar; shared keeps the hash', () => {
  const base = { name: 'db', image: 'redis:7', command: [], env: {}, volumes: [] };
  const r = (svc) => resolveSidecarSpec({ template: 'db' }, ctx({ manifest: { services: [svc], tools: [] }, can: () => false }));
  assert.equal('network' in r(base), false, 'shared: absent, so the hash of every existing shared sidecar is unchanged');
  assert.equal(specHash(r(base)), specHash(r({ ...base, network: 'shared' })));
  assert.equal(r({ ...base, network: 'instance' }).network, 'instance');
  assert.notEqual(specHash(r({ ...base, network: 'instance' })), specHash(r(base)));
  assert.equal(r({ ...base, inheritHome: true }).network, 'instance');
  assert.equal('network' in r({ ...base, inheritHome: true, network: 'shared' }), false);
});

test('D121 F1 (C18 P2): per-app volume order: owned scoped, else owned/claimed legacy, else subpath only when none exists, else refused', () => {
  assert.equal(perAppVolumeSource(found('absent', 'owned'), 'box'), 'aura-0a1b2c3d-aura-io.test.app-data', 'scoped owned');
  assert.equal(perAppVolumeSource(found('unowned', 'owned'), 'box'), 'aura-0a1b2c3d-aura-io.test.app-data', 'migrated: the scoped copy, never the rollback original');
  assert.equal(perAppVolumeSource(found('owned'), 'box'), 'aura-io.test.app-data', 'legacy owned');
  assert.equal(perAppVolumeSource({ ...found('absent'), legacy: { name: 'aura-io.test.app-data', state: 'owned', reason: 'claimed' } }, 'box'), 'aura-io.test.app-data', 'legacy claimed (D-6)');
  assert.equal(perAppVolumeSource(found('absent'), 'box'), null, 'neither exists: subpath');
  assert.equal(perAppVolumeSource(undefined, 'box'), null);
  const refused = (f, code) => assert.throws(() => perAppVolumeSource(f, 'box'),
    (e) => e.name === 'RuntimeOwnershipError' && e.code === code && e.runtime === 'container' && e.resource?.kind === 'volume' && /aura runtime/.test(e.hint));
  refused(found('unowned'), 'runtime-ownership-ambiguous');
  refused(found('absent', 'unowned'), 'runtime-ownership-ambiguous');
  refused(found('owned', 'unowned'), 'runtime-ownership-ambiguous'); // F2: an unowned scoped volume refuses, even beside an owned legacy one
  refused(found('unowned', 'absent', { legacy: { class: 'foreign', reason: 'other-system', systemId: '99999999-2222-4333-8444-555555555555' } }), 'runtime-ownership-foreign');
  // The other installation's systemId is logged for the operator, never shown to the app.
  assert.throws(() => perAppVolumeSource(found('unowned', 'absent', { legacy: { class: 'foreign', reason: 'other-system', systemId: '99999999-2222-4333-8444-555555555555' } }), 'box'),
    (e) => !JSON.stringify({ m: e.message, h: e.hint, r: e.resource }).includes('99999999') && e.resource.systemId === undefined);
  // Through the resolver: the template-named sidecar refuses; nothing silently falls back to the subpath.
  assert.throws(() => resolveSidecarSpec({ template: 'box' }, ctx({ perAppVolume: (n) => (n === 'aura-io.test.app-data' ? found('unowned') : undefined) })),
    (e) => e.code === 'runtime-ownership-ambiguous' && /aura runtime adopt/.test(e.hint));
});
