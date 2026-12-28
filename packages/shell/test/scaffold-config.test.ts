// POST /api/admin/scaffold, config and check forms (Decision A, owner 2026-12-23): the launcher's
// "New app" wizard sends what the app should be; the shell renders the files with core's generator
// (the one `aura dev new` uses) and takes the route's one write path. `check: true` validates only.
// The files form stays for older CLIs. Every form takes the route's one order: validate, ask
// `app.create`, revalidate, write; the rule is ownerManages for every POST.
//
//   node tools/run-tests.mjs --only=shell
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildScaffoldFiles, payloadHash, validateScaffoldConfig, type ScaffoldConfig } from '@aura/core';
import { resolveScaffoldConfig, type ScaffoldConfigDeps } from '../src/lib/scaffoldConfig.ts';
import { postScaffold } from '../src/pages/api/admin/scaffold.ts';
import { validateScaffold } from '../src/lib/approvals/appCreate.ts';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';
import { effectiveRule } from '../src/lib/access/resolve.ts';

let root: string;
let registered: Set<string>;
let runtimes: Array<{ id: string; enabled: boolean }> | null;
let tools: Set<string> | null;
let built: ScaffoldConfig[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'scaffold-config-'));
  for (const s of ['system', 'global', 'user']) mkdirSync(join(root, s), { recursive: true });
  registered = new Set(['com.aura.settings']);
  runtimes = [{ id: 'container', enabled: true }, { id: 'proot', enabled: false }];
  tools = new Set(['bash', 'git', 'node', 'ripgrep']);
  built = [];
});

function deps(): ScaffoldConfigDeps {
  return {
    validate: validateScaffoldConfig,
    buildFiles: (cfg) => { built.push(cfg); return buildScaffoldFiles(cfg, { sdkVersion: '1.2.3', originId: '00000000-0000-4000-8000-000000000000' }); },
    scopes: () => [
      { id: 'system', appsDir: join(root, 'system'), immutable: true },
      { id: 'global', appsDir: join(root, 'global'), immutable: false },
      { id: 'user', appsDir: join(root, 'user'), immutable: false },
    ],
    isRegistered: (id) => registered.has(id),
    runtimes: async () => runtimes,
    installedTools: async () => tools,
  };
}

const config = { name: 'Notes', icon: 'N', shape: 'activity', instanceMode: 'single', tools: ['git'] };
const req = (body: unknown) => ({ request: new Request('http://shell/api/admin/scaffold', { method: 'POST', body: JSON.stringify(body) }) }) as never;
async function post(body: unknown): Promise<{ status: number; body: any }> {
  const res = await postScaffold(req(body), deps);
  return { status: res.status, body: await res.json() };
}

test('check: a valid config answers 200 {ok:true} and renders nothing', async () => {
  const r = await post({ appId: 'com.example.notes', scope: 'user', config, check: true });
  assert.deepEqual(r, { status: 200, body: { ok: true } });
  assert.equal(built.length, 0, 'a check renders no files');
  assert.equal((await post({ appId: 'com.example.notes', config: { ...config, sandbox: 'container' }, check: true })).status, 200, 'scope defaults to user');
});

test('check: each refusal is 4xx {error, message, field}', async () => {
  const cases: Array<[unknown, number, string, string | undefined]> = [
    [{ appId: 'Notes', config, check: true }, 400, 'invalid-app-id', 'appId'],
    [{ appId: 'com.example.notes', scope: 'system', config, check: true }, 400, 'invalid-scope', 'scope'],
    [{ appId: 'com.example.notes', scope: 'team', config, check: true }, 400, 'invalid-scope', 'scope'],
    [{ appId: 'com.example.notes', config: { ...config, name: ' ' }, check: true }, 400, 'invalid-config', 'name'],
    [{ appId: 'com.example.notes', config: { ...config, icon: 'ABCD' }, check: true }, 400, 'invalid-config', 'icon'],
    [{ appId: 'com.example.notes', config: { ...config, shape: 'window' }, check: true }, 400, 'invalid-config', 'shape'],
    [{ appId: 'com.example.notes', config: { ...config, instanceMode: 'many' }, check: true }, 400, 'invalid-config', 'instanceMode'],
    [{ appId: 'com.example.notes', config: { ...config, tools: ['*'] }, check: true }, 400, 'invalid-config', 'tools'],
    [{ appId: 'com.example.notes', config: { ...config, appId: 'x.y' }, check: true }, 400, 'invalid-config', 'appId'],
    [{ appId: 'com.example.notes', config: { ...config, sandbox: 'gvisor' }, check: true }, 400, 'runtime-unavailable', 'sandbox'],
    [{ appId: 'com.example.notes', config: { ...config, sandbox: 'proot' }, check: true }, 400, 'runtime-unavailable', 'sandbox'],
    [{ appId: 'com.example.notes', config: { ...config, tools: ['git', 'docker'] }, check: true }, 400, 'tool-not-installed', 'tools'],
    [{ appId: 'com.aura.settings', config, check: true }, 409, 'exists', 'appId'],
    [{ appId: 'com.example.notes', config: 'Notes', check: true }, 400, 'invalid-config', undefined],
    [{ appId: 'com.example.notes', check: true }, 400, 'invalid-config', undefined],
    [{ appId: 'com.example.notes', config, check: 'yes' }, 400, 'invalid-request', undefined],
    [{ appId: 'com.example.notes', config, check: true, dryRun: true }, 400, 'invalid-request', undefined],
    [{ appId: 'com.example.notes', config, files: [{ relPath: 'a', content: '' }] }, 400, 'invalid-request', undefined],
  ];
  for (const [body, status, error, field] of cases) {
    const r = await post(body);
    assert.equal(r.status, status, JSON.stringify(body));
    assert.equal(r.body.error, error, JSON.stringify(body));
    assert.equal(r.body.field, field, JSON.stringify(body));
    assert.equal(typeof r.body.message, 'string', JSON.stringify(body));
  }
  assert.equal(built.length, 0);
});

test('check: an id taken in any scope is refused, by its directory as by its registration', async () => {
  mkdirSync(join(root, 'global', 'io.acme.pad'));
  const r = await post({ appId: 'io.acme.pad', scope: 'user', config, check: true });
  assert.equal(r.status, 409);
  assert.equal(r.body.field, 'appId');
  assert.match(r.body.message, /global scope/);
});

test('check: an immutable or absent scope is refused', async () => {
  const d = deps();
  const r = await resolveScaffoldConfig({ appId: 'io.acme.pad', scope: 'global', config, check: true },
    { ...d, scopes: () => d.scopes().map((s) => ({ ...s, immutable: true })) });
  assert.deepEqual([r.ok, !r.ok && r.error, !r.ok && r.field], [false, 'invalid-scope', 'scope']);
  const gone = await resolveScaffoldConfig({ appId: 'io.acme.pad', scope: 'global', config, check: true },
    { ...d, scopes: () => d.scopes().filter((s) => s.id !== 'global') });
  assert.equal(!gone.ok && gone.error, 'invalid-scope');
});

test('check: runtimes or tools that cannot be read are not held against the request', async () => {
  runtimes = null;
  tools = null;
  const r = await post({ appId: 'com.example.notes', config: { ...config, sandbox: 'gvisor', tools: ['anything'] }, check: true });
  assert.equal(r.status, 200);
});

test('create: the config form renders the files with core\'s generator, as aura dev new does', async () => {
  const r = await resolveScaffoldConfig({ appId: 'com.example.notes', scope: 'global', config: { ...config, description: 'Take notes.', sandbox: 'container', sourceMode: 'open' } }, deps());
  assert.equal(r.ok, true);
  if (!r.ok) return;
  const cli: ScaffoldConfig = { appId: 'com.example.notes', name: 'Notes', icon: 'N', description: 'Take notes.', shape: 'activity', instanceMode: 'single', sandbox: 'container', tools: ['git'], scope: 'global', sourceMode: 'open' };
  assert.deepEqual(r.files, buildScaffoldFiles(cli, { sdkVersion: '1.2.3', originId: '00000000-0000-4000-8000-000000000000' }));
  assert.equal(r.config.scope, 'global');
  assert.ok(r.files!.some((f) => f.relPath === 'AGENTS.md'));
  assert.ok(r.files!.some((f) => f.relPath === '.npmrc'));
});

test('create: force skips only the "already installed" refusal; a check never takes force', async () => {
  registered.add('io.acme.pad');
  assert.equal((await resolveScaffoldConfig({ appId: 'io.acme.pad', config, force: true }, deps())).ok, true);
  const c = await resolveScaffoldConfig({ appId: 'io.acme.pad', config, force: true, check: true }, deps());
  assert.equal(!c.ok && c.error, 'exists');
});

test('create: a missing template is a 500 with the reason, nothing rendered', async () => {
  const d = deps();
  const r = await resolveScaffoldConfig({ appId: 'io.acme.pad', config }, { ...d, buildFiles: () => { throw new Error('Scaffold template missing: /x'); } });
  assert.deepEqual(r, { ok: false, status: 500, error: 'template-missing', message: 'Scaffold template missing: /x' });
});

test('the files form is unchanged: it still needs files', async () => {
  const r = await post({ appId: 'com.example.notes' });
  assert.deepEqual([r.status, r.body.error], [400, 'no-files']);
});

test('access: the scaffold route is ownerManages for every form, the config form included', () => {
  const base = effectiveRule(ROUTE_ACCESS_MANIFEST, { route: '/api/admin/scaffold', handlers: ['POST'] }, 'POST');
  // Every POST (files, config, check, force) has clone-app's rule: the owner decides, other apps are refused.
  const clone = effectiveRule(ROUTE_ACCESS_MANIFEST, { route: '/api/admin/clone-app', handlers: ['POST'] }, 'POST');
  assert.ok(base && clone);
  const facts = ({ note: _n, ...r }: Record<string, unknown>) => r;
  assert.deepEqual(facts(base as never), facts(clone as never));
  assert.equal(ROUTE_ACCESS_MANIFEST.routes['/api/admin/scaffold']?.variants, undefined, 'no form is a weaker variant');
});

test('approval binding: a config request hashes the same on the retry although each render has a fresh originId; client files do not', () => {
  const cfg: ScaffoldConfig = { appId: 'com.example.notes', name: 'Notes', icon: 'N', shape: 'activity', instanceMode: 'single', tools: ['git'], scope: 'user', sourceMode: 'open' };
  const env = { appsDir: () => join(root, 'user'), exists: () => false };
  const digest = (rendered: boolean, name = 'Notes') => {
    const v = validateScaffold({ appId: cfg.appId, scope: 'user', files: buildScaffoldFiles({ ...cfg, name }, { sdkVersion: '1.2.3' }) }, { ...env, rendered });
    assert.ok(!('status' in v), JSON.stringify(v));
    return payloadHash(v.request.payload); // what the approval binds
  };
  assert.equal(digest(true), digest(true), 'the shell\'s own fresh originId is not part of the decision');
  assert.notEqual(digest(true), digest(true, 'Other'), 'everything else still is');
  assert.notEqual(digest(false), digest(false), 'files a client sent are bound byte for byte');
});
