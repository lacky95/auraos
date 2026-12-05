// D117.6 (RQ4) / D117.7 (RQ3), owner option 1: the Developer layout's port binding and PRoot setting in the
// checkout's gitignored .env (os/developer-env.sh), required by docker-compose.yml. Driven with a fake `docker`
// that answers the two inspects the probe makes (an install from before: live runs 0.0.0.0 + PRoot on).
// @security-test proot-host
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('../../../', import.meta.url).pathname;
const SCRIPT = join(ROOT, 'os/developer-env.sh');
const tmp = () => mkdtempSync(join(tmpdir(), 'aura-devenv-'));

/** A fake docker: `bindings` lines (`3000/tcp|<HostIp>|<HostPort>`) and the container env; none = no container. */
/** `labelled`: { systemId: [names] } = containers labelled as that installation's shell (D121); `inspected`
 *  records which container each inspect asked for. */
function fakeDocker({ bindings = ['3000/tcp||3000', '3000/tcp|::|3000'], env = ['PATH=/usr/bin', 'SECRET_TOKEN=do-not-print', 'AURA_USE_PROOT=true'], exists = true, labelled = {} } = {}) {
  const bin = tmp();
  const ls = Object.entries(labelled).map(([sid, names]) =>
    `  *label=aura.managed-by=auraos*label=aura.kind=shell*label=aura.system-id=${sid}*) printf '%s\\n' ${names.map((n) => `'${n}'`).join(' ')} ;;`).join('\n');
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
case "$*" in
  'container ls '*)
    case "$*" in
${ls}
    esac
    exit 0 ;;
esac
[ ${exists ? 1 : 0} = 1 ] || exit 1
for a; do last=$a; done
echo "$last" >> ${JSON.stringify(join(bin, 'inspected'))}
case "$*" in
  *PortBindings*) printf '%s\\n' ${bindings.map((b) => `'${b}'`).join(' ')} ;;
  *Config.Env*) printf '%s\\n' ${env.map((e) => `'${e}'`).join(' ')} ;;
esac
`);
  chmodSync(join(bin, 'docker'), 0o755);
  return bin;
}

function run(args, { bin = fakeDocker() } = {}) {
  const r = spawnSync('sh', [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } });
  return { ...r, out: r.stdout + r.stderr };
}
const envOf = (dir) => readFileSync(join(dir, '.env'), 'utf8');
const values = (dir) => Object.fromEntries(envOf(dir).split('\n').filter((l) => /^[A-Z][A-Z0-9_]*=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)));

test('record: an install from before keeps exactly what its running shell has (all interfaces on IPv4 and IPv6, PRoot on), logged', () => {
  const dir = tmp();
  const r = run(['record', '--dir', dir]);
  assert.equal(r.status, 0, r.out);
  // "3000:3000" (HostIp empty) = IPv4 0.0.0.0 AND IPv6 :: (R4 deploy package B4): both families are kept.
  assert.deepEqual(values(dir), { AURA_BIND: '0.0.0.0', AURA_PROOT_HOST: 'true', AURA_BIND6: '::', COMPOSE_FILE: 'docker-compose.yml:docker-compose.ipv6.yml' });
  assert.match(envOf(dir), /^# \d{4}-\d\d-\d\dT[\d:]+Z recorded from the running container aura-shell: port all interfaces \(0\.0\.0\.0\), PRoot on .*, IPv6 :: as well/m);
  assert.match(r.out, /recorded port all interfaces \(0\.0\.0\.0\), PRoot on \(weakened.*IPv6 :: as well/);
  assert.equal(run(['check', '--dir', dir]).status, 0);
  assert.doesNotMatch(envOf(dir) + r.out, /do-not-print|SECRET_TOKEN/, 'no other env value is read into the file or the log');
  assert.equal(statSync(join(dir, '.env')).mode & 0o777, 0o644);
  // Idempotent: a second run changes nothing.
  const before = envOf(dir);
  assert.equal(run(['record', '--dir', dir]).status, 0);
  assert.equal(envOf(dir), before);
});

test('record: a loopback install and an install without PRoot are recorded as such (PRoot off drops its privileges)', () => {
  const dir = tmp();
  const r = run(['record', '--dir', dir], { bin: fakeDocker({ bindings: ['3000/tcp|127.0.0.1|3000'], env: ['AURA_USE_PROOT=false'] }) });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(values(dir), { AURA_BIND: '127.0.0.1', AURA_PROOT_HOST: 'false', COMPOSE_FILE: 'docker-compose.yml:docker-compose.no-proot.yml' });
  // A missing AURA_USE_PROOT is never read as on.
  const d2 = tmp();
  assert.equal(run(['record', '--dir', d2], { bin: fakeDocker({ env: ['PATH=/usr/bin'] }) }).status, 0);
  assert.equal(values(d2).AURA_PROOT_HOST, 'false');
});

test('record refuses when it cannot tell: no container, an ambiguous or IPv6-only or other-port binding (never a default)', () => {
  for (const [opts, re] of [
    [{ exists: false }, /no container aura-shell to read the current settings from/],
    [{ bindings: ['3000/tcp|127.0.0.1|3000', '3000/tcp|10.0.0.5|3000'] }, /cannot tell the port binding/],
    [{ bindings: ['3000/tcp|::|3000'] }, /cannot tell the port binding/],
    // An IPv6 binding wider than the IPv4 one (or another address): never recorded (no widening).
    [{ bindings: ['3000/tcp|127.0.0.1|3000', '3000/tcp|::|3000'] }, /cannot tell the IPv6 port binding .*not the counterpart of 127\.0\.0\.1/],
    [{ bindings: ['3000/tcp|10.0.0.5|3000', '3000/tcp|::|3000'] }, /cannot tell the IPv6 port binding/],
    [{ bindings: ['3000/tcp||3000', '3000/tcp|::1|3000'] }, /cannot tell the IPv6 port binding/],
    [{ bindings: ['3000/tcp|0.0.0.0|3000', '3000/tcp|::|8080'] }, /cannot tell the IPv6 port binding/],
    [{ bindings: ['3000/tcp||8080'] }, /cannot tell the port binding/],
    [{ bindings: [] }, /cannot tell the port binding/],
  ]) {
    const dir = tmp();
    const r = run(['record', '--dir', dir], { bin: fakeDocker(opts) });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, re);
    assert.equal(existsSync(join(dir, '.env')), false, 'nothing written');
  }
});

test('record on a D121 scoped install reads the shell labelled for this system id (aura-shell is only its DNS alias)', () => {
  const dir = tmp();
  writeFileSync(join(dir, '.env'), 'AURA_SCOPE=1a2b3c4d\nAURA_SYSTEM_ID=sys-a\n');
  const bin = fakeDocker({ labelled: { 'sys-a': ['aura-1a2b3c4d-shell'], 'sys-b': ['aura-99999999-shell'] } });
  const r = run(['record', '--dir', dir], { bin });
  assert.equal(r.status, 0, r.out);
  assert.match(envOf(dir), /recorded from the running container aura-1a2b3c4d-shell:/);
  assert.deepEqual([...new Set(readFileSync(join(bin, 'inspected'), 'utf8').trim().split('\n'))], ['aura-1a2b3c4d-shell'], 'never another installation\'s shell');
  // An install from before D121: its identity was just written, the running shell is not labelled yet.
  const d2 = tmp();
  writeFileSync(join(d2, '.env'), 'AURA_SYSTEM_ID=sys-new\n');
  const b2 = fakeDocker({ labelled: { 'sys-a': ['aura-1a2b3c4d-shell'] } });
  assert.equal(run(['record', '--dir', d2], { bin: b2 }).status, 0);
  assert.match(envOf(d2), /recorded from the running container aura-shell:/);
  // --container still wins.
  const d3 = tmp();
  writeFileSync(join(d3, '.env'), 'AURA_SYSTEM_ID=sys-a\n');
  assert.equal(run(['record', '--dir', d3, '--container', 'my-shell'], { bin }).status, 0);
  assert.match(envOf(d3), /recorded from the running container my-shell:/);
});

test('record refuses when two containers are labelled as the shell of the same system (never guesses)', () => {
  const dir = tmp();
  writeFileSync(join(dir, '.env'), 'AURA_SYSTEM_ID=sys-a\n');
  const r = run(['record', '--dir', dir], { bin: fakeDocker({ labelled: { 'sys-a': ['aura-1a2b3c4d-shell', 'aura-5e6f7a8b-shell'] } }) });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /more than one container is labelled as the shell of system sys-a .*name it with --container/);
  assert.doesNotMatch(envOf(dir), /AURA_BIND|AURA_PROOT_HOST/, 'nothing recorded');
});

test('write: a fresh install records its choice; a recorded value is never changed silently; invalid values refused', () => {
  const dir = tmp();
  writeFileSync(join(dir, '.env'), 'OTHER=kept\n');
  const r = run(['write', '--dir', dir, '--bind', '127.0.0.1', '--proot', 'false']);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(values(dir), { OTHER: 'kept', AURA_BIND: '127.0.0.1', AURA_PROOT_HOST: 'false', COMPOSE_FILE: 'docker-compose.yml:docker-compose.no-proot.yml' });
  const again = run(['write', '--dir', dir, '--bind', '0.0.0.0', '--proot', 'false']);
  assert.equal(again.status, 1);
  assert.match(again.out, /already records AURA_BIND=127\.0\.0\.1 \(not 0\.0\.0\.0\): change it explicitly/);
  for (const args of [['--bind', '1.2.3', '--proot', 'false'], ['--bind', '256.0.0.1', '--proot', 'false'], ['--bind', '127.0.0.1', '--proot', 'yes']]) {
    const d = tmp();
    assert.equal(run(['write', '--dir', d, ...args]).status, 1);
    assert.equal(existsSync(join(d, '.env')), false);
  }
});

test('PRoot off with a docker-compose.override.yml in use: COMPOSE_FILE keeps it (compose would drop it otherwise)', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'docker-compose.override.yml'), 'services: {}\n');
  assert.equal(run(['write', '--dir', dir, '--bind', '127.0.0.1', '--proot', 'false']).status, 0);
  assert.equal(values(dir).COMPOSE_FILE, 'docker-compose.yml:docker-compose.no-proot.yml:docker-compose.override.yml');
});

test('B4 IPv6: an explicit 0.0.0.0 publish stays IPv4 only; a loopback shell on ::1 too keeps ::1; an override stays last', () => {
  const d1 = tmp();
  assert.equal(run(['record', '--dir', d1], { bin: fakeDocker({ bindings: ['3000/tcp|0.0.0.0|3000'] }) }).status, 0);
  assert.deepEqual(values(d1), { AURA_BIND: '0.0.0.0', AURA_PROOT_HOST: 'true' }, 'no IPv6 evidence: none recorded (never a default)');
  const d2 = tmp();
  writeFileSync(join(d2, 'docker-compose.override.yml'), 'services: {}\n');
  const r2 = run(['record', '--dir', d2], { bin: fakeDocker({ bindings: ['3000/tcp|127.0.0.1|3000', '3000/tcp|::1|3000'], env: ['AURA_USE_PROOT=false'] }) });
  assert.equal(r2.status, 0, r2.out);
  assert.deepEqual(values(d2), { AURA_BIND: '127.0.0.1', AURA_PROOT_HOST: 'false', AURA_BIND6: '::1',
    COMPOSE_FILE: 'docker-compose.yml:docker-compose.no-proot.yml:docker-compose.ipv6.yml:docker-compose.override.yml' });
  // write (a fresh install) never adds IPv6.
  const d3 = tmp();
  assert.equal(run(['write', '--dir', d3, '--bind', '0.0.0.0', '--proot', 'true']).status, 0);
  assert.doesNotMatch(envOf(d3), /AURA_BIND6|COMPOSE_FILE/);
});

test('B4 IPv6: AURA_BIND/AURA_PROOT_HOST recorded before (an earlier deploy): record adds the IPv6 counterpart from the shell, once', () => {
  const dir = tmp();
  writeFileSync(join(dir, '.env'), 'AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=true\n');
  const r = run(['record', '--dir', dir]);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(values(dir), { AURA_BIND: '0.0.0.0', AURA_PROOT_HOST: 'true', AURA_BIND6: '::', COMPOSE_FILE: 'docker-compose.yml:docker-compose.ipv6.yml' });
  const before = envOf(dir);
  assert.equal(run(['record', '--dir', dir]).status, 0);
  assert.equal(envOf(dir), before, 'idempotent');
  // No shell to read: as recorded (IPv4 only), not an error.
  const d2 = tmp();
  writeFileSync(join(d2, '.env'), 'AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=true\n');
  assert.equal(run(['record', '--dir', d2], { bin: fakeDocker({ exists: false }) }).status, 0);
  assert.equal(envOf(d2), 'AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=true\n');
  // The shell binds another IPv4 address than recorded: nothing added (the recorded decision stands).
  const d3 = tmp();
  writeFileSync(join(d3, '.env'), 'AURA_BIND=127.0.0.1\nAURA_PROOT_HOST=true\n');
  assert.equal(run(['record', '--dir', d3]).status, 0);
  assert.equal(envOf(d3), 'AURA_BIND=127.0.0.1\nAURA_PROOT_HOST=true\n');
  // A recorded COMPOSE_FILE without the overlay is never rewritten: refused, nothing changed.
  const d4 = tmp();
  writeFileSync(join(d4, '.env'), 'AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=false\nCOMPOSE_FILE=docker-compose.yml:docker-compose.no-proot.yml\n');
  const r4 = run(['record', '--dir', d4]);
  assert.equal(r4.status, 1, r4.out);
  assert.match(r4.out, /records COMPOSE_FILE=.*add docker-compose\.ipv6\.yml to it/);
  assert.equal(envOf(d4), 'AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=false\nCOMPOSE_FILE=docker-compose.yml:docker-compose.no-proot.yml\n');
});

test('B4 IPv6 check: AURA_BIND6 only as the counterpart of AURA_BIND and only with its overlay (never more exposure)', () => {
  const dir = tmp();
  const ck = (text) => { writeFileSync(join(dir, '.env'), text); return run(['check', '--dir', dir]); };
  const cf = 'COMPOSE_FILE=docker-compose.yml:docker-compose.ipv6.yml\n';
  assert.equal(ck(`AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=true\nAURA_BIND6=::\n${cf}`).status, 0);
  assert.equal(ck(`AURA_BIND=127.0.0.1\nAURA_PROOT_HOST=true\nAURA_BIND6=::1\n${cf}`).status, 0);
  assert.match(ck(`AURA_BIND=127.0.0.1\nAURA_PROOT_HOST=true\nAURA_BIND6=::\n${cf}`).out, /not the IPv6 counterpart of AURA_BIND=127\.0\.0\.1/);
  assert.match(ck(`AURA_BIND=10.0.0.5\nAURA_PROOT_HOST=true\nAURA_BIND6=::\n${cf}`).out, /not the IPv6 counterpart/);
  assert.match(ck('AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=true\nAURA_BIND6=::\n').out, /does not add docker-compose\.ipv6\.yml/);
  assert.match(ck(`AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=true\n${cf}`).out, /adds docker-compose\.ipv6\.yml but AURA_BIND6 is not recorded/);
  const ov = readFileSync(join(ROOT, 'docker-compose.ipv6.yml'), 'utf8');
  assert.match(ov, /- "\[\$\{AURA_BIND6:\?[^}]+\}\]:\$\{AURA_PORT:-3000\}:3000"/, 'the overlay requires AURA_BIND6 (no default); port 3000 unless AURA_PORT (Normal layout)');
});

test('check: missing, invalid or inconsistent settings fail (PRoot off without the overlay keeps SYS_PTRACE)', () => {
  const dir = tmp();
  assert.equal(run(['check', '--dir', dir]).status, 1, 'no .env');
  writeFileSync(join(dir, '.env'), 'AURA_BIND=0.0.0.0\n');
  assert.equal(run(['check', '--dir', dir]).status, 1, 'AURA_PROOT_HOST missing');
  writeFileSync(join(dir, '.env'), 'AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=false\n');
  assert.match(run(['check', '--dir', dir]).out, /does not add docker-compose\.no-proot\.yml/);
  writeFileSync(join(dir, '.env'), 'AURA_BIND=all\nAURA_PROOT_HOST=true\n');
  assert.equal(run(['check', '--dir', dir]).status, 1, 'not an address');
  writeFileSync(join(dir, '.env'), 'AURA_BIND=0.0.0.0\nAURA_PROOT_HOST=true\n');
  assert.equal(run(['check', '--dir', dir]).status, 0);
});

test('docker-compose.yml requires both values (a missing one refuses the start) and .env stays out of git', () => {
  const compose = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /- "\$\{AURA_BIND:\?[^}]+\}:3000:3000"/);
  assert.match(compose, /AURA_USE_PROOT: "\$\{AURA_PROOT_HOST:\?[^}]+\}"/);
  assert.doesNotMatch(compose, /AURA_USE_PROOT: "true"|"3000:3000"|AURA_BIND:-|AURA_PROOT_HOST:-/, 'no default');
  assert.match(readFileSync(join(ROOT, 'docker-compose.no-proot.yml'), 'utf8'), /cap_add: !reset \[\]\n\s+security_opt: !reset \[\]/);
  assert.match(readFileSync(join(ROOT, '.gitignore'), 'utf8'), /^\.env$/m);
});
