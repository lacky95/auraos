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
function fakeDocker({ bindings = ['3000/tcp||3000', '3000/tcp|::|3000'], env = ['PATH=/usr/bin', 'SECRET_TOKEN=do-not-print', 'AURA_USE_PROOT=true'], exists = true } = {}) {
  const bin = tmp();
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
[ ${exists ? 1 : 0} = 1 ] || exit 1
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
const values = (dir) => Object.fromEntries(envOf(dir).split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)));

test('record: an install from before keeps exactly what its running shell has (all interfaces, PRoot on), logged', () => {
  const dir = tmp();
  const r = run(['record', '--dir', dir]);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(values(dir), { AURA_BIND: '0.0.0.0', AURA_PROOT_HOST: 'true' });
  assert.match(envOf(dir), /^# \d{4}-\d\d-\d\dT[\d:]+Z recorded from the running container aura-shell: port all interfaces \(0\.0\.0\.0\), PRoot on/m);
  assert.match(r.out, /recorded port all interfaces \(0\.0\.0\.0\), PRoot on \(weakened/);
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
