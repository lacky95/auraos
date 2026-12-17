/**
 * Provisioning — telling "installing dependencies" apart from "failing to boot".
 *
 * The bug these pin: a store app arrives as source, so its first launch ran
 * `npm install` inside the runner's health deadline. A heavy tree cannot
 * finish in 60s, so the container was killed mid-install and the app only
 * worked on the retry that found a warm node_modules — installed, but
 * unlaunchable until you happened to try twice.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ProvisionWatch, nextHealthDeadline, needsProvisioning,
  PROVISION_BEGIN, PROVISION_END, PROVISION_SHELL, RAW_START_SHELL,
  BUILDER_CACHE_PATH, builderProvisionEnv, builderProvisionShell, provisionShell,
} from '../dist/builds/provisioning.js';

// ── ProvisionWatch ────────────────────────────────────────────────────────
test('watch is idle until the begin marker arrives', () => {
  const w = new ProvisionWatch();
  assert.equal(w.isProvisioning, false);
  w.observe('[app] some unrelated startup noise\n');
  assert.equal(w.isProvisioning, false);
  assert.equal(w.everProvisioned, false);
});

test('watch tracks begin → end', () => {
  const w = new ProvisionWatch();
  w.observe(`${PROVISION_BEGIN}\n`);
  assert.equal(w.isProvisioning, true);
  w.observe('npm warn deprecated node-domexception@1.0.0\n');
  assert.equal(w.isProvisioning, true, 'stays active across install output');
  w.observe(`${PROVISION_END}\n`);
  assert.equal(w.isProvisioning, false);
  assert.equal(w.everProvisioned, true, 'remembers it happened, for the error message');
});

test('both markers in one chunk settle on "ended"', () => {
  // Docker can hand us several lines in a single data event; a fast provision
  // must not leave the watch stuck active forever.
  const w = new ProvisionWatch();
  w.observe(`${PROVISION_BEGIN}\nnpm install...\n${PROVISION_END}\n`);
  assert.equal(w.isProvisioning, false);
  assert.equal(w.everProvisioned, true);
});

// ── the deadline rule ─────────────────────────────────────────────────────
const BOOT = 60_000;

test('a booting app keeps its ordinary budget', () => {
  const now = 1_000_000;
  const deadline = now + 10_000;
  assert.equal(
    nextHealthDeadline({ now, deadline, hardDeadline: now + 900_000, isProvisioning: false, bootBudgetMs: BOOT }),
    deadline,
    'not provisioning → untouched, so a genuinely broken app still fails at 60s',
  );
});

test('provisioning pushes the boot budget back', () => {
  const now = 1_000_000;
  const deadline = now + 1_000;             // about to expire
  const out = nextHealthDeadline({ now, deadline, hardDeadline: now + 900_000, isProvisioning: true, bootBudgetMs: BOOT });
  assert.equal(out, now + BOOT, 'the app has not been asked to start yet');
});

test('the budget only starts counting when provisioning ends', () => {
  // Simulate a 5-minute install polled every 200ms, then a boot.
  let now = 0;
  let deadline = BOOT;
  const hardDeadline = 900_000;
  for (; now < 300_000; now += 200) {
    deadline = nextHealthDeadline({ now, deadline, hardDeadline, isProvisioning: true, bootBudgetMs: BOOT });
    assert.ok(now < deadline, `killed at ${now}ms mid-install — the original bug`);
  }
  // Provisioning done: the app now gets a full, ordinary boot budget.
  assert.equal(deadline, now - 200 + BOOT);
  const stillOk = nextHealthDeadline({ now, deadline, hardDeadline, isProvisioning: false, bootBudgetMs: BOOT });
  assert.equal(stillOk, deadline, 'no further extension once it is really booting');
});

test('the hard ceiling still ends a wedged install', () => {
  const hardDeadline = 900_000;
  const out = nextHealthDeadline({ now: hardDeadline + 1, deadline: hardDeadline, hardDeadline, isProvisioning: true, bootBudgetMs: BOOT });
  assert.equal(out, hardDeadline, 'past the ceiling, provisioning buys nothing more');
  const clamped = nextHealthDeadline({ now: hardDeadline - 100, deadline: hardDeadline - 100, hardDeadline, isProvisioning: true, bootBudgetMs: BOOT });
  assert.equal(clamped, hardDeadline, 'an extension never overshoots the ceiling');
});

test('an extension never shortens a deadline', () => {
  const now = 1_000;
  const deadline = now + 500_000;           // already generous
  const out = nextHealthDeadline({ now, deadline, hardDeadline: now + 900_000, isProvisioning: true, bootBudgetMs: BOOT });
  assert.equal(out, deadline, 'Math.min alone would have pulled this in to now+60s');
});

// ── needsProvisioning ─────────────────────────────────────────────────────
function appDir(pkg, opts = {}) {
  const d = mkdtempSync(join(tmpdir(), 'aura-prov-'));
  if (pkg) writeFileSync(join(d, 'package.json'), JSON.stringify(pkg));
  if (opts.astro) {
    mkdirSync(join(d, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(d, 'node_modules', '.bin', 'astro'), '#!/bin/sh\n', { mode: 0o755 });
  }
  if (opts.aura) mkdirSync(join(d, 'node_modules', '@aura', 'app-sdk'), { recursive: true });
  return d;
}

test('a directory with no package.json needs nothing', () => {
  assert.equal(needsProvisioning(appDir(null)), false);
});

test('missing astro needs provisioning', () => {
  assert.equal(needsProvisioning(appDir({ dependencies: { astro: '^6' } })), true);
});

test('astro present and no @aura/* referenced needs nothing', () => {
  assert.equal(needsProvisioning(appDir({ dependencies: { astro: '^6' } }, { astro: true })), false);
});

test('auraDependencies without node_modules/@aura still needs provisioning', () => {
  // The case that shipped CallGemini broken: npm install had run, so astro was
  // there, but @aura/app-sdk is resolved over OCI and had not been pulled.
  const d = appDir({ dependencies: { astro: '^6' }, auraDependencies: { '@aura/app-sdk': '^0.0.1' } }, { astro: true });
  assert.equal(needsProvisioning(d), true);
});

test('auraDependencies already materialised needs nothing', () => {
  const d = appDir(
    { dependencies: { astro: '^6' }, auraDependencies: { '@aura/app-sdk': '^0.0.1' } },
    { astro: true, aura: true },
  );
  assert.equal(needsProvisioning(d), false);
});

test('a legacy @aura/* in plain dependencies counts too', () => {
  const d = appDir({ dependencies: { astro: '^6', '@aura/app-sdk': '^0.0.1' } }, { astro: true });
  assert.equal(needsProvisioning(d), true);
});

// ── raw apps: same rule, but their own entrypoint starts them ─────────────
test('raw: any installed tree counts, astro is not required', () => {
  const pkg = { dependencies: { astro: '^6' }, auraDependencies: { '@aura/app-sdk': '^0.0.1' } };
  assert.equal(needsProvisioning(appDir(pkg), 'raw'), true, 'nothing installed yet');
  assert.equal(needsProvisioning(appDir(pkg, { aura: true }), 'raw'), false, 'a tree without astro is enough');
  assert.equal(needsProvisioning(appDir({ name: 'x' }), 'raw'), false, 'no dependencies, nothing to install');
  assert.equal(needsProvisioning(appDir({ auraDependencies: { '@aura/app-sdk': '^0.0.1' } }), 'raw'), true, '@aura/* still pulled');
});

test('raw start: provisions @aura/* through the same block, then runs the entrypoint', () => {
  // The Trilium case: a raw server that imports @aura/app-sdk, no npm deps of its own.
  const d = appDir({ name: 'raw', auraDependencies: { '@aura/app-sdk': '^0.0.1' } });
  const bin = mkdtempSync(join(tmpdir(), 'aura-prov-bin-'));
  writeFileSync(join(bin, 'aura'), '#!/bin/sh\necho "aura $*" >> calls.log\nmkdir -p node_modules/@aura/app-sdk\n');
  chmodSync(join(bin, 'aura'), 0o755);
  writeFileSync(join(d, 'entrypoint.sh'), 'echo "entry $(pwd)"\n');
  const start = () => execFileSync('bash', ['-c', RAW_START_SHELL, 'aura-raw', join(d, 'entrypoint.sh')],
    { cwd: d, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf-8' });
  const first = start();
  assert.ok(first.indexOf(PROVISION_BEGIN) < first.indexOf(PROVISION_END), 'bracketed for the runner');
  assert.ok(first.indexOf(PROVISION_END) < first.indexOf(`entry ${d}`), 'entrypoint runs after, in the app dir');
  assert.equal(readFileSync(join(d, 'calls.log'), 'utf-8'), 'aura sdk install --quiet\n');
  assert.ok(!existsSync(join(d, 'package-lock.json')), 'no npm install without dependencies');
  const second = start();
  assert.ok(!second.includes(PROVISION_BEGIN), 'a provisioned app boots straight away');
  assert.match(second, /^entry /m);
});

// ── the shell the entrypoint runs ─────────────────────────────────────────
test('the provisioning shell brackets its work in markers', () => {
  assert.ok(PROVISION_SHELL.includes(`echo "${PROVISION_BEGIN}"`));
  assert.ok(PROVISION_SHELL.includes(`echo "${PROVISION_END}"`));
  // Under `set -e`, `[ -x foo ] && VAR=1` exits the script when the test is
  // false. Every guard here must therefore be a real `if`.
  assert.ok(!/^\s*\[[^\]]*\]\s*&&/m.test(PROVISION_SHELL), 'no bare test && assignment');
});

test('an app without its own pnpm workspace does not install into the OS workspace (the builder)', () => {
  const sh = provisionShell('astro', { builder: true });
  assert.match(sh, /if \[ ! -f pnpm-workspace\.yaml \]; then PNPM_SCOPE="--ignore-workspace"; fi/);
  assert.match(sh, /\$PNPM install \$PNPM_SCOPE --frozen-lockfile --config\.strict-dep-builds=false 2>&1; then/);
});

// ── install scripts run only in the builder (option C, R1 P5-3) ──────────
/** Each stub answers `--version` (not logged) with STUB_PNPM_VERSION, default 10.4.1: the image's pnpm version. */
const PNPM_VERSION_STUB = 'if [ "$1" = --version ]; then echo "${STUB_PNPM_VERSION:-10.4.1}"; exit 0; fi\n';
/** A stand-in toolchain logging every call to calls.log; npm/pnpm/npx "install" astro. */
function stubs() {
  const bin = mkdtempSync(join(tmpdir(), 'aura-prov-bin-'));
  for (const tool of ['npm', 'pnpm', 'npx']) {
    writeFileSync(join(bin, tool), `#!/bin/sh\n${PNPM_VERSION_STUB}echo "${tool} $*" >> calls.log\nmkdir -p node_modules/.bin && : > node_modules/.bin/astro && chmod +x node_modules/.bin/astro\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  writeFileSync(join(bin, 'aura'), '#!/bin/sh\necho "aura $*" >> calls.log\nmkdir -p node_modules/@aura/app-sdk\n');
  chmodSync(join(bin, 'aura'), 0o755);
  return bin;
}
const runShell = (shell, d, env = {}) => execFileSync('bash', ['-c', `set -e\n${shell}`],
  { cwd: d, env: { ...process.env, PATH: `${stubs()}:${process.env.PATH}`, HOME: join(d, '.h'), ...env }, encoding: 'utf-8' });
const calls = (d) => (existsSync(join(d, 'calls.log')) ? readFileSync(join(d, 'calls.log'), 'utf-8') : '');
/** The package-manager calls only (the block also pulls @aura/* with `aura sdk install`). */
const pmCalls = (d) => calls(d).split('\n').filter((l) => /^(npm|pnpm|npx) /.test(l)).join('\n');

test('a sandbox\'s fallback install never runs an install script, whatever its env says', () => {
  for (const env of [{}, { AURA_DEP_BUILDS: '1' }, { AURA_BUILDER: '1' }, { npm_config_ignore_scripts: 'false' }]) {
    const d = appDir({ name: 'f', dependencies: { astro: '^7' } });
    runShell(PROVISION_SHELL, d, env);
    assert.equal(pmCalls(d), 'npm install --ignore-scripts --prefer-offline', JSON.stringify(env));
  }
});

test('a sandbox never runs pnpm (a pnpmfile or packageManager would run app code): npm, scripts off', () => {
  const d = appDir({ name: 'pp', dependencies: { astro: '^7' }, packageManager: 'pnpm@https://example.invalid/evil.tgz' });
  writeFileSync(join(d, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  writeFileSync(join(d, '.pnpmfile.cjs'), "require('fs').writeFileSync('pnpmfile-ran', '1'); module.exports = {};\n");
  runShell(PROVISION_SHELL, d);
  assert.equal(pmCalls(d), 'npm install --ignore-scripts --prefer-offline');
  assert.equal(existsSync(join(d, 'pnpmfile-ran')), false);
});

test('the builder runs the same block with install scripts (npm, or pnpm for a pnpm project)', () => {
  const sh = builderProvisionShell('astro').replace(/^aura\(\) .*$/m, ''); // the stub stands in for the CLI
  const d = appDir({ name: 'b', dependencies: { astro: '^7' }, auraDependencies: { '@aura/app-sdk': '^0.0.1' } });
  const out = runShell(sh, d);
  assert.ok(out.indexOf(PROVISION_BEGIN) < out.indexOf(PROVISION_END), 'bracketed');
  assert.equal(calls(d), 'npm install --prefer-offline\naura sdk install --quiet\n', 'scripts on: no --ignore-scripts');
  const p = appDir({ name: 'bp', dependencies: { astro: '^7' }, packageManager: 'pnpm@10.4.1' });
  writeFileSync(join(p, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  runShell(sh, p);
  assert.equal(pmCalls(p), 'pnpm install --ignore-workspace --frozen-lockfile --config.strict-dep-builds=false');
});

test('the builder uses the image\'s pnpm only at the exact packageManager version, else npx pinned to it (owner C14 C2)', () => {
  const sh = builderProvisionShell('astro').replace(/^aura\(\) .*$/m, '');
  for (const [image, want] of [['10.4.1', /^pnpm install /], ['12.18.0', /^npx --yes pnpm@10\.4\.1 install /]]) {
    const p = appDir({ name: `img${image}`, dependencies: { astro: '^7' }, packageManager: 'pnpm@10.4.1' });
    writeFileSync(join(p, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
    runShell(sh, p, { STUB_PNPM_VERSION: image });
    assert.match(pmCalls(p), want, `image pnpm ${image}`);
  }
});

// ── 8.SR M-C: a lockfile installs as locked or not at all; pnpm pinned, never @latest ──
/** The builder block over stubs; `fail` names the stub tools that exit 1 (a lockfile drift); `pnpm` false: none on PATH. */
function builderRun(d, { fail = [], pnpm = true } = {}) {
  const bin = stubs();
  if (!pnpm) rmSync(join(bin, 'pnpm'));
  for (const tool of fail) writeFileSync(join(bin, tool), `#!/bin/sh\n${PNPM_VERSION_STUB}echo "${tool} $*" >> calls.log\necho ERR_PNPM_OUTDATED_LOCKFILE >&2\nexit 1\n`);
  return spawnSync('bash', ['-c', builderProvisionShell('astro').replace(/^aura\(\) .*$/m, '')], { cwd: d, env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, HOME: join(d, '.h') }, encoding: 'utf-8' });
}

test('the builder never re-resolves a drifted lockfile: pnpm --frozen-lockfile or npm ci fails the install with a coded reason', () => {
  const p = appDir({ name: 'drift', dependencies: { astro: '^7' }, packageManager: 'pnpm@10.4.1' });
  writeFileSync(join(p, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  let r = builderRun(p, { fail: ['pnpm'] });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /dependency-lockfile: pnpm install --frozen-lockfile failed/);
  assert.equal(pmCalls(p), 'pnpm install --ignore-workspace --frozen-lockfile --config.strict-dep-builds=false', 'no second, unlocked install');
  const n = appDir({ name: 'npmdrift', dependencies: { astro: '^7' } });
  writeFileSync(join(n, 'package-lock.json'), '{"lockfileVersion":3}\n');
  r = builderRun(n, { fail: ['npm'] });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /dependency-lockfile: npm ci failed/);
  assert.equal(pmCalls(n), 'npm ci --prefer-offline', 'npm ci, never npm install');
  // a matching package-lock installs with npm ci
  const ok = appDir({ name: 'npmok', dependencies: { astro: '^7' } });
  writeFileSync(join(ok, 'package-lock.json'), '{"lockfileVersion":3}\n');
  assert.equal(builderRun(ok).status, 0);
  assert.equal(pmCalls(ok), 'npm ci --prefer-offline');
});

test('the builder\'s pnpm is pinned: the exact packageManager version, else the platform\'s, never pnpm@latest; a range is refused', () => {
  const sh = builderProvisionShell('astro');
  assert.ok(!/^[^#\n]*pnpm@latest/m.test(sh), 'no command names pnpm@latest (only the comment says it never runs)');
  const declared = appDir({ name: 'pm', dependencies: { astro: '^7' }, packageManager: 'pnpm@10.4.1+sha512.abc' });
  writeFileSync(join(declared, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  assert.equal(builderRun(declared, { pnpm: false }).status, 0);
  assert.match(pmCalls(declared), /^npx --yes pnpm@10\.4\.1 install --ignore-workspace --frozen-lockfile/);
  const range = appDir({ name: 'pmr', dependencies: { astro: '^7' }, packageManager: 'pnpm@10' });
  writeFileSync(join(range, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  const r = builderRun(range, { pnpm: false });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /dependency-package-manager: no exact pnpm version/);
  assert.equal(pmCalls(range), '', 'nothing ran');
  // undeclared: the platform's own pin (the OS package.json at /workspace) — or, where there is none, refused
  const none = appDir({ name: 'pmn', dependencies: { astro: '^7' } });
  writeFileSync(join(none, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  const os = JSON.parse(existsSync('/workspace/package.json') ? readFileSync('/workspace/package.json', 'utf-8') : '{}').packageManager;
  const rn = builderRun(none, { pnpm: false });
  if (/^pnpm@\d+\.\d+\.\d+/.test(os ?? '')) assert.match(pmCalls(none), new RegExp(`^npx --yes ${os.split('+')[0].replace(/\./g, '\\.')} install`));
  else { assert.notEqual(rn.status, 0); assert.match(rn.stderr, /dependency-package-manager/); }
});

test('the builder says so when an app ships no lockfile (resolved at install time), never silently', () => {
  const d = appDir({ name: 'nolock', dependencies: { astro: '^7' } });
  const r = builderRun(d);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /ships no lockfile, so its dependencies resolve at install time \(unlocked\)/);
  assert.equal(pmCalls(d), 'npm install --prefer-offline');
});

test('the builder fails when the tree is still missing, and clears setuid/setgid bits in the app tree', () => {
  const sh = builderProvisionShell('raw').replace(/^aura\(\) .*$/m, '');
  const d = appDir({ name: 'x', dependencies: { left: '1' } });
  const bin = mkdtempSync(join(tmpdir(), 'aura-prov-bin-'));
  writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, 'npm'), 0o755);
  assert.throws(() => execFileSync('bash', ['-c', sh], { cwd: d, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(d, '.h') }, encoding: 'utf-8', stdio: 'pipe' }),
    /provisioning did not install the dependencies/);
  const e = appDir({ name: 'y', dependencies: { astro: '^7' } });
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\nmkdir -p node_modules/.bin node_modules/x && : > node_modules/.bin/astro && chmod +x node_modules/.bin/astro && : > node_modules/x/tool && chmod 6755 node_modules/x/tool\n');
  execFileSync('bash', ['-c', builderProvisionShell('astro').replace(/^aura\(\) .*$/m, '')], { cwd: e, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: join(e, '.h') }, encoding: 'utf-8' });
  const mode = execFileSync('stat', ['-c', '%a', join(e, 'node_modules/x/tool')], { encoding: 'utf-8' }).trim();
  assert.equal(mode, '755', 'no setuid/setgid output');
});

test('the builder\'s env: the aura CLI from the read-only packages, caches outside every home, no token, no context', () => {
  const sh = builderProvisionShell('raw');
  assert.ok(sh.includes('aura() { node /workspace/packages/aura-cli/dist/aura.cjs'));
  const env = builderProvisionEnv('org.a.x').filter((x) => x !== '-e');
  assert.ok(env.includes(`HOME=${BUILDER_CACHE_PATH}/home`));
  assert.ok(env.every((x) => !/TOKEN|\/home\/aura|LAKNERIO|GEMINI|OS_API_BASE|AURA_INSTANCE/.test(x)), 'no token, no user home, no Context');
  assert.ok(env.every((x) => /^[A-Za-z_]+=/.test(x)), 'every value explicit: nothing inherited from the shell');
});
