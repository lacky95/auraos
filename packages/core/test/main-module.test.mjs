// os/main-module.mjs: the entry scripts' main-module check (D94 IC-5). In the Normal layout
// /workspace is a symlink to the release; node resolves the main module to its real path, so a
// plain `fileURLToPath(import.meta.url) === process.argv[1]` was false there and the script exited
// 0 having done nothing (render.mjs: the infrastructure config was never rendered).
//
//   node tools/run-tests.mjs --only=core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, tmp } from './release-fixtures.mjs';
import { EXAMPLE, exampleFixture } from './infra-fixtures.mjs';

const { isMainModule } = await import(join(ROOT, 'os/main-module.mjs'));
const STORE = await import(join(ROOT, 'os/infra/store.mjs'));

/** A temp dir with `ws` -> the repo root: the Normal layout's /workspace -> /releases/<id>. */
const linkedRoot = () => { const d = tmp('aura-main-'); symlinkSync(ROOT, join(d, 'ws')); return join(d, 'ws'); };
const node = (args, opts = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 30_000, ...opts });

test('isMainModule: true through the real path and through a symlinked one, false when imported or without argv[1]', () => {
  const real = tmp('aura-main-real-');
  const helper = pathToFileURL(join(ROOT, 'os/main-module.mjs')).href;
  writeFileSync(join(real, 'probe.mjs'), `import { isMainModule } from ${JSON.stringify(helper)};\nexport const main = isMainModule(import.meta.url);\nif (main) process.stdout.write('main');\n`);
  writeFileSync(join(real, 'importer.mjs'), `import { main } from './probe.mjs';\nprocess.stdout.write(\`imported:\${main}\`);\n`);
  const link = join(tmp('aura-main-link-'), 'ws');
  symlinkSync(real, link);
  assert.equal(node([join(real, 'probe.mjs')]).stdout, 'main', 'real path');
  assert.equal(node([join(link, 'probe.mjs')]).stdout, 'main', 'symlinked dir (the Normal layout /workspace)');
  assert.equal(node(['probe.mjs'], { cwd: link }).stdout, 'main', 'relative path through the link');
  assert.equal(node([join(real, 'importer.mjs')]).stdout, 'imported:false', 'imported: not main');
  assert.equal(node([join(link, 'importer.mjs')]).stdout, 'imported:false', 'imported through the link: not main');
  const url = pathToFileURL(join(real, 'probe.mjs')).href;
  assert.equal(isMainModule(url, undefined), false, 'no argv[1] (node -e, stdin)');
  assert.equal(isMainModule(url, ''), false);
  assert.equal(isMainModule(url, join(real, 'missing.mjs')), false, 'an unresolvable argv[1] is another file');
  assert.equal(isMainModule(url, join(link, 'probe.mjs')), true);
});

// Every os/ and tools/ entry script that checks for main: started through the symlinked root with no
// arguments it must answer (usage, exit 64), never exit 0 silently.
const ENTRIES = ['os/infra/render.mjs', 'os/install/installer.mjs', 'os/release/builder.mjs', 'os/release/activate.mjs',
  'os/release-verify.mjs', 'os/release/migrate-d121.mjs', 'tools/release/cut.mjs', 'tools/release/sign.mjs'];

test('entry scripts run main() when started through a symlinked /workspace', () => {
  const ws = linkedRoot();
  for (const f of ENTRIES) {
    const r = node([join(ws, f)]);
    assert.equal(r.status, 64, `${f} through the link: ${r.status} ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /usage/, f);
  }
});

test('no entry script compares import.meta.url with process.argv[1] itself (os/main-module.mjs is the one check)', () => {
  const files = (dir) => readdirSync(join(ROOT, dir), { recursive: true }).filter((p) => /\.m?js$/.test(p) && !p.includes('node_modules')).map((p) => join(dir, p));
  // os/pnpm/install.mjs (D94-PNPM) is bound alone into the Docker build (/run/aura-pnpm, never a symlink): it cannot import the helper.
  const ALONE = new Set(['os/main-module.mjs', 'os/pnpm/install.mjs']);
  const bad = [];
  for (const f of [...files('os'), ...files('tools')]) {
    if (ALONE.has(f)) continue;
    const s = readFileSync(join(ROOT, f), 'utf8');
    if (/process\.argv\[1\][^\n;]*import\.meta\.url|import\.meta\.url[^\n;]*process\.argv\[1\]/.test(s)) bad.push(f);
  }
  for (const f of ENTRIES) assert.match(readFileSync(join(ROOT, f), 'utf8'), /\bisMainModule\(import\.meta\.url\)/, f);
  assert.deepEqual(bad, [], 'use isMainModule(import.meta.url) from os/main-module.mjs');
});

test('render.mjs apply through a symlinked /workspace renders the config (os/release-entry.sh)', () => {
  const ws = linkedRoot();
  const f = exampleFixture(EXAMPLE);
  const data = tmp('aura-data-');
  const dir = STORE.infraDir(data);
  STORE.writeStore(dir, STORE.stageConfig(f.file));
  const sys = join(tmp(), 'sys.pem');
  writeFileSync(sys, '-----BEGIN CERTIFICATE-----\nPUBLIC-ROOTS\n-----END CERTIFICATE-----\n');
  const r = node([join(ws, 'os/infra/render.mjs'), 'apply', '--data', data, '--system-bundle', sys]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^infra: sha256:[0-9a-f]{64} \(rendered\)$/m);
  assert.ok(existsSync(join(dir, 'generated', 'current', 'env.sh')), 'generated/current/env.sh: what release-entry.sh sources');
});

test('the release image copies os/main-module.mjs beside the modules that import it', () => {
  const df = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');
  const release = df.slice(df.indexOf('FROM development AS release'));
  // activate.mjs (/os/release/) and release-verify.mjs (/os/) import ../main-module.mjs and ./main-module.mjs.
  assert.match(release, /^COPY [^\n]*os\/main-module\.mjs [^\n]*\/os\/$/m);
  for (const f of ['os/release/activate.mjs', 'os/release-verify.mjs']) {
    const imports = [...readFileSync(join(ROOT, f), 'utf8').matchAll(/^import [^;]*? from '(\.{1,2}\/[^']+)';$/gms)].map((m) => relative(ROOT, join(ROOT, f, '..', m[1])));
    for (const i of imports) assert.ok(release.includes(i), `${f} imports ${i}: the release stage copies it`);
  }
});
