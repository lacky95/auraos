// Phase 6 L: the Normal layout's scripts, against a fake data root and a fake docker CLI:
//   os/release-entry.sh  pointer → a complete release (current, else previous) → /workspace link → exec the shell
//   os/release-ctl.sh    host recovery: status, rollback, use <id>, env, up (lock, pointer, compose.env, restart)
// and the Dockerfile `release` target / docker-compose.release.yml contract.
// The scripts' absolute paths (/os/release, /releases, /workspace, the CLI shim targets) are rewritten
// into a temp dir; nothing outside it is touched.
//
//   node tools/run-tests.mjs --only=core
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const A = '0.1.0-aaaaaaaaaaaa-11111111';
const B = '0.2.0-bbbbbbbbbbbb-22222222';
// D121 O3: the installation's identity on the data volume (system.json) and its scope (OQ-3 test vector).
const SID = '11111111-2222-4333-8444-555555555555';
const SC = '6cd3d3e7';

function world({ securityUpdate = false, runningImage = 'aura-shell:fp-b', identity = true, fresh = false } = {}) {
  const t = mkdtempSync(join(tmpdir(), 'aura-relrt-'));
  const data = join(t, 'data');
  const rel = (id, extra = {}) => {
    const d = join(data, 'releases', id);
    mkdirSync(join(d, 'packages', 'shell'), { recursive: true });
    mkdirSync(join(d, 'os'), { recursive: true });
    writeFileSync(join(d, 'release.json'), JSON.stringify({ v: 1, id, version: id.split('-')[0], commit: id.split('-')[1], provenance: 'upstream-signed',
      images: { shell: `aura-shell:fp-${id[2] === '1' ? 'a' : 'b'}`, base: 'aura-base:fp', target: 'release' }, meta: { signed: true, securityUpdate }, ...extra }));
    writeFileSync(join(d, 'docker-compose.release.yml'), 'services: {}\n');
    writeFileSync(join(d, 'packages', 'shell', 'server.mjs'), `console.log('SERVED ${id} ' + process.cwd() + ' ' + process.env.NODE_ENV + ' infra=' + (process.env.E2E_INFRA_PROXY ?? '-'));\n`);
    // A stand-in for the release's own D94 renderer (os/infra/render.mjs apply): generated/current with env.sh + npmrc.
    mkdirSync(join(d, 'os', 'infra'), { recursive: true });
    writeFileSync(join(d, 'os', 'infra', 'render.mjs'), `import f from 'node:fs'; import p from 'node:path';
const data = process.argv[process.argv.indexOf('--data') + 1], g = p.join(data, 'aura', 'infra', 'generated');
f.mkdirSync(p.join(g, 'd1'), { recursive: true });
f.writeFileSync(p.join(g, 'd1', 'env.sh'), 'export E2E_INFRA_PROXY=http://proxy.corp.example:3128\\n');
f.writeFileSync(p.join(g, 'd1', 'npmrc'), 'registry=https://npm.corp.example/\\n');
f.rmSync(p.join(g, 'current'), { force: true }); f.symlinkSync('d1', p.join(g, 'current'));
`);
    for (const f of ['aura-cli-shim.sh', 'bashrc.aura.sh', 'toolchain-path.sh']) writeFileSync(join(d, 'os', f), '#\n');
    writeFileSync(join(d, '.complete'), '');
    return d;
  };
  rel(A); rel(B);
  mkdirSync(join(data, 'aura', 'release'), { recursive: true });
  writeFileSync(join(data, 'aura', 'release', 'pointer.json'), JSON.stringify({ v: 1, current: B, previous: A, switchedAt: 'x', jobId: 'y' }));
  if (identity) writeFileSync(join(data, 'aura', 'system.json'), JSON.stringify({ v: 1, systemId: SID, publicKey: 'x', createdAt: 1 }));
  // An installed system: its compose.env (from before D117.6 unless `fresh`: no binding or PRoot recorded yet).
  if (!fresh) writeFileSync(join(data, 'aura', 'release', 'compose.env'), `COMPOSE_PROJECT_NAME=p\nAURA_APP_DATA_VOLUME=p_aura-app-data\nAURA_RELEASE=${B}\n`);
  // fake docker: logs every call; answers the few questions release-ctl asks
  const bin = join(t, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
echo "$*" >> ${t}/docker.log
case "$*" in
  "inspect -f {{.Config.Image}} aura-shell") echo ${runningImage} ;;
  "inspect -f {{.Config.Image}} shellid${'0'.repeat(57)}") echo ${runningImage} ;;
  "ps -aq --no-trunc --filter label=aura.system-id=${SID} --filter label=aura.managed-by=auraos --filter label=aura.kind=shell") echo shellid${'0'.repeat(57)} ;;
  "network inspect"*) exit 1 ;;
  inspect*Destination*) echo p_aura-app-data ;;
esac
exit 0
`);
  chmodSync(join(bin, 'docker'), 0o755);
  // the scripts, with their absolute paths moved into the temp dir
  const sub = (text) => text
    .replaceAll("'/os/release/", `'${ROOT}/os/release/`)
    .replace('RELEASES=/releases', `RELEASES=${join(data, 'releases')}`)
    .replace('WORKSPACE=/workspace', `WORKSPACE=${join(t, 'workspace')}`)
    .replaceAll('/usr/local/bin/aura', join(t, 'usr-local-bin-aura'))
    .replaceAll('/os/toolchain/bin/aura', join(t, 'toolchain-aura'))
    .replaceAll('/os/base-rootfs/', `${t}/base-rootfs/`)
    .replaceAll('/etc/profile.d/aura-toolchain.sh', join(t, 'aura-toolchain.sh'))
    .replace('INFRA_LINK=/etc/aura/infra', `INFRA_LINK=${join(t, 'etc-aura-infra')}`)
    .replace('APT_DROPIN=/etc/apt/apt.conf.d/90aura-infra', `APT_DROPIN=${join(t, 'apt-90aura-infra')}`)
    .replace('GLOBAL_NPMRC=/usr/local/etc/npmrc', `GLOBAL_NPMRC=${join(t, 'global-npmrc')}`)
    .replace(/(?<=\s)\/home\/(master|aura)\b/g, (_m, who) => join(t, `home-${who}`));
  for (const s of ['release-entry.sh', 'release-ctl.sh']) writeFileSync(join(t, s), sub(readFileSync(join(ROOT, 'os', s), 'utf8')));
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, AURA_DATA_DIR: data, AURA_BOOT_FAIL_HOLD_S: '0', HOSTNAME: 'recovery' };
  const run = (script, args = [], extra = {}) => spawnSync('sh', [join(t, script), ...args], { encoding: 'utf8', env: { ...env, ...extra }, timeout: 30_000 });
  const pointer = () => JSON.parse(readFileSync(join(data, 'aura', 'release', 'pointer.json'), 'utf8'));
  const dockerLog = () => (existsSync(join(t, 'docker.log')) ? readFileSync(join(t, 'docker.log'), 'utf8') : '');
  return { t, data, run, pointer, dockerLog, rel };
}

test('release-entry: the current complete release is linked at /workspace and served in production', () => {
  const w = world();
  const r = w.run('release-entry.sh');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`SERVED ${B} .*releases/${B}/packages/shell production`), 'through the /workspace link');
  assert.equal(readlinkSync(join(w.t, 'workspace')), join(w.data, 'releases', B));
  assert.equal(readFileSync(join(w.data, 'aura', 'boot', 'phase'), 'utf8').trim(), 'starting');
  assert.ok(existsSync(join(w.t, 'usr-local-bin-aura')), 'the CLI shim from the release');
});

test('release-entry: an incomplete current release falls back to previous; the pointer is unchanged', () => {
  const w = world();
  spawnSync('rm', [join(w.data, 'releases', B, '.complete')]);
  const r = w.run('release-entry.sh');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`SERVED ${A} `));
  assert.match(r.stderr, /FALLBACK to the previous release/);
  assert.equal(w.pointer().current, B);
  assert.match(readFileSync(join(w.data, 'aura', 'boot', 'release-fallback'), 'utf8'), new RegExp(`fallback ${A}`));
});

test('release-entry: nothing complete, or no pointer: fails with the host recovery command (D2)', () => {
  const w = world();
  for (const id of [A, B]) spawnSync('rm', [join(w.data, 'releases', id, '.complete')]);
  const r = w.run('release-entry.sh');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /neither the current release .* nor the previous one .* is complete/);
  assert.match(r.stderr, /\/os\/release-ctl\.sh rollback/);
  const w2 = world();
  spawnSync('rm', [join(w2.data, 'aura', 'release', 'pointer.json')]);
  assert.match(w2.run('release-entry.sh').stderr, /no release pointer/);
});

test('release-entry: a non-empty /workspace (a checkout bind) is refused, never replaced', () => {
  const w = world();
  mkdirSync(join(w.t, 'workspace'));
  writeFileSync(join(w.t, 'workspace', 'file'), 'x');
  const r = w.run('release-entry.sh');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /is not empty/);
});

test('release-entry: a stored D94 config is rendered by the release and exported before the shell starts (IC-5 in the Normal layout)', () => {
  const w = world();
  let r = w.run('release-entry.sh');
  assert.match(r.stdout, /infra=-/, 'no config: nothing rendered or exported');
  assert.equal(existsSync(join(w.t, 'etc-aura-infra')), false);
  mkdirSync(join(w.data, 'aura', 'infra'), { recursive: true });
  writeFileSync(join(w.data, 'aura', 'infra', 'config.yaml'), 'version: 1\n');
  r = w.run('release-entry.sh');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /infra=http:\/\/proxy\.corp\.example:3128/, 'the shell inherits the rendered env');
  assert.equal(readlinkSync(join(w.t, 'etc-aura-infra')), join(w.data, 'aura', 'infra', 'generated', 'current'));
  assert.equal(readlinkSync(join(w.t, 'global-npmrc')), join(w.t, 'etc-aura-infra', 'npmrc'), 'the tools\' system files are linked');
  spawnSync('rm', [join(w.data, 'aura', 'infra', 'config.yaml')]);
  r = w.run('release-entry.sh');
  assert.match(r.stdout, /infra=-/);
  assert.equal(existsSync(join(w.t, 'etc-aura-infra')), false, 'a removed config unlinks it');
  assert.equal(existsSync(join(w.t, 'global-npmrc')), false);
});

test('release-ctl up: the install\'s runtime override on the data volume joins the release\'s compose file', () => {
  const w = world({ runningImage: 'aura-shell:fp-b' });
  let r = w.run('release-ctl.sh', ['up']);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(w.dockerLog(), /compose\.infra\.yml/, 'none written: the release file alone');
  writeFileSync(join(w.data, 'aura', 'release', 'compose.infra.yml'), 'services:\n  aura-os:\n    dns: [10.2.2.2]\n');
  r = w.run('release-ctl.sh', ['use', A]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(w.dockerLog(), new RegExp(`-f ${w.data}/releases/${A}/docker-compose.release.yml -f ${w.data}/aura/release/compose.infra.yml up -d --no-build --force-recreate aura-os`));
  // D121 O3: the installation network by its scoped name, created with its ownership labels.
  assert.match(w.dockerLog(), new RegExp(`^network create --driver bridge --label aura.system-id=${SID} --label aura.managed-by=auraos --label aura.kind=network --label aura.logical=net --label aura.contract=1 aura-${SC}-net$`, 'm'));
});

test('release-ctl (D121 O3): compose.env carries the identity; a declared id that differs fails closed; pre-D121 keeps its names', () => {
  const w = world({ runningImage: 'aura-shell:fp-b' });
  assert.equal(w.run('release-ctl.sh', ['env']).status, 0);
  const env = readFileSync(join(w.data, 'aura', 'release', 'compose.env'), 'utf8');
  assert.match(env, new RegExp(`^AURA_SYSTEM_ID=${SID}$`, 'm'));
  assert.match(env, new RegExp(`^AURA_SCOPE=${SC}$`, 'm'));
  assert.match(env, new RegExp(`^COMPOSE_PROJECT_NAME=aura-${SC}$`, 'm'));
  const bad = spawnSync('sh', [join(w.t, 'release-ctl.sh'), 'env'], { encoding: 'utf8', env: { ...process.env, PATH: `${w.t}/bin:${process.env.PATH}`, AURA_DATA_DIR: w.data, AURA_SYSTEM_ID: '99999999-8888-4777-8666-555555555555' } });
  assert.equal(bad.status, 3, bad.stderr);
  assert.match(bad.stderr, /D-9, fail closed/);
  // A pre-D121 installation (no system.json): legacy project and shell name until the D121 migration; no up.
  const legacy = world({ runningImage: 'aura-shell:fp-a', identity: false });
  assert.equal(legacy.run('release-ctl.sh', ['rollback']).status, 0);
  assert.match(legacy.dockerLog(), /^restart aura-shell$/m);
  assert.match(legacy.run('release-ctl.sh', ['up']).stderr, /starts only after the D121 migration/);
});

// @security-test proot-host
test('D117.6/D117.7: an install from before records exactly what it ran with (all interfaces, PRoot on)', () => {
  const w = world({ runningImage: 'aura-shell:fp-b' });
  const r = w.run('release-ctl.sh', ['up']);
  assert.equal(r.status, 0, r.stderr);
  const env = readFileSync(join(w.data, 'aura', 'release', 'compose.env'), 'utf8');
  assert.match(env, /^AURA_BIND=0\.0\.0\.0$/m);
  assert.match(env, /^AURA_PROOT_HOST=true$/m);
  assert.match(r.stdout, /recorded this install's port binding: all interfaces/);
  assert.doesNotMatch(w.dockerLog(), /no-proot/, 'PRoot stays on: the shell keeps ptrace');
  // Recorded once: an explicit later choice wins, the record is kept otherwise.
  const again = w.run('release-ctl.sh', ['env']);
  assert.doesNotMatch(again.stdout, /recorded this install/);
});

test('D117.6/D117.7: a fresh install names its binding (never a fallback to all interfaces); PRoot off drops ptrace', () => {
  const w = world({ fresh: true });
  writeFileSync(join(w.data, 'releases', B, 'docker-compose.no-proot.yml'), 'services: {}\n');
  let r = w.run('release-ctl.sh', ['up']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no port binding chosen/);
  for (const bad of ['0.0.0.0.0', '300.1.1.1', 'all', '::']) {
    r = w.run('release-ctl.sh', ['up'], { AURA_BIND: bad });
    assert.match(r.stderr, /refusing the port binding/, bad);
  }
  r = w.run('release-ctl.sh', ['up'], { AURA_BIND: '127.0.0.1', AURA_PROOT_HOST: 'maybe' });
  assert.match(r.stderr, /refusing AURA_PROOT_HOST/);
  assert.equal(existsSync(join(w.data, 'aura', 'release', 'compose.env')), false, 'nothing written on a refusal');
  r = w.run('release-ctl.sh', ['up'], { AURA_BIND: '127.0.0.1' });
  assert.equal(r.status, 0, r.stderr);
  const env = readFileSync(join(w.data, 'aura', 'release', 'compose.env'), 'utf8');
  assert.match(env, /^AURA_BIND=127\.0\.0\.1$/m);
  assert.match(env, /^AURA_PROOT_HOST=false$/m, 'a new install has no PRoot unless chosen');
  assert.match(w.dockerLog(), new RegExp(`-f ${w.data}/releases/${B}/docker-compose.release.yml -f ${w.data}/releases/${B}/docker-compose.no-proot.yml up -d`));
});

// B4 in the Normal layout: the IPv6 counterpart the Developer -> Normal switch hands over is recorded and published through
// the release's docker-compose.ipv6.yml; never a default, never wider than AURA_BIND, never dropped silently.
test('B4: AURA_BIND6 only as the counterpart of AURA_BIND; recorded, published through the release\'s IPv6 overlay', () => {
  const w = world({ fresh: true });
  const ov = join(w.data, 'releases', B, 'docker-compose.ipv6.yml');
  // Refused: not the counterpart (wider, or another family member), nothing written.
  for (const [bind, bind6] of [['127.0.0.1', '::'], ['10.0.0.5', '::'], ['0.0.0.0', '::1'], ['0.0.0.0', 'all']]) {
    const r = w.run('release-ctl.sh', ['up'], { AURA_BIND: bind, AURA_PROOT_HOST: 'true', AURA_BIND6: bind6 });
    assert.notEqual(r.status, 0, `${bind}/${bind6}`);
    assert.match(r.stderr, /refusing AURA_BIND6/, `${bind}/${bind6}`);
    assert.equal(existsSync(join(w.data, 'aura', 'release', 'compose.env')), false, 'nothing written on a refusal');
  }
  // A release without the overlay never drops IPv6 silently.
  let r = w.run('release-ctl.sh', ['up'], { AURA_BIND: '0.0.0.0', AURA_PROOT_HOST: 'true', AURA_BIND6: '::' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /has no docker-compose\.ipv6\.yml but this install publishes on IPv6 too/);
  writeFileSync(ov, 'services: {}\n');
  r = w.run('release-ctl.sh', ['up'], { AURA_BIND: '0.0.0.0', AURA_PROOT_HOST: 'true', AURA_BIND6: '::' });
  assert.equal(r.status, 0, r.stderr);
  const env = readFileSync(join(w.data, 'aura', 'release', 'compose.env'), 'utf8');
  assert.match(env, /^AURA_BIND6=::$/m);
  assert.match(w.dockerLog(), new RegExp(`-f ${w.data}/releases/${B}/docker-compose.release.yml -f ${ov} up -d`));
  // Recorded: a later up keeps it without being told again.
  r = w.run('release-ctl.sh', ['up']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(join(w.data, 'aura', 'release', 'compose.env'), 'utf8'), /^AURA_BIND6=::$/m);
  // A loopback install keeps loopback on IPv6 too; an install without AURA_BIND6 gets no overlay.
  const l = world({ fresh: true });
  writeFileSync(join(l.data, 'releases', B, 'docker-compose.ipv6.yml'), 'services: {}\n');
  assert.equal(l.run('release-ctl.sh', ['up'], { AURA_BIND: '127.0.0.1', AURA_PROOT_HOST: 'true' }).status, 0);
  assert.doesNotMatch(l.dockerLog(), /docker-compose\.ipv6\.yml/, 'IPv4 only unless AURA_BIND6 is given');
  assert.doesNotMatch(readFileSync(join(l.data, 'aura', 'release', 'compose.env'), 'utf8'), /AURA_BIND6/);
  const overlay = readFileSync(join(ROOT, 'docker-compose.ipv6.yml'), 'utf8');
  assert.match(overlay, /- "\[\$\{AURA_BIND6:\?[^}]+\}\]:\$\{AURA_PORT:-3000\}:3000"/, 'the overlay requires AURA_BIND6 and follows AURA_PORT');
});

test('D117.6/D117.7: the Normal compose files publish on the recorded address and drop ptrace without PRoot', () => {
  const c = readFileSync(join(ROOT, 'docker-compose.release.yml'), 'utf8');
  // 8.SR L-C: unset never means all interfaces or PRoot on: compose refuses (release-ctl.sh records both before every up).
  assert.match(c, /- "\$\{AURA_BIND:\?[^}]+\}:\$\{AURA_PORT:-3000\}:3000"/);
  assert.match(c, /AURA_USE_PROOT: "\$\{AURA_PROOT_HOST:\?[^}]+\}"/);
  assert.doesNotMatch(c, /AURA_BIND:-|AURA_PROOT_HOST:-/);
  const n = readFileSync(join(ROOT, 'docker-compose.no-proot.yml'), 'utf8');
  assert.match(n, /cap_add: !reset \[\]/);
  assert.match(n, /security_opt: !reset \[\]/);
});

test('release-ctl rollback: lock, pointer swap, compose.env, a plain restart when the image is unchanged', () => {
  const w = world({ runningImage: 'aura-shell:fp-a' });
  const r = w.run('release-ctl.sh', ['rollback']);
  assert.equal(r.status, 0, r.stderr);
  const p = w.pointer();
  assert.deepEqual([p.current, p.previous], [A, null], 'a rollback clears previous (activate.mjs revert: one rule)');
  assert.match(p.jobId, /^\d{4}-\d{2}-\d{2}T/);
  const env = readFileSync(join(w.data, 'aura', 'release', 'compose.env'), 'utf8');
  assert.match(env, new RegExp(`^COMPOSE_PROJECT_NAME=aura-${SC}$`, 'm'));
  assert.match(env, /^AURA_APP_DATA_VOLUME=p_aura-app-data$/m);
  assert.match(env, /^AURA_SHELL_IMAGE=aura-shell:fp-a$/m);
  assert.match(env, new RegExp(`^AURA_RELEASE=${A}$`, 'm'));
  assert.match(w.dockerLog(), /^restart shellid0+$/m, 'D121 O3: the shell by its ownership labels, never by a name');
  assert.doesNotMatch(w.dockerLog(), /compose/);
  assert.equal(existsSync(join(w.data, 'aura', 'release', 'lock')), false, 'the lock is released');
});

test('release-ctl use: another image → a recreate from the release\'s own compose file', () => {
  const w = world({ runningImage: 'aura-shell:fp-b' });
  const r = w.run('release-ctl.sh', ['use', A]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(w.dockerLog(), new RegExp(`compose -p aura-${SC} --env-file ${w.data}/aura/release/compose.env -f ${w.data}/releases/${A}/docker-compose.release.yml up -d --no-build --force-recreate aura-os`));
});

test('release-ctl refuses: a held lock, an incomplete or unknown release, a bad id, leaving a security update', () => {
  const w = world();
  writeFileSync(join(w.data, 'aura', 'release', 'lock'), JSON.stringify({ jobId: 'other', pid: 1, host: 'elsewhere', at: Date.now(), heartbeatAt: Date.now(), by: 'system.release.build' }));
  let r = w.run('release-ctl.sh', ['rollback']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /activation-busy/);
  assert.equal(w.pointer().current, B, 'nothing switched');
  spawnSync('rm', [join(w.data, 'aura', 'release', 'lock')]);
  spawnSync('rm', [join(w.data, 'releases', A, '.complete')]);
  assert.match(w.run('release-ctl.sh', ['rollback']).stderr, /is not complete/);
  assert.notEqual(w.run('release-ctl.sh', ['use', '../etc']).status, 0);
  const s = world({ securityUpdate: true });
  r = s.run('release-ctl.sh', ['rollback']);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /signed security update/);
  assert.equal(s.pointer().current, B);
  r = s.run('release-ctl.sh', ['rollback', '--force-insecure']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(s.pointer().current, A);
  assert.match(r.stderr, /--force-insecure: going back past a signed security update, bringing back security update 0\.2\.0/, 'the break-glass names what comes back (8.SR M-B)');
});

test('release-ctl status lists the pointer, the lock and the releases', () => {
  const w = world();
  const r = w.run('release-ctl.sh', ['status']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`current ${B}, previous ${A}`));
  assert.match(r.stdout, new RegExp(`^\\* ${B}  complete`, 'm'));
  assert.match(r.stdout, new RegExp(`^p ${A}  complete`, 'm'));
  assert.match(r.stdout, /lock: {5}free/);
});

test('the Dockerfile release target and the Normal compose file', () => {
  const df = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');
  assert.match(df, /^FROM development AS release$/m);
  assert.match(df, /^CMD \["\/os\/release-entry\.sh"\]$/m);
  assert.doesNotMatch(df, /AS runtime$/m, 'the unused runtime stage is gone (D36)');
  assert.match(df.slice(df.indexOf('FROM base AS development'), df.indexOf('FROM development AS release')), /^CMD \["sh", "\/workspace\/os\/boot\.sh"\]$/m, 'development keeps boot.sh');
  const c = readFileSync(join(ROOT, 'docker-compose.release.yml'), 'utf8');
  assert.doesNotMatch(c, /AURA_HOST_WORKSPACE:|\.:\/workspace|- \.\//, 'no checkout bind, no host workspace');
  assert.match(c, /target: \/releases\n\s+read_only: true\n\s+volume:\n\s+subpath: releases/);
  assert.match(c, /command: \["\/os\/release-entry\.sh"\]/);
});
