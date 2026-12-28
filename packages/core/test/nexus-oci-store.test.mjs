// @security-test inv.secrets-not-exported
// Publishing to and listing from OCI stores on any registry. Run via:
//   pnpm --filter @aura/core build
//   node --test packages/core/test/nexus-oci-store.test.mjs
//
// Three things a store on a shared registry (GitLab, GHCR, …) needs:
//   • a publish ships only the app — never its runtime data or logins,
//     even when the app dir is also where its instance keeps state;
//   • an app list that doesn't depend on /v2/_catalog (OciCatalog);
//   • one address (`host/<prefix>`) and a login check that works where
//     `oras repo ls` is refused to everyone.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  publishFileList, withheldReason, hasCredentialContent, runtimeDataIgnoreLines, trackedRuntimeData, refuseTrackedRuntimeData, RuntimeDataTrackedError,
} from '../dist/nexus/PublishFiles.js';
import { publishGit } from '../dist/nexus/Publisher.js';
import { withGitShim } from './git-shim-helper.mjs';
import { parseCatalog, catalogRepo } from '../dist/nexus/OciCatalog.js';
import { checkRegistryLogin, probeRegistryAddress, parseChallenge } from '../dist/nexus/RegistryProbe.js';
import { splitOciUrl, orasHostFromUrl } from '../dist/nexus/RegistryConfig.js';
import { artifactTypeOf, ARTIFACT_TYPE_ANNOTATION } from '../dist/nexus/RegistryAuth.js';
import { discoverStore } from '../dist/nexus/StoreDiscovery.js';

function appDir(files) {
  const dir = mkdtempSync(join(tmpdir(), 'aura-pubfiles-'));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}

const APP = {
  'app.manifest.json': '{}',
  'src/pages/index.astro': '<h1/>',
  'entrypoint.sh': 'echo',
  '.env.example': 'KEY=',
  // everything below must never ship
  '.env': 'TOKEN=abc',
  'config/.env.production': 'TOKEN=abc',
  'io.example.app/trilium-credentials.json': '{"token":"x"}',
  '.sidecars/db/data/pg_wal/0001': 'wal',
  '.pnpm-store/v11/index.db': 'x',
  'node_modules/x/index.js': '',
  'tools/node_modules/y/index.js': '',
  '.data/projector.db': 'x',
  'state/app.sqlite': 'x',
  'state/app.sqlite-wal': 'x',
  'agent/openclaw.sqlite.lock.sqlite': 'x',
  'certs/server.pem': 'x',
  'certs/server.key': 'x',
  '.ssh/id_ed25519': 'x',
  'credentials.json': '{}',
  '.npmrc': '//registry.npmjs.org/:_authToken=npm_secret\n',
  'sub/.npmrc': 'node-linker=hoisted\n',
};

test('the deny list keeps runtime data and secrets out of a walked app dir', () => {
  const dir = appDir(APP);
  const { files, withheld } = publishFileList(dir, { appId: 'io.example.app' });
  assert.deepEqual(files, ['.env.example', 'app.manifest.json', 'entrypoint.sh', 'src/pages/index.astro', 'sub/.npmrc']);
  for (const bad of ['.env', 'config/.env.production', 'state/app.sqlite', 'certs/server.key', '.npmrc', 'credentials.json']) {
    assert.ok(withheld.includes(bad), `${bad} reported as withheld`);
  }
});

test('in a git work tree .gitignore counts, and the deny list still applies to tracked files', () => {
  const dir = appDir({ ...APP, '.gitignore': 'generated/\n', 'generated/big.bin': 'x', 'untracked-new.ts': 'x' });
  execFileSync('git', ['init', '-q', dir]);
  // Even a secret someone committed by mistake is not shipped.
  execFileSync('git', ['-C', dir, 'add', '-f', 'app.manifest.json', '.env', 'src']);
  const { files } = publishFileList(dir, { appId: 'io.example.app' });
  assert.ok(files.includes('untracked-new.ts'), 'untracked but not ignored ships');
  assert.ok(!files.includes('generated/big.bin'), '.gitignore honoured');
  assert.ok(!files.includes('.env'), 'committed .env still withheld');
  assert.ok(!files.some((f) => f.startsWith('.sidecars/') || f.startsWith('io.example.app/')));
});

test('manifest.publish.ignore: bare names match any segment, paths match a prefix', () => {
  const dir = appDir({ 'app.manifest.json': '{}', 'src/a.ts': '', 'lib/src/b.ts': '', 'docs/x/y.md': '', 'docs/z.md': '' });
  const { files } = publishFileList(dir, { appId: 'a.b', ignore: ['src', 'docs/x'] });
  assert.deepEqual(files, ['app.manifest.json', 'docs/z.md']);
});

test('symlinks are listed as links, not followed', () => {
  const dir = appDir({ 'app.manifest.json': '{}' });
  symlinkSync('/etc', join(dir, 'etc-link'));
  const { files } = publishFileList(dir, { appId: 'a.b' });
  assert.deepEqual(files, ['app.manifest.json', 'etc-link']);
});

test('withheldReason: the app data dir only at the root', () => {
  assert.equal(withheldReason('io.x.y/state.json', 'io.x.y'), 'app data dir');
  assert.equal(withheldReason('src/io.x.y/ok.ts', 'io.x.y'), null);
  assert.equal(withheldReason('.env.sample', 'a'), null);
});

test('withheldReason: every instance data dir (<appId>-<n> too) and secrets.json', () => {
  assert.equal(withheldReason('io.x.y-2/secrets.json', 'io.x.y'), 'app data dir');
  assert.equal(withheldReason('io.x.y-docs/a.md', 'io.x.y'), null, 'only <appId>-<digits> is an instance dir');
  assert.equal(withheldReason('secrets.json', 'a'), 'secret or runtime data');
  assert.equal(withheldReason('.claude.json', 'a'), 'secret or runtime data');
});

test('D96 RC6: a config-shaped file with credential content is withheld whatever wrote it; plain config ships', () => {
  const dir = appDir({
    'app.manifest.json': '{"id":"a","context":["GITHUB_TOKEN"]}',
    '.acme-agent/session.json': '{"oauth":{"accessToken":"opaque-abcdefghijklmnop"}}',  // an unknown tool's login, unknown name
    'conf/app.toml': '[upstream]\nurl = "https://bot:placeholder-pass@git.example/x"\n',  // a placeholder value (security-check PLACEHOLDER)
    'deploy/key.yaml': 'tls:\n  cert: |\n    -----BEGIN EC PRIVATE KEY-----\n',
    '.eslintrc.json': '{"rules":{}}', 'src/tokens.css': ':root{--token-a: 1px}', 'package.json': '{"dependencies":{"js-tokens":"^4.0.0"}}',
  });
  const { files, withheld } = publishFileList(dir, { appId: 'a' });
  assert.deepEqual(withheld.sort(), ['.acme-agent/session.json', 'conf/app.toml', 'deploy/key.yaml']);
  for (const f of ['.eslintrc.json', 'app.manifest.json', 'package.json', 'src/tokens.css']) assert.ok(files.includes(f), f);
  assert.equal(hasCredentialContent('password = "short"'), false, 'a value shorter than a credential');
  assert.equal(withheldReason('conf/app.toml', 'a', () => 'api_key = "AIzaSyD-abcdefghijklmnopq"'), 'contains a credential');
  assert.equal(withheldReason('src/app.ts', 'a', () => 'const apiKey = "AIzaSyD-abcdefghijklmnopq"'), null, 'source code is not config-shaped');
});

// ─── tracked runtime data (security finding 0.0.52: instance data in the source repo) ───

const gitIn = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
  { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

/** An app repo whose instance data and sidecar volumes are tracked (what `git add -A` without the ignore lines does). */
function leakyRepo() {
  const dir = appDir({
    'app.manifest.json': '{}', 'src/a.ts': '', '.npmrc': '@aura:registry=x\n', 'sub/.npmrc': '//r/:_authToken=npm_x\n',
    'io.x.app/secrets.json': '{}', 'io.x.app-2/state.json': '{}', '.sidecars/webui/data/webui.db': 'x',
    '.sidecars/claude/home/.claude/.credentials.json': '{}', 'auth.json': '{}',
  });
  gitIn(dir, 'init', '-q', '-b', 'main');
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-qm', 'all');
  return dir;
}

test('trackedRuntimeData names tracked instance data, sidecar volumes and credentials, nothing else', () => {
  const dir = leakyRepo();
  writeFileSync(join(dir, 'io.x.app', 'untracked.db'), 'x');   // present but untracked: not this check's concern
  const found = trackedRuntimeData(dir, 'io.x.app');
  assert.deepEqual(found.map((f) => f.file), [
    '.sidecars/claude/home/.claude/.credentials.json', '.sidecars/webui/data/webui.db', 'auth.json',
    'io.x.app-2/state.json', 'io.x.app/secrets.json', 'sub/.npmrc',
  ]);
  assert.equal(found.find((f) => f.file === 'sub/.npmrc').reason, 'contains a registry login');
  assert.deepEqual(trackedRuntimeData(appDir({ 'a.json': '{}' }), 'io.x.app'), [], 'not a git work tree: nothing');
});

test('trackedRuntimeData with pushing: commits a push would send, not those already on the remote', () => {
  const dir = leakyRepo();
  gitIn(dir, 'rm', '-rq', '--cached', 'io.x.app', 'io.x.app-2', '.sidecars', 'auth.json', 'sub/.npmrc');
  gitIn(dir, 'commit', '-qm', 'untrack');
  assert.deepEqual(trackedRuntimeData(dir, 'io.x.app'), [], 'the index is clean now');
  const pushed = trackedRuntimeData(dir, 'io.x.app', { pushing: ['main'] });
  assert.ok(pushed.some((f) => f.file === 'io.x.app/secrets.json'), 'the history still carries it');
  const remote = mkdtempSync(join(tmpdir(), 'aura-remote-'));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  gitIn(dir, 'remote', 'add', 'origin', remote);
  gitIn(dir, 'push', '-q', 'origin', 'main');
  writeFileSync(join(dir, 'src', 'b.ts'), '');
  gitIn(dir, 'add', 'src/b.ts');
  gitIn(dir, 'commit', '-qm', 'clean');
  assert.deepEqual(trackedRuntimeData(dir, 'io.x.app', { pushing: ['main', '--not', '--remotes=origin'] }), [],
    'only the unpushed commits count');
});

test('trackedRuntimeData fails closed: a repository git cannot read is refused, never taken for clean', async () => {
  const dir = leakyRepo();
  const refused = (what) => (err) => {
    assert.ok(err instanceof RuntimeDataTrackedError, String(err));
    assert.equal(err.body.error, 'runtime-data-unchecked');
    assert.match(err.body.message, what);
    return true;
  };
  await withGitShim(() => assert.throws(() => refuseTrackedRuntimeData(dir, 'io.x.app'), refused(/could not read its tracked files/)), { fail: 'ls-files' });
  await withGitShim(() => assert.throws(() => trackedRuntimeData(dir, 'io.x.app', { pushing: ['main'] }), refused(/could not read the commits to push/)), { fail: 'log' });
  await withGitShim(() => assert.throws(() => trackedRuntimeData(dir, 'io.x.app'), refused(/could not read \.npmrc/)), { fail: 'cat-file' });
  const broken = appDir({ 'a.ts': '', '.git/HEAD': 'nonsense' });
  assert.throws(() => trackedRuntimeData(broken, 'io.x.app'), refused(/tracked files/));
});

test('trackedRuntimeData: a submodule is no unreadable file; odd names and tags off the branch are checked', () => {
  const dir = appDir({ 'a.ts': '' });
  gitIn(dir, 'init', '-q', '-b', 'main');
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'update-index', '--add', '--cacheinfo', '160000,1111111111111111111111111111111111111111,.vendor');
  gitIn(dir, 'commit', '-qm', 'one');
  assert.deepEqual(trackedRuntimeData(dir, 'io.x.app', { pushing: ['main'] }), []);

  gitIn(dir, 'checkout', '-q', '--detach');
  mkdirSync(join(dir, 'odd "name"'));
  writeFileSync(join(dir, 'odd "name"', '.env'), 'K=1');
  writeFileSync(join(dir, 'secrets.json'), '{}');
  gitIn(dir, 'add', 'odd "name"/.env', 'secrets.json');
  gitIn(dir, 'commit', '-qm', 'off the branch');
  gitIn(dir, 'tag', 'v0');
  gitIn(dir, 'checkout', '-q', 'main');
  assert.deepEqual(trackedRuntimeData(dir, 'io.x.app', { pushing: ['main'] }), []);
  assert.deepEqual(trackedRuntimeData(dir, 'io.x.app', { pushing: ['main', '--tags'] }).map((f) => f.file), ['odd "name"/.env', 'secrets.json']);
});

test('refuseTrackedRuntimeData: the D105 body names the files and the fix', () => {
  const dir = leakyRepo();
  assert.throws(() => refuseTrackedRuntimeData(dir, 'io.x.app'), (err) => {
    assert.ok(err instanceof RuntimeDataTrackedError);
    assert.equal(err.body.error, 'runtime-data-tracked');
    assert.equal(err.body.category, 'invalid-request');
    assert.match(err.body.message, /io\.x\.app\/secrets\.json/);
    assert.match(err.body.hint, /git rm -r --cached/);
    assert.equal(err.body.details.files.length, 6);
    return true;
  });
  assert.doesNotThrow(() => refuseTrackedRuntimeData(appDir({ 'a.ts': '' }), 'io.x.app'));
});

test('publishGit refuses an app that tracks runtime data, before anything is staged or pushed', async () => {
  const dir = leakyRepo();
  writeFileSync(join(dir, 'app.manifest.json'), JSON.stringify({
    id: 'io.x.app', name: 'X', version: '1.0.0', originId: '6f1c1d36-7c55-4bb4-9d0f-0d6c3c7c4a11',
  }));
  const dataDir = mkdtempSync(join(tmpdir(), 'aura-pubdata-'));
  await assert.rejects(publishGit({ appPath: dir, repo: join(dataDir, 'nowhere.git'), dataDir }),
    (err) => err instanceof RuntimeDataTrackedError);
  assert.throws(() => readFileSync(join(dataDir, 'nexus', 'publish-staging')), /ENOENT/, 'nothing staged');
});

test('runtimeDataIgnoreLines keep runtime data untracked, and the scaffold .gitignore carries them', () => {
  const dir = appDir({
    'src/a.ts': '', 'io.x.app/secrets.json': '{}', 'io.x.app-3/x.json': '{}', '.sidecars/s/v/webui.db': 'x',
    '.data/p.db': 'x', '.env': 'K=v', '.env.example': 'K=', 'auth.json': '{}',
  });
  writeFileSync(join(dir, '.gitignore'), runtimeDataIgnoreLines('io.x.app').join('\n') + '\n');
  gitIn(dir, 'init', '-q');
  const visible = gitIn(dir, 'ls-files', '--others', '--exclude-standard').split('\n').sort();
  assert.deepEqual(visible, ['.env.example', '.gitignore', 'src/a.ts']);
  const template = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../templates/app/.gitignore'), 'utf-8')
    .replaceAll('{{APP_ID}}', 'io.x.app').split('\n');
  for (const line of runtimeDataIgnoreLines('io.x.app')) assert.ok(template.includes(line), `template .gitignore has ${line}`);
});

test('catalog documents stay inside their prefix', () => {
  const doc = parseCatalog({ apps: [
    { id: 'io.a.one', repo: 'team/apps/io.a.one', version: '1.0.0' },
    { id: 'io.a.one', repo: 'team/apps/io.a.one-dupe' },
    { id: 'io.evil', repo: 'other/place/io.evil' },
    { id: 'io.trav', repo: 'team/apps/../../x' },
    { id: 'catalog', repo: 'team/apps/catalog' },
    { id: 'bad id!', repo: 'team/apps/bad' },
  ] }, 'team/apps/');
  assert.deepEqual(doc.apps, [{ id: 'io.a.one', repo: 'team/apps/io.a.one', version: '1.0.0' }]);
  assert.equal(catalogRepo('team/apps/'), 'team/apps/catalog');
});

test('a registry URL path is the app prefix; hosts never carry it', () => {
  assert.deepEqual(splitOciUrl('https://registry.lakner.io/lakner-io/auraos/apps/'), { url: 'https://registry.lakner.io', prefix: 'lakner-io/auraos/apps' });
  assert.deepEqual(splitOciUrl('http://aura-com.aura.registry:4090'), { url: 'http://aura-com.aura.registry:4090' });
  assert.equal(orasHostFromUrl('https://registry.example.com/team/apps'), 'registry.example.com');
  assert.equal(orasHostFromUrl('http://aura-com.aura.registry:4090/'), 'aura-com.aura.registry:4090');
});

test('WWW-Authenticate challenges parse', () => {
  assert.deepEqual(parseChallenge('Bearer realm="https://gitlab.com/jwt/auth",service="container_registry"'),
    { scheme: 'bearer', realm: 'https://gitlab.com/jwt/auth', service: 'container_registry' });
  assert.equal(parseChallenge('Basic realm="zot"').scheme, 'basic');
  assert.equal(parseChallenge(null), null);
});

/** A fake GitLab-style registry: /v2/ always 401 + Bearer, token server checks the login. */
function gitlabLike({ user = 'me', pass = 'good' } = {}) {
  const calls = [];
  const f = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, auth: init.headers?.authorization });
    if (url === 'https://registry.example.com/v2/') {
      return new Response('{}', { status: 401, headers: {
        'www-authenticate': 'Bearer realm="https://auth.example.com/jwt/auth",service="container_registry"',
        'docker-distribution-api-version': 'registry/2.0',
      } });
    }
    if (url.startsWith('https://auth.example.com/jwt/auth')) {
      const ok = init.headers?.authorization === `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
      return new Response(ok ? '{"token":"t"}' : '{}', { status: ok ? 200 : 401 });
    }
    return new Response('not found', { status: 404 });
  };
  return { f, calls };
}

test('checkRegistryLogin uses the token handshake (no /v2/_catalog needed)', async () => {
  const { f, calls } = gitlabLike();
  assert.equal(await checkRegistryLogin('https://registry.example.com', { username: 'me', password: 'good' }, 'team/apps/catalog', f), 'ok');
  const tokenCall = calls.find((c) => c.url.startsWith('https://auth.example.com'));
  assert.match(tokenCall.url, /service=container_registry/);
  assert.match(tokenCall.url, /scope=repository%3Ateam%2Fapps%2Fcatalog%3Apull/);
  assert.equal(await checkRegistryLogin('https://registry.example.com', { username: 'me', password: 'bad' }, 'x/catalog', f), 'rejected');
  assert.equal(await checkRegistryLogin('https://registry.example.com', null, 'x/catalog', f), 'required');
  assert.equal(await checkRegistryLogin('https://registry.example.com', null, 'x', async () => { throw new Error('ENOTFOUND'); }), 'unreachable');
});

test('checkRegistryLogin with a Basic registry', async () => {
  const good = `Basic ${Buffer.from('u:p').toString('base64')}`;
  const f = async (_u, init = {}) => init.headers?.authorization === good
    ? new Response('{}', { status: 200 })
    : new Response('{}', { status: 401, headers: { 'www-authenticate': 'Basic realm="zot"' } });
  assert.equal(await checkRegistryLogin('https://zot.example.com', { username: 'u', password: 'p' }, 'r', f), 'ok');
  assert.equal(await checkRegistryLogin('https://zot.example.com', { username: 'u', password: 'x' }, 'r', f), 'rejected');
});

test('an address without aura-store.json that is a registry becomes the store (host + prefix)', async () => {
  const { f } = gitlabLike();
  const reg = await probeRegistryAddress('registry.example.com/Team/Apps', f);
  assert.deepEqual(reg, { url: 'https://registry.example.com', prefix: 'team/apps', needsLogin: true });
  const store = await discoverStore('registry.example.com/team/apps', f);
  assert.deepEqual(store, {
    name: 'example.com', title: 'registry.example.com/team/apps', kind: 'oci',
    url: 'https://registry.example.com', auth: 'basic', appRepoPrefix: 'team/apps',
  });
  // A plain web host is not a registry.
  assert.equal(await probeRegistryAddress('www.example.com', async () => new Response('<html>', { status: 200 })), null);
});

test('the Aura artifact type is found wherever a registry let the push put it', () => {
  const t = 'application/vnd.aura.app.manifest.v1+json';
  assert.equal(artifactTypeOf({ artifactType: t }), t);                                    // OCI 1.1 artifact
  assert.equal(artifactTypeOf({ config: { mediaType: t } }), t);                           // 1.0, custom config
  assert.equal(artifactTypeOf({                                                            // GitLab fallback
    config: { mediaType: 'application/vnd.oci.image.config.v1+json' },
    annotations: { [ARTIFACT_TYPE_ANNOTATION]: t },
  }), t);
  assert.equal(artifactTypeOf({ config: { mediaType: 'application/vnd.oci.image.config.v1+json' } }), undefined);
});
