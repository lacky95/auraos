// R-4 B (C18 P3): the explicit, typed redeclare of a COPY's deployment after `aura system reidentify` (which stays
// data-only), in both layouts, run against a fake data root and a fake docker CLI:
//   os/release-ctl.sh env --redeclare --confirm redeclare     (Normal: compose.env, its one writer)
//   os/install/identity-env.sh --redeclare-from --volume <v>  (Developer: the copy's own checkout .env)
// Each refuses (exit 3, nothing written) wherever the original may still exist: any resource labelled with the
// previously declared systemId (containers of any state, volumes, networks; `--orphan-runtime` with the previous id
// typed again overrides), a container of another installation using the data volume, a data volume labelled for
// another systemId, an invalid system.json. Plus release-ctl writeEnv's declared-volume check, and one scope vector
// table across the derivations.
//
//   nice -n 19 node --test packages/core/test/redeclare.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
// OQ-3 test vectors (the same as runtime-ownership.test.mjs deriveScope): systemId -> scope.
const VECTORS = [
  ['11111111-2222-4333-8444-555555555555', '6cd3d3e7'],
  ['99999999-8888-4777-8666-555555555555', '06cc0b3e'],
  ['00000000-0000-4000-8000-000000000000', '1ed9012b'],
];
const [[OLD, OLD_SC], [NEW, NEW_SC]] = VECTORS;
const REL = '0.2.0-bbbbbbbbbbbb-22222222';
const VOL = 'e2e-copy-1';

/**
 * A fake docker driven by the environment: FAKE_OWN_VOL (this container's /data volume), FAKE_VOL_LABEL (the data
 * volume's aura.system-id), FAKE_NO_VOL (no such volume), FAKE_PS_VOL (containers using the volume: "id name state
 * label"), FAKE_PS_PREV / FAKE_VOLS_PREV / FAKE_NETS_PREV (resources labelled with the previous id), FAKE_SYSTEM_JSON
 * (the file the helper container cats), FAKE_FAIL_LS (every list fails), FAKE_DOWN (the daemon is unreachable).
 */
function fakeDocker(dir) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
echo "$*" >> ${JSON.stringify(join(dir, 'docker.log'))}
[ -z "\${FAKE_DOWN:-}" ] || { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
case "$*" in
  inspect*Destination*) [ -z "\${FAKE_OWN_VOL:-}" ] || echo "$FAKE_OWN_VOL" ;;
  "volume inspect -f"*) [ -z "\${FAKE_NO_VOL:-}" ] || exit 1; echo "\${FAKE_VOL_LABEL:-<no value>}" ;;
  "volume inspect "*) [ -z "\${FAKE_NO_VOL:-}" ] || exit 1; echo '[]' ;;
  "ps -a --filter volume=${VOL} "*|"ps -a --filter volume=aura-${OLD_SC}-app-data "*) [ -z "\${FAKE_FAIL_LS:-}" ] || exit 1; printf '%b' "\${FAKE_PS_VOL:-}" ;;
  "ps -a --filter label=aura.system-id=${OLD} "*) [ -z "\${FAKE_FAIL_LS:-}" ] || exit 1; printf '%b' "\${FAKE_PS_PREV:-}" ;;
  "volume ls --filter label=aura.system-id=${OLD} "*) [ -z "\${FAKE_FAIL_LS:-}" ] || exit 1; printf '%b' "\${FAKE_VOLS_PREV:-}" ;;
  "network ls --filter label=aura.system-id=${OLD} "*) [ -z "\${FAKE_FAIL_LS:-}" ] || exit 1; printf '%b' "\${FAKE_NETS_PREV:-}" ;;
  "run "*) cat "$FAKE_SYSTEM_JSON" 2>/dev/null || exit 1 ;;
esac
exit 0
`);
  chmodSync(join(bin, 'docker'), 0o755);
  return bin;
}

const sysJson = (id) => JSON.stringify({ v: 1, systemId: id, publicKey: 'x', createdAt: 1 }, null, 2);

/** A Normal-layout data root: system.json of the reidentified copy (NEW), compose.env still declaring the source. */
function normal({ systemJson = sysJson(NEW), declared = OLD, release = true } = {}) {
  const t = mkdtempSync(join(tmpdir(), 'aura-redeclare-'));
  const data = join(t, 'data');
  mkdirSync(join(data, 'aura', 'release'), { recursive: true });
  if (systemJson !== null) writeFileSync(join(data, 'aura', 'system.json'), systemJson);
  const dsc = declared ? VECTORS.find(([id]) => id === declared)?.[1] ?? 'deadbeef' : null;
  const envText = `${declared ? `AURA_SYSTEM_ID=${declared}\nAURA_SCOPE=${dsc}\n` : ''}COMPOSE_PROJECT_NAME=aura-${dsc ?? 'p'}\nAURA_APP_DATA_VOLUME=aura-${dsc ?? 'p'}-app-data\nAURA_SHELL_IMAGE=aura-shell:fp-b\nAURA_BASE_IMAGE=aura-base:fp\n${release ? `AURA_RELEASE=${REL}\n` : ''}AURA_BIND=127.0.0.1\nAURA_PROOT_HOST=false\n`;
  writeFileSync(join(data, 'aura', 'release', 'compose.env'), envText);
  const d = join(data, 'releases', REL);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'release.json'), JSON.stringify({ v: 1, id: REL, images: { shell: 'aura-shell:fp-b', base: 'aura-base:fp', target: 'release' } }));
  writeFileSync(join(d, '.complete'), '');
  writeFileSync(join(data, 'aura', 'release', 'pointer.json'), JSON.stringify({ v: 1, current: REL, previous: null, switchedAt: 'x', jobId: 'y' }));
  writeFileSync(join(t, 'release-ctl.sh'), readFileSync(join(ROOT, 'os', 'release-ctl.sh'), 'utf8').replaceAll("'/os/release/", `'${ROOT}/os/release/`));
  const bin = fakeDocker(t);
  const envFile = join(data, 'aura', 'release', 'compose.env');
  const run = (args, extra = {}) => spawnSync('sh', [join(t, 'release-ctl.sh'), ...args], {
    encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, AURA_DATA_DIR: data, AURA_SYSTEM_ID: '', AURA_APP_DATA_VOLUME: VOL, FAKE_OWN_VOL: VOL, ...extra },
  });
  return { t, data, envFile, run, envText, read: () => readFileSync(envFile, 'utf8'), log: () => (existsSync(join(t, 'docker.log')) ? readFileSync(join(t, 'docker.log'), 'utf8') : '') };
}
const REDECLARE = ['env', '--redeclare', '--confirm', 'redeclare'];

/** A Developer checkout of the copy: its .env (from V's checkout, still declaring OLD) and the copy's volume. */
function developer({ systemJson = sysJson(NEW), declared = OLD, extraEnv = 'AURA_BIND=127.0.0.1\nAURA_PROOT_HOST=false\n' } = {}) {
  const t = mkdtempSync(join(tmpdir(), 'aura-redeclare-dev-'));
  const envFile = join(t, '.env');
  const dsc = declared ? VECTORS.find(([id]) => id === declared)?.[1] ?? 'deadbeef' : null;
  const envText = `${extraEnv}${declared ? `AURA_SYSTEM_ID=${declared}\nAURA_SCOPE=${dsc}\nCOMPOSE_PROJECT_NAME=aura-${dsc}\n` : ''}`;
  if (declared !== undefined) writeFileSync(envFile, envText);
  const sj = join(t, 'system.json');
  if (systemJson !== null) writeFileSync(sj, systemJson);
  const bin = fakeDocker(t);
  const run = (args, extra = {}) => spawnSync('sh', [join(ROOT, 'os/install/identity-env.sh'), ...args], {
    encoding: 'utf8', timeout: 30_000, cwd: t,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_SYSTEM_JSON: sj, ...extra },
  });
  return { t, envFile, run, envText, read: () => readFileSync(envFile, 'utf8'), log: () => (existsSync(join(t, 'docker.log')) ? readFileSync(join(t, 'docker.log'), 'utf8') : '') };
}
const REDECLARE_FROM = ['--redeclare-from', '--volume', VOL];

const lines = (text, id, sc) => {
  assert.match(text, new RegExp(`^AURA_SYSTEM_ID=${id}$`, 'm'));
  assert.match(text, new RegExp(`^AURA_SCOPE=${sc}$`, 'm'));
  assert.match(text, new RegExp(`^COMPOSE_PROJECT_NAME=aura-${sc}$`, 'm'));
  assert.equal(text.match(/^AURA_SYSTEM_ID=/gm).length, 1, 'one declaration');
};

// ── Normal layout: release-ctl.sh env --redeclare ───────────────────────────────

test('release-ctl env --redeclare: writes the three lines and the data volume from system.json; keeps every other line', () => {
  const w = normal();
  const r = w.run(REDECLARE);
  assert.equal(r.status, 0, r.stderr);
  const env = w.read();
  lines(env, NEW, NEW_SC);
  assert.match(env, new RegExp(`^AURA_APP_DATA_VOLUME=${VOL}$`, 'm'));
  for (const kept of [`AURA_RELEASE=${REL}`, 'AURA_SHELL_IMAGE=aura-shell:fp-b', 'AURA_BIND=127.0.0.1', 'AURA_PROOT_HOST=false']) assert.match(env, new RegExp(`^${kept}$`, 'm'));
  assert.match(r.stdout, new RegExp(`declares systemId ${NEW} \\(scope ${NEW_SC}.*was ${OLD}`));
  // the original checks ran: containers of any state by the previous id, volumes, networks, users of the volume
  assert.match(w.log(), new RegExp(`^ps -a --filter label=aura.system-id=${OLD} `, 'm'));
  assert.match(w.log(), new RegExp(`^volume ls --filter label=aura.system-id=${OLD} `, 'm'));
  assert.match(w.log(), new RegExp(`^network ls --filter label=aura.system-id=${OLD} `, 'm'));
  assert.match(w.log(), new RegExp(`^ps -a --filter volume=${VOL} `, 'm'));
  // and the redeclared compose.env passes release-ctl's own D-9 identity check
  const again = w.run(['env']);
  assert.equal(again.status, 0, again.stderr);
  lines(w.read(), NEW, NEW_SC);
});

test('release-ctl env --redeclare refuses on the original: a previous-id container of any state, a volume, a network', () => {
  for (const [what, extra, shown] of [
    ['a stopped shell', { FAKE_PS_PREV: `abc123def456 aura-${OLD_SC}-shell exited\n` }, `container abc123def456 aura-${OLD_SC}-shell exited`],
    ['a sidecar', { FAKE_PS_PREV: `0123456789ab aura-${OLD_SC}-io.x-1--db created\n` }, 'container 0123456789ab'],
    ['a volume', { FAKE_VOLS_PREV: `aura-${OLD_SC}-node-modules\n` }, `volume aura-${OLD_SC}-node-modules`],
    ['a network', { FAKE_NETS_PREV: `aura-${OLD_SC}-net\n` }, `network aura-${OLD_SC}-net`],
  ]) {
    const w = normal();
    const r = w.run(REDECLARE, extra);
    assert.equal(r.status, 3, `${what}: ${r.stderr}`);
    assert.match(r.stderr, /may be the ORIGINAL installation \(nothing was written\)/, what);
    assert.ok(r.stderr.includes(shown), `${what}: the list names it: ${r.stderr}`);
    assert.match(r.stderr, new RegExp(`--orphan-runtime --confirm-orphan ${OLD}`), what);
    assert.equal(w.read(), w.envText, `${what}: nothing written`);
  }
  // a container labelled for another installation that uses this very data volume (any state)
  const w = normal();
  const r = w.run(REDECLARE, { FAKE_PS_VOL: `fedcba987654 aura-${OLD_SC}-shell exited ${OLD}\n0000aaaa1111 helper exited \n` });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /used by a container of another installation/);
  assert.match(r.stderr, /container fedcba987654/);
  assert.equal(w.read(), w.envText);
  // an unlabelled container on the volume may be a pre-D121 original: refused unless left behind with the confirmation
  const u = normal();
  let ru = u.run(REDECLARE, { FAKE_PS_VOL: '0000aaaa1111 aura-shell exited \n' });
  assert.equal(ru.status, 3, ru.stderr);
  assert.match(ru.stderr, new RegExp(`container 0000aaaa1111 aura-shell exited \\(unlabelled, uses ${VOL}\\)`));
  assert.match(ru.stderr, new RegExp(`--confirm-orphan ${OLD}`));
  assert.equal(u.read(), u.envText);
  ru = u.run([...REDECLARE, '--orphan-runtime', '--confirm-orphan', OLD], { FAKE_PS_VOL: '0000aaaa1111 aura-shell exited \n' });
  assert.equal(ru.status, 0, ru.stderr);
  assert.match(ru.stderr, /leaving behind 1 resource/);
  // a resource list that cannot be read never counts as empty
  const f = normal();
  const rf = f.run(REDECLARE, { FAKE_FAIL_LS: '1' });
  assert.equal(rf.status, 1, rf.stderr);
  assert.equal(f.read(), f.envText);
  const d = normal();
  const rd = d.run(REDECLARE, { FAKE_DOWN: '1' });
  assert.equal(rd.status, 3, 'daemon down: /data cannot be resolved, fail closed');
  assert.equal(d.read(), d.envText);
});

test('release-ctl env --redeclare with no previous systemId declared: a started deployment is pre-D121 (migrate-d121); a fresh one checks the volume', () => {
  let w = normal({ declared: null });
  let r = w.run(REDECLARE);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /declares no AURA_SYSTEM_ID but names a release: .*migrate-d121/);
  assert.equal(w.read(), w.envText);
  r = w.run([...REDECLARE, '--orphan-runtime', '--confirm-orphan', VOL]);
  assert.equal(r.status, 3, 'never overridable');
  w = normal({ declared: null, release: false });
  r = w.run(REDECLARE, { FAKE_PS_VOL: '0000aaaa1111 aura-shell running \n' });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, new RegExp(`no declared installation using ${VOL}.*--confirm-orphan ${VOL}`));
  assert.doesNotMatch(w.log(), /label=aura.system-id=/, 'no previous id: nothing to sweep by label');
  assert.equal(w.read(), w.envText);
  r = w.run([...REDECLARE, '--orphan-runtime', '--confirm-orphan', OLD], { FAKE_PS_VOL: '0000aaaa1111 aura-shell running \n' });
  assert.equal(r.status, 3, 'the confirmation is the volume when no id was declared');
  r = w.run([...REDECLARE, '--orphan-runtime', '--confirm-orphan', VOL], { FAKE_PS_VOL: '0000aaaa1111 aura-shell running \n' });
  assert.equal(r.status, 0, r.stderr);
  lines(w.read(), NEW, NEW_SC);
  const c = normal({ declared: null, release: false });
  r = c.run(REDECLARE);
  assert.equal(r.status, 0, r.stderr);
  lines(c.read(), NEW, NEW_SC);
});

test('release-ctl env --redeclare: only this ctl container (hostname = its id) is left out of the lists; the activation lock is taken', () => {
  const self = hostname();
  const hex = /^[0-9a-f]{12,64}$/.test(self);
  const selfLine = `${self.slice(0, 12)} release-ctl running ${OLD}\n`;
  const w = normal();
  const r = w.run(REDECLARE, { FAKE_PS_PREV: selfLine, FAKE_PS_VOL: selfLine });
  if (hex) {
    assert.equal(r.status, 0, `its own line is not a resource of the original: ${r.stderr}`);
    const s = normal();
    const rs = s.run(REDECLARE, { FAKE_PS_PREV: `${selfLine}fedcba987654 aura-${OLD_SC}-shell exited ${OLD}\n` });
    assert.equal(rs.status, 3, 'an S-labelled container that is not this one still refuses');
    assert.match(rs.stderr, /fedcba987654/);
  } else {
    // a hostname that is not a container id (here: a named host, or the shell's own name) excludes nothing
    assert.equal(r.status, 3, r.stderr);
  }
  // a held lock refuses (exit 2) and writes nothing
  const l = normal();
  const lockFile = join(l.data, 'aura', 'release', 'lock');
  writeFileSync(lockFile, JSON.stringify({ jobId: 'other', pid: 1, host: 'elsewhere', at: Date.now(), heartbeatAt: Date.now(), by: 'system.release.build' }));
  const rl = l.run(REDECLARE);
  assert.equal(rl.status, 2, rl.stderr);
  assert.match(rl.stderr, /activation-busy/);
  assert.equal(l.read(), l.envText);
  spawnSync('rm', [lockFile]);
  // a refusal (exit 3, and a failing docker list, exit 1) releases the lock too: the original stays switchable
  let rr = l.run(REDECLARE, { FAKE_NETS_PREV: `aura-${OLD_SC}-net\n` });
  assert.equal(rr.status, 3, rr.stderr);
  assert.match(rr.stderr, /may be the ORIGINAL/);
  assert.equal(existsSync(lockFile), false, 'no lock left after an exit-3 refusal');
  rr = l.run(REDECLARE, { FAKE_FAIL_LS: '1' });
  assert.equal(rr.status, 1, rr.stderr);
  assert.equal(existsSync(lockFile), false, 'no lock left after an exit-1 refusal');
  assert.equal(l.read(), l.envText);
  assert.equal(l.run(REDECLARE).status, 0, 'the lock is released after a redeclare');
  assert.equal(existsSync(lockFile), false);
});

test('release-ctl env --redeclare --orphan-runtime: only with the previous systemId typed again; lists what it leaves', () => {
  const left = { FAKE_PS_PREV: `abc123def456 aura-${OLD_SC}-shell exited\n`, FAKE_NETS_PREV: `aura-${OLD_SC}-net\n` };
  let w = normal();
  let r = w.run([...REDECLARE, '--orphan-runtime'], left);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, new RegExp(`needs the typed confirmation --confirm-orphan ${OLD}`));
  r = w.run([...REDECLARE, '--orphan-runtime', '--confirm-orphan', NEW], left);
  assert.equal(r.status, 3, 'the new id is not the confirmation');
  assert.equal(w.read(), w.envText);
  r = w.run([...REDECLARE, '--orphan-runtime', `--confirm-orphan=${OLD}`], left);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /--orphan-runtime: leaving behind 2 resource\(s\)/);
  assert.match(r.stderr, new RegExp(`network aura-${OLD_SC}-net`));
  lines(w.read(), NEW, NEW_SC);
  // --orphan-runtime never overrides the volume rules
  w = normal();
  r = w.run([...REDECLARE, '--orphan-runtime', '--confirm-orphan', OLD], { FAKE_VOL_LABEL: OLD });
  assert.equal(r.status, 3);
  assert.equal(w.read(), w.envText);
});

test('release-ctl env --redeclare refuses: a data volume labelled for another systemId, a volume that is not /data, an invalid system.json', () => {
  let w = normal();
  let r = w.run(REDECLARE, { FAKE_VOL_LABEL: OLD });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, new RegExp(`labelled aura.system-id=${OLD}, not ${NEW}`));
  assert.equal(w.read(), w.envText);
  r = w.run(REDECLARE, { FAKE_VOL_LABEL: NEW });
  assert.equal(r.status, 0, `labelled for the new id: ${r.stderr}`);

  w = normal();
  r = w.run(REDECLARE, { AURA_APP_DATA_VOLUME: '' });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /needs AURA_APP_DATA_VOLUME/);
  r = w.run(REDECLARE, { AURA_APP_DATA_VOLUME: `aura-${NEW_SC}-app-data` });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /is not the volume that holds this system.json/);
  r = w.run(REDECLARE, { FAKE_OWN_VOL: '' });
  assert.equal(r.status, 3, 'the holder of /data unknown: fail closed');
  assert.equal(w.read(), w.envText);

  for (const bad of [null, '{"systemId":"not-a-uuid"}', '{', JSON.stringify({ systemId: `${NEW.slice(0, -1)}A` })]) {
    const b = normal({ systemJson: bad });
    const rb = b.run(REDECLARE);
    assert.equal(rb.status, 3, String(bad));
    assert.match(rb.stderr, /not a valid system identity/);
    assert.equal(b.read(), b.envText);
  }
});

test('release-ctl env --redeclare: a no-op when compose.env already declares system.json; the typed confirmation is required', () => {
  const w = normal({ declared: NEW });
  const r = w.run(REDECLARE);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /already declares systemId .* nothing to do/);
  assert.equal(w.read(), w.envText, 'nothing written');
  assert.doesNotMatch(w.log(), /ls --filter|ps -a/, 'no resource query on a no-op');
  const c = normal();
  for (const args of [['env', '--redeclare'], ['env', '--redeclare', '--confirm', 'yes'], [...REDECLARE, '--force']]) {
    const rc = c.run(args);
    assert.equal(rc.status, 64, args.join(' '));
  }
  assert.equal(c.read(), c.envText);
  // a declared AURA_SYSTEM_ID in the environment that disagrees with system.json is refused
  assert.equal(c.run(REDECLARE, { AURA_SYSTEM_ID: OLD }).status, 3);
});

test('release-ctl writeEnv refuses a declared AURA_APP_DATA_VOLUME that is not this container\'s /data volume', () => {
  const w = normal({ declared: NEW });
  let r = w.run(['env'], { AURA_APP_DATA_VOLUME: 'aura-other-app-data', FAKE_OWN_VOL: VOL });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, new RegExp(`declares the data volume aura-other-app-data but this container's /data is ${VOL}`));
  assert.equal(w.read(), w.envText);
  // from compose.env too (no env override)
  r = w.run(['env'], { AURA_APP_DATA_VOLUME: undefined, FAKE_OWN_VOL: VOL });
  assert.equal(r.status, 3, 'compose.env names another volume');
  // equal, or /data unknown (tests, tools): written as before
  r = w.run(['env'], { AURA_APP_DATA_VOLUME: VOL, FAKE_OWN_VOL: VOL });
  assert.equal(r.status, 0, r.stderr);
  r = w.run(['env'], { AURA_APP_DATA_VOLUME: 'aura-x-app-data', FAKE_OWN_VOL: '' });
  assert.equal(r.status, 0, r.stderr);
  // in the shell (hostname = aura-<scope>-shell, env = its /data volume = compose.env's): written, lines unchanged
  const s = normal({ declared: NEW });
  const vol = `aura-${NEW_SC}-app-data`;
  r = s.run(['env'], { AURA_APP_DATA_VOLUME: vol, FAKE_OWN_VOL: vol });
  assert.equal(r.status, 0, r.stderr);
  const keep = (t) => t.split('\n').filter((x) => /^(AURA_SYSTEM_ID|AURA_SCOPE|COMPOSE_PROJECT_NAME|AURA_APP_DATA_VOLUME)=/.test(x)).sort();
  assert.deepEqual(keep(s.read()), keep(s.envText));
});

// ── Developer layout: identity-env.sh --redeclare-from ──────────────────────────

test('identity-env --redeclare-from: reads system.json through a no-network read-only one-off; writes the three lines atomically', () => {
  const w = developer();
  const r = w.run(REDECLARE_FROM);
  assert.equal(r.status, 0, r.stderr);
  const env = w.read();
  lines(env, NEW, NEW_SC);
  assert.match(env, /^AURA_BIND=127\.0\.0\.1$/m, 'the deployment decisions are kept');
  assert.match(env, /^AURA_PROOT_HOST=false$/m);
  assert.match(r.stdout, new RegExp(`redeclared systemId ${NEW} \\(scope ${NEW_SC}.*was ${OLD}`));
  const run = w.log().split('\n').find((l) => l.startsWith('run '));
  assert.match(run, /--rm --pull never --network none --read-only --user 0 --cap-drop ALL --security-opt no-new-privileges -v e2e-copy-1:\/data:ro --entrypoint cat aura-base \/data\/aura\/system\.json/);
  assert.match(w.log(), new RegExp(`^ps -a --filter volume=${VOL} `, 'm'), 'containers of any kind, stopped included');
  assert.match(w.log(), new RegExp(`^ps -a --filter label=aura.system-id=${OLD} `, 'm'));
  assert.equal(existsSync(`${w.envFile}.tmp`), false);
  // the next `make identity` keeps it (idempotent, coherent)
  const keep = spawnSync('sh', [join(ROOT, 'os/install/identity-env.sh'), w.envFile], { encoding: 'utf8', cwd: w.t });
  assert.equal(keep.status, 0, keep.stderr);
  assert.equal(w.read(), env);
  // a fresh checkout with no .env yet: written (no previous id to look for)
  const f = developer({ declared: undefined });
  const rf = f.run([...REDECLARE_FROM, f.envFile], { AURA_HELPER_IMAGE: 'aura-ffffffff-shell:dev' });
  assert.equal(rf.status, 0, rf.stderr);
  lines(f.read(), NEW, NEW_SC);
  assert.match(f.log(), /--entrypoint cat aura-ffffffff-shell:dev /);
});

test('identity-env --redeclare-from refuses on the original: previous-id container of any state, volume, network; a foreign user of the volume', () => {
  for (const [what, extra, shown] of [
    ['a stopped shell', { FAKE_PS_PREV: `abc123def456 aura-${OLD_SC}-shell exited\n` }, 'container abc123def456'],
    ['a volume', { FAKE_VOLS_PREV: `aura-${OLD_SC}-app-data\n` }, `volume aura-${OLD_SC}-app-data`],
    ['a network', { FAKE_NETS_PREV: `aura-${OLD_SC}-net\n` }, `network aura-${OLD_SC}-net`],
    ['an instance using the volume', { FAKE_PS_VOL: `0123456789ab aura-${OLD_SC}-io.x-1 exited ${OLD}\n` }, 'container 0123456789ab'],
  ]) {
    const w = developer();
    const r = w.run(REDECLARE_FROM, extra);
    assert.equal(r.status, 3, `${what}: ${r.stderr}`);
    assert.ok(r.stderr.includes(shown), `${what}: ${r.stderr}`);
    assert.equal(w.read(), w.envText, `${what}: nothing written`);
  }
  const f = developer();
  assert.equal(f.run(REDECLARE_FROM, { FAKE_FAIL_LS: '1' }).status, 1);
  assert.equal(f.read(), f.envText);
  const down = f.run(REDECLARE_FROM, { FAKE_DOWN: '1' });
  assert.equal(down.status, 1, 'an unreachable daemon is not "no volume"');
  assert.match(down.stderr, /cannot be reached/);
  assert.equal(f.read(), f.envText);
  // an unlabelled container on the volume (a pre-D121 shell), with a previous id or none declared
  for (const declared of [OLD, null]) {
    const u = developer({ declared });
    const users = { FAKE_PS_VOL: '0000aaaa1111 aura-shell exited \n' };
    const confirm = declared ?? VOL;
    let ru = u.run(REDECLARE_FROM, users);
    assert.equal(ru.status, 3, ru.stderr);
    assert.match(ru.stderr, new RegExp(`container 0000aaaa1111 aura-shell exited \\(unlabelled, uses ${VOL}\\)`));
    assert.match(ru.stderr, new RegExp(`--confirm-orphan ${confirm}`));
    assert.equal(u.read(), u.envText);
    ru = u.run([...REDECLARE_FROM, '--orphan-runtime', '--confirm-orphan', confirm], users);
    assert.equal(ru.status, 0, ru.stderr);
    lines(u.read(), NEW, NEW_SC);
  }
});

test('identity-env --redeclare-from --orphan-runtime: only with the previous systemId typed again', () => {
  const left = { FAKE_PS_PREV: `abc123def456 aura-${OLD_SC}-shell exited\n` };
  const w = developer();
  let r = w.run([...REDECLARE_FROM, '--orphan-runtime'], left);
  assert.equal(r.status, 3);
  assert.match(r.stderr, new RegExp(`--confirm-orphan ${OLD}`));
  r = w.run([...REDECLARE_FROM, '--orphan-runtime', '--confirm-orphan', NEW], left);
  assert.equal(r.status, 3);
  assert.equal(w.read(), w.envText);
  r = w.run([...REDECLARE_FROM, '--orphan-runtime', '--confirm-orphan', OLD], left);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /leaving behind .*\n  container abc123def456/);
  lines(w.read(), NEW, NEW_SC);
});

test('identity-env --redeclare-from refuses: labelled-for-another-id volume, missing volume, invalid system.json; no-op; usage', () => {
  let w = developer();
  let r = w.run(REDECLARE_FROM, { FAKE_VOL_LABEL: OLD });
  assert.equal(r.status, 3);
  assert.match(r.stderr, new RegExp(`labelled aura.system-id=${OLD}, not ${NEW}`));
  r = w.run(REDECLARE_FROM, { FAKE_NO_VOL: '1' });
  assert.equal(r.status, 3);
  assert.match(r.stderr, /no volume e2e-copy-1/);
  assert.equal(w.read(), w.envText);
  for (const bad of [null, '{"systemId":"nope"}', `{"systemId":"${NEW}"}\n{"systemId":"${OLD}"}`]) {
    const b = developer({ systemJson: bad });
    const rb = b.run(REDECLARE_FROM);
    assert.equal(rb.status, 3, String(bad));
    assert.equal(b.read(), b.envText);
  }
  w = developer({ declared: NEW });
  r = w.run(REDECLARE_FROM);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /already declares .* nothing to do/);
  assert.equal(w.read(), w.envText);
  for (const args of [['--redeclare-from'], ['--redeclare-from', '--volume'], [...REDECLARE_FROM, '--force'], ['--volume', VOL]]) {
    assert.equal(w.run(args).status, 64, args.join(' '));
  }
});

test('make up / make identity never redeclare: identity-env without --redeclare-from keeps a disagreeing .env and fails closed', () => {
  const mk = readFileSync(join(ROOT, 'Makefile'), 'utf8');
  assert.doesNotMatch(mk, /redeclare/);
  const w = developer();
  const r = w.run([w.envFile]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(w.read(), w.envText, 'the declared identity is kept, never re-read from a volume');
  assert.doesNotMatch(w.log(), /^run /m);
});

// ── One scope vector table across the derivations ───────────────────────────────

test('OQ-3 scope vectors: release-ctl, identity-env and the installer derive the same scope', async () => {
  const { deriveScope } = await import(join(ROOT, 'os/install/installer.mjs'));
  for (const [id, sc] of VECTORS) {
    assert.equal(deriveScope(id), sc, `installer ${id}`);
    const prev = id === OLD ? NEW : OLD;
    const n = normal({ systemJson: sysJson(id), declared: prev });
    const rn = n.run(REDECLARE, { FAKE_PS_PREV: '', FAKE_VOLS_PREV: '', FAKE_NETS_PREV: '' });
    assert.equal(rn.status, 0, rn.stderr);
    lines(n.read(), id, sc);
    const d = developer({ systemJson: sysJson(id), declared: prev });
    const rd = d.run(REDECLARE_FROM);
    assert.equal(rd.status, 0, rd.stderr);
    lines(d.read(), id, sc);
  }
});
