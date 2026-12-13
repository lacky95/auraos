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

test('B4 (owner option a): a legacy shell whose only 3000 binding had an empty HostIp keeps both families (AURA_BIND= + marker)', () => {
  const dir = tmp();
  // Without --legacy-families (the updater, any other caller): unchanged, IPv4 all interfaces.
  const d0 = tmp();
  assert.equal(run(['record', '--dir', d0], { bin: fakeDocker({ bindings: ['3000/tcp||3000'] }) }).status, 0);
  assert.deepEqual(values(d0), { AURA_BIND: '0.0.0.0', AURA_PROOT_HOST: 'true' });
  const r = run(['record', '--dir', dir, '--legacy-families'], { bin: fakeDocker({ bindings: ['3000/tcp||3000'] }) });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(values(dir), { AURA_BIND: '', AURA_BIND_LEGACY: 'all-families', AURA_PROOT_HOST: 'true' });
  assert.match(r.out, /all interfaces, IPv4 and IPv6 \(empty legacy HostIp, kept as before\)/);
  assert.equal(run(['check', '--dir', dir]).status, 0);
  // Idempotent, and never re-read or widened by a second record; write cannot replace it silently.
  const before = envOf(dir);
  assert.equal(run(['record', '--dir', dir, '--legacy-families'], { bin: fakeDocker({ bindings: ['3000/tcp|127.0.0.1|3000'] }) }).status, 0);
  assert.equal(envOf(dir), before);
  assert.equal(run(['write', '--dir', dir, '--bind', '0.0.0.0', '--proot', 'true']).status, 1);
  assert.equal(envOf(dir), before);
});

test('B4: an explicit legacy bind stays exactly that IPv4 (never wider); an empty HostIp next to another binding is not the legacy case', () => {
  for (const [bindings, want] of [[['3000/tcp|127.0.0.1|3000'], '127.0.0.1'], [['3000/tcp|0.0.0.0|3000'], '0.0.0.0'], [['3000/tcp|10.0.0.5|3000', '3000/tcp|::1|3000'], '10.0.0.5'], [['3000/tcp||3000', '3000/tcp|::|3000'], '0.0.0.0']]) {
    const dir = tmp();
    const r = run(['record', '--dir', dir, '--legacy-families'], { bin: fakeDocker({ bindings }) });
    assert.equal(r.status, 0, r.out);
    assert.equal(values(dir).AURA_BIND, want, bindings.join(' '));
    assert.equal(values(dir).AURA_BIND_LEGACY, undefined, 'no marker outside the empty-HostIp case');
  }
  for (const bindings of [['3000/tcp||3000', '3000/tcp|127.0.0.1|3000'], ['3000/tcp||8080'], ['3000/tcp|::|3000']]) {
    const dir = tmp();
    assert.equal(run(['record', '--dir', dir, '--legacy-families'], { bin: fakeDocker({ bindings }) }).status, 1, bindings.join(' '));
    assert.equal(existsSync(join(dir, '.env')), false);
  }
});

test('B4: an empty AURA_BIND is refused unless recorded from the legacy empty HostIp (fail closed, never a wider default)', () => {
  for (const env of ['AURA_BIND=\nAURA_PROOT_HOST=true\n', 'AURA_BIND=\nAURA_BIND_LEGACY=yes\nAURA_PROOT_HOST=true\n', 'AURA_BIND=127.0.0.1\nAURA_BIND_LEGACY=all-families\nAURA_PROOT_HOST=true\n', 'AURA_BIND_LEGACY=all-families\nAURA_PROOT_HOST=true\n']) {
    const dir = tmp();
    writeFileSync(join(dir, '.env'), env);
    assert.equal(run(['check', '--dir', dir]).status, 1, env);
    // record never fills it in from the container (an explicit operator edit is needed).
    assert.equal(run(['record', '--dir', dir, '--legacy-families'], { bin: fakeDocker({ bindings: ['3000/tcp||3000'] }) }).status, 1, env);
    assert.equal(envOf(dir), env, 'unchanged');
  }
  // A fresh install cannot choose it.
  const d = tmp();
  assert.equal(run(['write', '--dir', d, '--bind', '', '--proot', 'false']).status !== 0, true);
  assert.equal(run(['write', '--dir', d, '--bind', '-', '--proot', 'false']).status, 1);
  assert.equal(existsSync(join(d, '.env')), false);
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

test('SELinux: only the checkout bind is relabelled (:z, shared, never :Z); no data, home or socket bind carries a label option', () => {
  const compose = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /^\s+- \.:\/workspace:z$/m);
  const relabelled = compose.split('\n').filter((l) => /^\s+- [^#]*:[zZ](,|$)/.test(l) || /:Z\b/.test(l.replace(/#.*/, '')));
  assert.deepEqual(relabelled.map((l) => l.trim()), ['- .:/workspace:z']);
  for (const f of ['docker-compose.release.yml', 'docker-compose.no-proot.yml']) assert.doesNotMatch(readFileSync(join(ROOT, f), 'utf8').replace(/#.*/g, ''), /:[zZ]\b/, f);
});

test('SELinux: a checkout that is the root, a system directory or a whole home is refused (its bind is relabelled, :z)', () => {
  for (const dir of ['/', '/home', '/etc', '/usr', '/var', '/tmp']) {
    const r = run(['check', '--dir', dir]);
    assert.equal(r.status, 1, `${dir}: ${r.out}`);
    assert.match(r.out, /is a system or home directory: its bind is relabelled on SELinux hosts/, dir);
  }
  const home = tmp();
  const own = spawnSync('sh', [SCRIPT, 'write', '--dir', home, '--bind', '127.0.0.1', '--proot', 'false'], { encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.equal(own.status, 1, own.stdout + own.stderr);
  assert.match(own.stderr, /is your home directory/);
  assert.ok(!existsSync(join(home, '.env')), 'nothing written');
  // A checkout below a home or anywhere else is fine.
  const ok = tmp();
  assert.equal(run(['write', '--dir', ok, '--bind', '127.0.0.1', '--proot', 'false']).status, 0);
  const src = readFileSync(SCRIPT, 'utf8');
  assert.match(src, /\/home\/\*\/\*\|\/var\/home\/\*\/\*\) home_like= ;;\n\s+\/home\/\*\|\/var\/home\/\*\) home_like=1 ;;/, '/home/<user> itself is refused, below it is not');
});

test('SELinux: the shell (the Docker socket holder) runs unlabelled in every layout and with PRoot off; nothing else does', () => {
  const body = (f) => readFileSync(join(ROOT, f), 'utf8').replace(/#.*/g, '');
  for (const f of ['docker-compose.yml', 'docker-compose.release.yml']) {
    const c = body(f);
    assert.match(c, /security_opt:\n\s+- seccomp:unconfined\n\s+- label=disable\n/, f);
    assert.equal(c.match(/label=/g).length, 1, `${f}: only the shell's label=disable`);
    assert.match(c, /\/var\/run\/docker\.sock:\/var\/run\/docker\.sock/, `${f}: it is the socket holder`);
  }
  assert.match(body('docker-compose.no-proot.yml'), /security_opt: !override\n\s+- label=disable\n/, 'PRoot off drops seccomp unconfined, keeps the label exception');
});

test('docker-compose.yml requires both values (a missing one refuses the start) and .env stays out of git', () => {
  const compose = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8');
  // B4: AURA_BIND must be set (unset refuses); empty is the legacy all-families bind, which developer-env.sh check guards.
  assert.match(compose, /- "\$\{AURA_BIND\?[^}]+\}:3000:3000"/);
  assert.match(compose, /AURA_USE_PROOT: "\$\{AURA_PROOT_HOST:\?[^}]+\}"/);
  assert.doesNotMatch(compose, /AURA_USE_PROOT: "true"|"3000:3000"|AURA_BIND:-|AURA_PROOT_HOST:-/, 'no default');
  assert.match(readFileSync(join(ROOT, 'docker-compose.no-proot.yml'), 'utf8'), /cap_add: !reset \[\]\n(\s+#.*\n)*\s+security_opt: !override\n\s+- label=disable\n/);
  assert.match(readFileSync(join(ROOT, '.gitignore'), 'utf8'), /^\.env$/m);
});
