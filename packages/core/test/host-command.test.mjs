// The host commands AuraOS shows people (runtimes/container/names.ts `hostShellCommand`): they reach the shell
// container on every installation. It is named `aura-<scope>-shell`; `aura-shell` is only its DNS alias on the Docker
// network, so `docker exec aura-shell …` fails. The last test keeps that form out of everything people read.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hostShellCommand, hostShellLogs } from '../dist/runtimes/container/names.js';
import * as master from '../dist/runtimes/container/master.js';
import { ownershipPendingMessage } from '../dist/app-manager/LifecycleEngine.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

test('with the scope the command names the container, without one it finds it by its label', () => {
  assert.equal(hostShellCommand('aura setup-code', '6cd3d3e7'), 'docker exec -it aura-6cd3d3e7-shell aura setup-code');
  assert.equal(hostShellLogs('6cd3d3e7'), 'docker logs aura-6cd3d3e7-shell');
  for (const none of [undefined, null, '']) {
    assert.equal(hostShellCommand('aura setup-code', none), 'docker exec -it $(docker ps -q --filter label=aura.kind=shell) aura setup-code');
    assert.equal(hostShellLogs(none), 'docker logs $(docker ps -q --filter label=aura.kind=shell)');
  }
  assert.throws(() => hostShellCommand('aura setup-code', 'x; rm'), /not a physical scope/);
  assert.equal(master.hostShellCommand, hostShellCommand, 'the CLI\'s entry gives the same function');
});

test('both compose files give the shell the name and the label the commands use', () => {
  for (const f of ['docker-compose.yml', 'docker-compose.release.yml']) {
    const service = /\n {2}aura-os:\n([\s\S]*?)(?=\n {2}\S|\n\S|$)/.exec(read(f))?.[1] ?? '';
    assert.match(service, /container_name: aura-\$\{AURA_SCOPE[^}]*\}-shell\n/, f);
    assert.match(service, /aura\.kind: shell\n/, f);
  }
});

// Identity first: it refuses a checkout with a data volume from before the scoped names. Run the other way round, or
// not joined by &&, developer-env.sh has recorded 127.0.0.1 and PRoot off by then, and the migration keeps those.
const IDENTITY = 'sh os/install/identity-env.sh .env';
const RECORD = 'sh os/developer-env.sh write --dir . --bind 127.0.0.1 --proot false';
/** Every place that tells people to run the two scripts, as the commands it gives. */
function setupCommands() {
  const message = [...read('docker-compose.yml').matchAll(/\$\{AURA_(?:SYSTEM_ID|SCOPE):\?([^}]*)\}/g)].map((m) => m[1]);
  assert.equal(message.length, 4);
  for (const m of message) assert.doesNotMatch(m, /: | #/, 'plain YAML');
  const landing = read('landing/index.html');
  const pages = [
    read('README.md'), read('apps/com.aura.docs/fumadocs-site/content/docs/installation.mdx'),
    landing.replace(/<[^>]*>/g, '').replaceAll('&amp;', '&'), /var cmd = "([^"]*)"/.exec(landing)[1].replaceAll('\\n', '\n'),
  ];
  return [...message, ...pages].map((text, i) => {
    const m = /sh os\/(?:install\/identity-env|developer-env)\.sh[^\n]*?(?:&&\s+sh os\/[^\n]*?)?(?= \(they write|\n)/.exec(text);
    assert.ok(m, `no commands in place ${i}`);
    return m[0];
  });
}

test('the identity comes first wherever the two setup scripts are named, and stops the second when it refuses', () => {
  const all = setupCommands();
  assert.equal(all.length, 8);
  for (const c of all) assert.equal(c.replace(/\s+/g, ' '), `${IDENTITY} && ${RECORD}`);
});

test('the setup commands, with both real scripts: an old data volume leaves .env byte-identical; a fresh checkout gets a complete one', () => {
  const run = (command, { legacy, env }) => {
    const t = mkdtempSync(join(tmpdir(), 'aura-setup-'));
    const dir = join(t, 'auraos');
    mkdirSync(join(dir, 'os/install'), { recursive: true });
    for (const f of ['os/developer-env.sh', 'os/install/identity-env.sh']) copyFileSync(join(ROOT, f), join(dir, f));
    if (env !== undefined) writeFileSync(join(dir, '.env'), env);
    // The stub knows one volume at most; everything else a script might ask it fails.
    writeFileSync(join(t, 'docker'), `#!/bin/sh\n[ "$*" = "volume inspect ${legacy ? 'auraos_aura-app-data' : 'none'}" ]\n`, { mode: 0o755 });
    try {
      const r = spawnSync('sh', ['-c', command], { cwd: dir, encoding: 'utf8', timeout: 30_000, env: { ...process.env, PATH: `${t}:${process.env.PATH}` } });
      const file = join(dir, '.env');
      const check = spawnSync('sh', ['os/developer-env.sh', 'check', '--dir', '.'], { cwd: dir, encoding: 'utf8' });
      return { status: r.status, err: r.stderr, env: existsSync(file) ? readFileSync(file, 'utf8') : undefined, check: check.status };
    } finally { rmSync(t, { recursive: true, force: true }); }
  };
  for (const command of new Set(setupCommands())) {
    for (const env of [undefined, '', '# mine\nAURA_PORT=3000\n']) {
      const old = run(command, { legacy: true, env });
      assert.equal(old.status, 3, old.err);
      assert.match(old.err, /pre-D121 data volume \(auraos_aura-app-data\).*nothing was changed/);
      assert.equal(old.env, env, 'byte-identical');
      const fresh = run(command, { legacy: false, env });
      assert.equal(fresh.status, 0, fresh.err);
      assert.ok(fresh.env.startsWith(env ?? ''), 'what was there stays');
      for (const line of [/^AURA_SYSTEM_ID=[0-9a-f-]{36}$/m, /^AURA_SCOPE=[0-9a-f]{8}$/m, /^COMPOSE_PROJECT_NAME=aura-[0-9a-f]{8}$/m,
        /^AURA_BIND=127\.0\.0\.1$/m, /^AURA_PROOT_HOST=false$/m, /^COMPOSE_FILE=docker-compose\.yml:docker-compose\.no-proot\.yml$/m]) assert.match(fresh.env, line);
      assert.equal(fresh.check, 0);
    }
  }
  // The other order, on the same old volume, is what this guards against.
  assert.match(run(`${RECORD} && ${IDENTITY}`, { legacy: true }).env, /^AURA_BIND=127\.0\.0\.1$/m);
});

test('the ownership message names this installation\'s container', () => {
  assert.match(ownershipPendingMessage('com.aura.terminal', '6cd3d3e7'), /from the host: docker exec -it aura-6cd3d3e7-shell aura admin homes ownership/);
});

test('files that cannot import the source carry its exact text', () => {
  assert.ok(read('os/boot-splash.mjs').includes(`<code>${hostShellLogs()}</code>`), 'the page before the shell is built');
  assert.ok(read('os/home-seed/AGENTS.md').includes(`\`${hostShellCommand('aura …')}\``), 'the primer in a user\'s home');
});

// The label form reaches one running AuraOS only: with none or several it fails or takes the wrong one (tried on a VM).
test('pages that show the label form say how to name the container instead', () => {
  const DOCS = 'apps/com.aura.docs/fumadocs-site/content/docs';
  const pages = ['README.md', ...files(DOCS)].filter((p) => read(p).includes('docker ps -q --filter label=aura.kind=shell'));
  for (const p of ['README.md', join(DOCS, 'installation.mdx'), join(DOCS, 'infrastructure-configuration.mdx')]) assert.ok(pages.includes(p), `${p}: ${pages.join(', ')}`);
  for (const p of pages) assert.match(read(p), /troubleshooting\/?#find-the-auraos-container-on-the-host|^## Find the AuraOS container on the host$/m, p);
  const text = read(join(DOCS, 'troubleshooting.mdx')).replace(/\s+/g, ' ');
  for (const said of ['No such container: aura', 'executable file not found', 'docker ps -a --filter label=aura.kind=shell']) assert.ok(text.includes(said), said);
});

// A docker command whose container is `aura-shell` (not `aura-<scope>-shell`, not a URL such as http://aura-shell:3000).
const OLD = /\bdocker(?:\s+compose)?\s+(?:exec|logs|restart)\b[^\n]*?(?<![\w/.-])aura-shell(?![\w:-])/;
const TEXT = /\.(?:[cm]?[jt]sx?|astro|mdx?|html|json|ya?ml|sh)$/;
const SKIP = new Set(['node_modules', 'dist', '.next', '.astro', '.source']);

function files(dir) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return SKIP.has(e.name) ? [] : files(p);
    return e.isFile() && TEXT.test(e.name) ? [p] : [];
  });
}
const sources = (group) => readdirSync(join(ROOT, group), { withFileTypes: true }).filter((e) => e.isDirectory())
  .flatMap((e) => ['src', 'server'].map((d) => join(group, e.name, d)))
  .filter((d) => { try { return readdirSync(join(ROOT, d)).length > 0; } catch { return false; } });

test('no text people read names `docker exec|logs|restart … aura-shell`', () => {
  assert.match('Run docker exec -it aura-shell aura setup-code', OLD);
  assert.match('see `docker logs --tail 40 aura-shell`', OLD);
  assert.doesNotMatch('docker exec -it aura-<scope>-shell aura setup-code', OLD);
  assert.doesNotMatch('docker exec aura-6cd3d3e7-shell curl http://aura-shell:3000/api/auth/status', OLD);
  const scanned = [
    ...sources('packages').flatMap(files), ...sources('apps').flatMap(files),
    ...files('apps/com.aura.docs/fumadocs-site/content'), ...files('landing'), ...files('os/home-seed'),
    'os/boot-splash.mjs', 'install.sh', 'README.md', 'AGENTS.md',
  ];
  assert.ok(scanned.length > 500, `only ${scanned.length} files found`);
  const hits = scanned.flatMap((p) => {
    // A string split over lines ('… docker exec ' + 'aura-shell …') is read as one.
    const joined = read(p).replace(/(['"`])\s*\n?\s*\+\s*(['"`])/g, '');
    return joined.split('\n').filter((l) => OLD.test(l)).map((l) => `${relative('.', p)}: ${l.trim().slice(0, 160)}`);
  });
  assert.deepEqual(hits, [], 'the container is aura-<scope>-shell: use hostShellCommand / hostShellLogs (in the docs: docker exec -it aura-<scope>-shell …, or the label form)');
});
