/**
 * The updater is generated shell executed inside a throwaway container, so
 * the type checker can prove nothing about it and a mistake only surfaces
 * mid-update on a real machine — the worst possible place. Two bugs already
 * shipped this way: a backtick in a comment silently truncated the template,
 * and a variable that only the `update` path assigns aborted a successful
 * rebuild under `set -u` right before it could record its result.
 *
 * So: render the script for every mode and RUN it, with docker/git/curl
 * replaced by stubs. Anything that reaches the end must leave the job file
 * with the final acknowledgement written — which is exactly what the two bugs
 * above would have failed.
 */
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { composeConfigFiles, renderUpdaterScript, shellAliasNetwork, UPDATE_STEPS } from '../dist/updater/SelfUpdater.js';

const INFRA_CANARY = `http://${['user', 'INFRA-CANARY'].join(':')}@proxy.corp.test:3128/`;

/** A fake `docker`/`git`/`curl` that answers plausibly and changes nothing. */
function stubBin(dir) {
  mkdirSync(dir, { recursive: true });
  const write = (name, body) => {
    const p = join(dir, name);
    writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(p, 0o755);
  };
  // Container ids differ before/after the rebuild so `recreate` verifies true.
  // STUB_ACCESS: what \`aura admin security -o json\` answers in the new shell;
  // STUB_LABEL: the config_files label of the recreated container;
  // STUB_ARGS: where each compose invocation's arguments are appended.
  write('docker', `
[ -n "\${STUB_DOCKER_LOG:-}" ] && echo "$*" >> "$STUB_DOCKER_LOG"
case "$*" in
  "exec \${STUB_SHELL:-aura-shell} aura admin security"*) printf %s "$STUB_ACCESS" ;;
  *"{{.HostConfig.Memory}}"*)      if [ -f /tmp/rebuilt ] && [ ! -f /tmp/updated ]; then echo "\${STUB_LIMITS_AFTER:-$STUB_LIMITS}"; else echo "$STUB_LIMITS"; fi ;;
  update*)                         echo "$*" >> /tmp/limits-updates; [ -n "\${STUB_UPDATE_FAILS:-}" ] && exit 1; touch /tmp/updated ;;
  *"com.docker.compose.project.config_files"*) printf %s "\${STUB_LABEL:-}" ;;
  *PortBindings*)                  printf '%s\n' "\${STUB_BINDINGS:-3000/tcp||3000}" ;;
  *Config.Env*)                    printf '%s\n' "\${STUB_ENV:-AURA_USE_PROOT=true}" ;;
  *"inspect -f {{.Id}}"*)          [ -f /tmp/rebuilt ] && echo newidnewidnewid || echo oldidoldidoldid ;;
  *"inspect -f {{.State.Running}}"*) echo true ;;
  *"inspect -f {{.State.StartedAt}}"*) [ -f /tmp/restarted ] && echo 2026-01-01T00:00:01Z || echo 2026-01-01T00:00:00Z ;;
  *"compose version"*)             echo 2.40.3 ;;
  # D94: the build with the per-job override. STUB_BUILD_FAILS: how many builds fail; the secret must be there.
  *" build aura-base aura-os")
    echo "$*" >> "$STUB_ARGS"; echo "secret=$(cat "$STUB_WORK"/infra-run/infra-secrets/infra_proxy 2>/dev/null | wc -c)" >> "$STUB_WORK/build-saw"
    [ -n "\${STUB_BUILD_HANGS:-}" ] && { touch "$STUB_WORK/hanging"; sleep 30; }
    n=$(grep -c . "$STUB_WORK/build-saw"); [ "$n" -gt "\${STUB_BUILD_FAILS:-0}" ] || { echo "build failed"; exit 1; } ;;
  "image inspect"*)                [ -z "\${STUB_PULLS:-}" ] ;;
  "pull -q"*)                      [ "\${STUB_PULLS:-}" != fail ] ;;
  *"compose"*up*)                  touch /tmp/rebuilt; [ -n "\${STUB_ARGS:-}" ] && echo "$*" >> "$STUB_ARGS"; echo "Container aura-shell Recreated" ;;
  *restart*)                       touch /tmp/restarted; echo aura-shell ;;
  *logs*)                          echo "some build output" ;;
  *)                               echo "docker $*" ;;
esac`);
  write('git', `
case "$*" in
  *"rev-parse --git-dir"*)     echo .git ;;
  *"show HEAD:package.json"*)  cat "$STUB_WORK/stub-from-pkg.json" ;;   # the upgrade floor (owner D9 D #2)
  *"show bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:package.json"*) cat "$STUB_WORK/stub-to-pkg.json" ;;
  *"show bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:os/release/upgrade-floor.json"*) [ -f "$STUB_WORK/stub-floor.json" ] && cat "$STUB_WORK/stub-floor.json" || exit 128 ;;
  *"status --porcelain"*)      : ;;                       # clean tree
  *"rev-parse --abbrev-ref"*)  echo main ;;
  *"rev-parse HEAD"*)          [ -f /tmp/rebased ] && echo bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb || echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ;;
  *"rev-parse --verify FETCH_HEAD^{commit}"*) echo bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb ;;
  *fetch*)                     [ -z "\${STUB_FETCH_FAILS:-}" ] || { echo "fatal: unable to access '$STUB_FETCH_FAILS/': The requested URL returned error: 403" >&2; exit 128; } ;;
  *"rev-list --count"*)        echo "\${STUB_AHEAD:-0}" ;;
  *"merge --ff-only bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"*) touch /tmp/rebased ;;
  *rebase*)                    echo "a rebase must never run" >&2; exit 99 ;;
  *)                           : ;;
esac`);
  // The health check always answers; an anonymous owner-route probe is
  // refused (401) unless STUB_ANON says otherwise.
  write('curl', 'case "$*" in *"/api/os/context"*) echo "${STUB_ANON:-401}" ;; *) echo 200 ;; esac');
  write('stat',  'echo 1000:1000');     // workspace owner
  write('chown', 'true');
  return dir;
}

function runMode(mode, { dryRun = false, env = {}, files = ['docker-compose.yml', 'docker-compose.override.yml'], missing = [], shellContainer, devEnv = null, from = '0.0.72', floor = '0.0.70', floorCheck = true, infra = false, killWhenBuilding = false, lines = { ok: true, notice: null }, fetchUrl = 'https://example.invalid/repo.git' } = {}) {
  const work = mkdtempSync(join(tmpdir(), 'aura-updater-'));
  // The checkout's shared upgrade floor check (owner D9 D #2): os/release/floor.mjs and what it imports, and the
  // texts the stub git shows for HEAD and the fetched revision (`floor` null: the fetched revision has no floor file).
  if (floorCheck) {
    mkdirSync(join(work, 'os', 'release'), { recursive: true });
    copyFileSync(new URL('../../../os/release/floor.mjs', import.meta.url), join(work, 'os/release/floor.mjs'));
    copyFileSync(new URL('../../../os/release-verify.mjs', import.meta.url), join(work, 'os/release-verify.mjs'));
    // release-verify.mjs imports ./main-module.mjs (D94 IC-5, 57a14c29): the closure a real checkout has.
    copyFileSync(new URL('../../../os/main-module.mjs', import.meta.url), join(work, 'os/main-module.mjs'));
    // The release line rules (os/release/lines.mjs) answer `lines` here; null: a checkout without them. The rules
    // themselves: release-main-head.test.mjs.
    if (lines) writeFileSync(join(work, 'os/release/lines.mjs'), `console.log(${JSON.stringify(JSON.stringify(lines))}); process.exitCode = ${lines.ok ? 0 : 3};\n`);
  }
  writeFileSync(join(work, 'stub-from-pkg.json'), JSON.stringify({ name: 'aura', ...(from ? { version: from } : {}) }));
  writeFileSync(join(work, 'stub-to-pkg.json'), JSON.stringify({ name: 'aura', version: '0.1.0-alpha.2' }));
  if (floor) writeFileSync(join(work, 'stub-floor.json'), JSON.stringify({ minFrom: floor }));
  // D117.6/D117.7: a checkout with os/developer-env.sh (devEnv: the .env it starts with, '' = none).
  if (devEnv !== null) {
    mkdirSync(join(work, 'os'), { recursive: true });
    copyFileSync(new URL('../../../os/developer-env.sh', import.meta.url), join(work, 'os/developer-env.sh'));
    if (devEnv) writeFileSync(join(work, '.env'), devEnv);
  }
  const composeFiles = files.map((f) => join(work, f));
  for (const f of composeFiles) if (!missing.some((m) => f.endsWith(m))) writeFileSync(f, 'services: {}\n');
  const argsFile = join(work, 'compose-args');
  const dockerLog = join(work, 'docker-calls');
  const jobFile = join(work, 'job.json');
  const logFile = join(work, 'job.log');
  // Seed the job the way SelfUpdater.start() does: `action` records which
  // button was pressed and is already done before the script runs.
  writeFileSync(jobFile, JSON.stringify({
    id: 'test', phase: 'queued', mode, branch: 'main', dryRun,
    steps: UPDATE_STEPS.map((s) => (s.key === 'action'
      ? { ...s, status: 'done', detail: `${mode} (test)` }
      : { ...s, status: 'pending' })),
    log: [],
  }, null, 2));

  // D94: the job's run dir as developerBuildInfra() leaves it, and what the script reads of the checkout.
  const infraDir = join(work, 'infra-run');
  if (infra) {
    mkdirSync(join(infraDir, 'infra-secrets'), { recursive: true });
    writeFileSync(join(infraDir, 'infra-secrets', 'infra_proxy'), INFRA_CANARY, { mode: 0o400 });
    writeFileSync(join(infraDir, 'inputs.json'), JSON.stringify({ v: 1, buildArgs: { DOCKER_IO_REGISTRY: 'registry.corp.test/docker' } }));
    if (infra !== 'lost') writeFileSync(join(infraDir, 'compose.build.yml'), 'services: {}\n');
    copyFileSync(new URL('../../../os/release/images.mjs', import.meta.url), join(work, 'os/release/images.mjs'));
    copyFileSync(new URL('../../../Dockerfile', import.meta.url), join(work, 'Dockerfile'));
  }

  const script = renderUpdaterScript({
    ...(infra ? { infra: { file: join(infraDir, 'compose.build.yml'), dir: infraDir } } : {}),
    jobFile, logFile, fetchUrl, mode, branch: 'main', dryRun, composeFiles,
    ...(shellContainer ? { shellContainer } : {}),
    workDir: work,
  });
  const scriptFile = join(work, 'run.sh');
  writeFileSync(scriptFile, script);

  // Syntax first: a truncated template fails here with a clear message.
  execFileSync('bash', ['-n', scriptFile], { stdio: ['ignore', 'pipe', 'pipe'] });

  for (const f of ['/tmp/rebuilt', '/tmp/restarted', '/tmp/rebased', '/tmp/updated', '/tmp/limits-updates']) rmSync(f, { force: true });
  const bin = stubBin(join(work, 'bin'));
  let status = 0;
  // killWhenBuilding: SIGTERM (docker stop) to the script while its build runs.
  const argv = killWhenBuilding
    ? ['-c', `bash "$1" & p=$!; until [ -e "$2" ]; do sleep 0.1; done; kill -TERM $p; wait $p`, 'kill', scriptFile, join(work, 'hanging')]
    : [scriptFile];
  const started = Date.now();
  try {
    execFileSync('bash', argv, {
      stdio: ['ignore', 'ignore', 'ignore'], timeout: 60_000,
      env: { ...process.env, STUB_LABEL: composeFiles.join(','), STUB_ARGS: argsFile, STUB_DOCKER_LOG: dockerLog, STUB_WORK: work, ...(shellContainer ? { STUB_SHELL: shellContainer } : {}), STUB_ACCESS: access({}), STUB_LIMITS: '10737418240 10737418240 0 0', ...env, PATH: `${bin}:${process.env.PATH}` },
    });
  } catch (err) {
    status = err.status ?? 1;
  }
  const job = JSON.parse(readFileSync(jobFile, 'utf-8'));
  let composeArgs = '';
  try { composeArgs = readFileSync(argsFile, 'utf-8'); } catch { /* compose never ran */ }
  let dockerCalls = '';
  try { dockerCalls = readFileSync(dockerLog, 'utf-8'); } catch { /* docker never ran */ }
  let limitUpdates = '';
  try { limitUpdates = readFileSync('/tmp/limits-updates', 'utf-8'); } catch { /* none */ }
  const tookMs = Date.now() - started;
  let buildSaw = '';
  try { buildSaw = readFileSync(join(work, 'build-saw'), 'utf-8'); } catch { /* no infra build */ }
  let transcript = '';
  try { transcript = readFileSync(logFile, 'utf-8'); } catch { /* none */ }
  const infraLeft = existsSync(infraDir);
  const dotEnv = existsSync(join(work, '.env')) ? readFileSync(join(work, '.env'), 'utf-8') : null;
  rmSync(work, { recursive: true, force: true });
  return { status, job, script, work, buildSaw, transcript, infraLeft, tookMs, composeFiles, composeArgs, limitUpdates, dockerCalls, dotEnv, step: (k) => job.steps.find((s) => s.key === k) };
}

for (const mode of ['update', 'rebuild', 'restart']) {
  test(`updater script completes and acknowledges: ${mode}`, () => {
    const { status, job, step } = runMode(mode);
    assert.equal(status, 0, `script exited ${status} for mode=${mode}`);
    // The regression that started this test: the run did its work but died
    // before recording it, leaving the job stuck on its last phase.
    assert.equal(step('complete').status, 'done',
      `mode=${mode} never acknowledged completion (phase left at "${job.phase}")`);
    assert.equal(job.phase, 'done', `mode=${mode} ended in phase "${job.phase}"`);
    assert.equal(step('action').status, 'done', 'the script must not clobber the recorded action');
    assert.ok(!job.steps.some((s) => s.status === 'running'),
      `mode=${mode} left a step marked running: ${job.steps.filter((s) => s.status === 'running').map((s) => s.key)}`);
  });
}

test('dry run stops before touching the container, and still acknowledges', () => {
  const { status, step } = runMode('update', { dryRun: true });
  assert.equal(status, 0);
  assert.equal(step('complete').status, 'done');
  assert.equal(step('build').status, 'skipped');
  assert.equal(step('recreate').status, 'skipped');
});

test('rebuild and restart do not touch git', () => {
  for (const mode of ['rebuild', 'restart']) {
    const { step } = runMode(mode);
    for (const key of ['inspect', 'fetch', 'forward']) {
      assert.equal(step(key).status, 'skipped', `${mode} should skip ${key}`);
    }
  }
});

test('Developer Mode update: fast-forward only; local commits refuse and change nothing (D36, owner question i)', () => {
  const ok = runMode('update');
  assert.equal(ok.step('forward').status, 'done');
  assert.equal(ok.job.toRev, 'b'.repeat(40));
  const { status, job, step } = runMode('update', { env: { STUB_AHEAD: '2' } });
  assert.equal(status, 1);
  assert.equal(job.phase, 'failed');
  assert.equal(step('forward').status, 'failed');
  assert.match(job.log.join('\n'), /2 local commit\(s\).*the owner manages git/);
  assert.equal(step('build').status, 'pending', 'nothing was built');
});

// Owner D9 D #2 = C (option A): the Developer-mode update checks the fetched revision's supported upgrade floor
// (os/release/floor.mjs, the shared check) after the fetch and before the fast-forward; no bypass.
test('Developer Mode update: below the fetched revision\'s upgrade floor refuses (min-from) and changes nothing', () => {
  for (const from of ['0.0.69', '0.0.62', null]) {
    const r = runMode('update', { from });
    assert.equal(r.status, 1, `${from}: refused`);
    assert.equal(r.job.phase, 'failed');
    assert.equal(r.step('forward').status, 'failed');
    assert.match(r.job.log.join('\n'), /min-from: .*updates only from AuraOS 0\.0\.70 or later/);
    if (from) assert.match(r.job.log.join('\n'), new RegExp(`runs AuraOS ${from.replace(/\./g, '\\.')}`));
    assert.equal(r.job.toRev, undefined, 'never fast-forwarded');
    assert.equal(r.step('build').status, 'pending', 'nothing was built');
  }
  for (const from of ['0.0.70', '0.1.0-alpha.1']) assert.equal(runMode('update', { from }).step('forward').status, 'done', `${from}: at or above the floor`);
  assert.equal(runMode('update', { from: '0.0.1', floor: null }).step('forward').status, 'done', 'a revision without a floor: nothing to enforce');
});

test('Developer Mode update: the floor check fails closed (a checkout without it, an invalid floor file)', () => {
  let r = runMode('update', { floorCheck: false });
  assert.equal(r.status, 1);
  assert.match(r.job.log.join('\n'), /min-from: The upgrade floor check gave no answer/);
  r = runMode('update', { floor: 'latest' });
  assert.equal(r.status, 1);
  assert.match(r.job.log.join('\n'), /upgrade floor is unreadable/);
  assert.equal(r.job.toRev, undefined);
});

test('Developer Mode update: the release line rules run on the fetched revision, before the fast-forward; a refusal or no answer changes nothing', () => {
  for (const [lines, why] of [[{ ok: false, code: 'switch-not-allowed', message: 'main now recommends rc11' }, /release line refused: switch-not-allowed: main now recommends rc11\. Nothing was changed/], [null, /release line check gave no answer/]]) {
    const r = runMode('update', { lines });
    assert.equal(r.status, 1);
    assert.equal(r.step('forward').status, 'failed');
    assert.match(r.job.log.join('\n'), why);
    assert.equal(r.job.toRev, undefined, 'never fast-forwarded');
  }
  const n = runMode('update', { lines: { ok: true, notice: 'no manifest yet' } });
  assert.equal(n.step('forward').status, 'done');
  assert.match(n.job.log.join('\n'), /no manifest yet/);
});

// ── access-enforcement incident (2026-11-30): every compose file, and the gate ──

const access = (o) => JSON.stringify([{ id: 'fresh-auth-require-https', value: false, effectiveSource: 'default' },
  { id: 'access-enforce', value: 'enforce', effectiveSource: 'default', ...o }]);

test('compose config files: every label entry, in order', () => {
  assert.deepEqual(composeConfigFiles('/srv/a/docker-compose.yml,/srv/a/docker-compose.override.yml'),
    ['/srv/a/docker-compose.yml', '/srv/a/docker-compose.override.yml']);
  assert.deepEqual(composeConfigFiles(' /x.yml , ,/y.yml,'), ['/x.yml', '/y.yml']);
  assert.deepEqual(composeConfigFiles(undefined), []);
});

for (const mode of ['update', 'rebuild']) {
  test(`${mode}: compose recreates with every config file, in order (never only the first)`, () => {
    const { status, composeFiles, composeArgs, step } = runMode(mode);
    assert.equal(status, 0);
    const want = composeFiles.map((f) => `-f ${f}`).join(' ');
    assert.ok(composeArgs.split('\n').filter(Boolean).every((l) => l.includes(want)), `compose ran with ${composeArgs}`);
    assert.match(step('compose').detail, /docker-compose\.override\.yml/);
    assert.equal(step('recreate').status, 'done');
    assert.equal(step('security').status, 'done');
  });
}

test('a recorded compose file that is missing stops the rebuild before compose runs', () => {
  const { status, composeArgs, step } = runMode('rebuild', { missing: ['docker-compose.override.yml'] });
  assert.equal(status, 1);
  assert.equal(composeArgs, '', 'compose never ran');
  assert.equal(step('compose').status, 'failed');
  assert.match(step('complete').detail, /docker-compose\.override\.yml/);
});

test('D117.6/D117.7 Developer layout: a checkout without .env records the running shell\'s settings before compose runs', () => {
  const r = runMode('rebuild', { devEnv: '' });
  assert.equal(r.status, 0);
  assert.match(r.dotEnv, /^AURA_BIND=0\.0\.0\.0\nAURA_PROOT_HOST=true$/m, 'live: all interfaces, PRoot on, recorded');
  assert.match(r.dotEnv, /recorded from the running container aura-shell/);
  assert.ok(r.composeArgs, 'compose ran after the record');
  // Already recorded: kept byte for byte.
  const kept = 'AURA_BIND=127.0.0.1\nAURA_PROOT_HOST=false\nCOMPOSE_FILE=docker-compose.yml:docker-compose.no-proot.yml\n';
  assert.equal(runMode('rebuild', { devEnv: kept }).dotEnv, kept);
  // Cannot tell (an ambiguous binding): refused before compose, never a default.
  const amb = runMode('rebuild', { devEnv: '', env: { STUB_BINDINGS: '3000/tcp|127.0.0.1|3000\n3000/tcp|10.0.0.5|3000' } });
  assert.equal(amb.status, 1);
  assert.equal(amb.composeArgs, '', 'compose never ran');
  assert.equal(amb.step('compose').status, 'failed');
  assert.equal(amb.dotEnv, null);
});

test('D117.6/D117.7 + D121: on a scoped install the record reads the probed shell container, never the alias', () => {
  const r = runMode('rebuild', { devEnv: '', shellContainer: 'aura-0e39b142-shell' });
  assert.equal(r.status, 0);
  assert.match(r.dotEnv, /recorded from the running container aura-0e39b142-shell/);
});

test('a recreated container that lost a compose file is a failed recreate', () => {
  const { step } = runMode('rebuild', { env: { STUB_LABEL: '/elsewhere/docker-compose.yml' } });
  assert.equal(step('recreate').status, 'failed');
});

for (const mode of ['rebuild', 'restart']) {
  for (const [name, env] of [
    ['report by default (a build before the hotfix)', { STUB_ACCESS: access({ value: 'report' }), STUB_ANON: '200' }],
    ['report from a host variable', { STUB_ACCESS: access({ value: 'report', effectiveSource: 'env AURA_ACCESS_ENFORCE' }), STUB_ANON: '200' }],
    ['off by default', { STUB_ACCESS: access({ value: 'off' }), STUB_ANON: '200' }],
    ['enforce but an anonymous owner route answers', { STUB_ANON: '200' }],
    ['an unreadable registry', { STUB_ACCESS: 'garbage' }],
  ]) {
    test(`security gate: ${mode} fails when the shell is ${name}`, () => {
      const { status, job, step } = runMode(mode, { env });
      assert.equal(status, 1);
      assert.equal(step('security').status, 'failed');
      assert.equal(step('complete').status, 'failed');
      assert.equal(job.phase, 'failed');
    });
  }
}

test('security gate: an update whose new shell does not enforce is rolled back, never reported healthy', () => {
  const { status, job, step } = runMode('update', { env: { STUB_ACCESS: access({ value: 'report' }), STUB_ANON: '200' } });
  assert.equal(status, 1);
  assert.equal(step('verify').status, 'done', 'it answered');
  assert.equal(step('security').status, 'failed');
  assert.notEqual(job.phase, 'done');
  assert.ok(job.log.some((l) => /SECURITY GATE FAILED/.test(l)));
  assert.ok(job.log.some((l) => /restoring/.test(l)), 'the rollback ran');
});

test('security gate: enforce from a host variable passes', () => {
  const { status, step } = runMode('rebuild', { env: { STUB_ACCESS: access({ effectiveSource: 'env AURA_ACCESS_ENFORCE' }) } });
  assert.equal(status, 0);
  assert.match(step('security').detail, /enforce \(env\).*401/);
});

for (const value of ['report', 'off']) {
  test(`security gate: ${value} passes only as the owner's sealed choice (source policy), with a warning`, () => {
    const { status, job, step } = runMode('rebuild', { env: { STUB_ACCESS: access({ value, effectiveSource: 'policy' }), STUB_ANON: '200' } });
    assert.equal(status, 0);
    assert.match(step('security').detail, /owner's sealed choice/);
    assert.ok(job.log.some((l) => /WARNING: the access policy is NOT enforced/.test(l)));
  });
}

// ── owner 2026-11-30: resource limits survive the recreate ──────────────────

test('limits: a recreate that keeps the limits passes without touching them', () => {
  const { status, step, limitUpdates } = runMode('rebuild');
  assert.equal(status, 0);
  assert.equal(step('limits').status, 'done');
  assert.equal(limitUpdates, '', 'no docker update');
});

test('limits: a recreate that drops a docker-update limit (10 GiB) re-applies it, then passes', () => {
  const { status, step, limitUpdates } = runMode('rebuild', { env: { STUB_LIMITS_AFTER: '0 0 0 0' } });
  assert.equal(status, 0);
  assert.equal(step('limits').status, 'done');
  assert.match(limitUpdates, /update --memory 10737418240 --memory-swap 10737418240 aura-shell/);
});

test('limits: a limit that cannot be restored fails the gate; an update rolls back', () => {
  const r = runMode('rebuild', { env: { STUB_LIMITS_AFTER: '0 0 0 0', STUB_UPDATE_FAILS: '1' } });
  assert.equal(r.status, 1);
  assert.equal(r.step('limits').status, 'failed');
  assert.equal(r.job.phase, 'failed');
  const u = runMode('update', { env: { STUB_LIMITS_AFTER: '0 0 0 0', STUB_UPDATE_FAILS: '1' } });
  assert.equal(u.status, 1);
  assert.ok(u.job.log.some((l) => /DEPLOYMENT GATE FAILED: resource limits/.test(l)));
  assert.ok(u.job.log.some((l) => /restoring/.test(l)), 'the rollback ran');
});

test('limits: compose adding a limit the old container lacked is stricter and kept; a restart checks them too', () => {
  const { status, step } = runMode('rebuild', { env: { STUB_LIMITS: '0 0 0 0', STUB_LIMITS_AFTER: '5368709120 5368709120 0 0' } });
  assert.equal(status, 0);
  assert.equal(step('limits').status, 'done');
  const r = runMode('restart');
  assert.equal(r.status, 0);
  assert.equal(r.step('limits').status, 'done');
});

// D121 O3: the shell is the container aura-<scope>-shell; `aura-shell` is only its DNS alias, which docker CLI commands
// do not resolve. Every docker handle in the script is the probed name (L3 20261201-082533-vm5: a restart restarted nothing).
for (const mode of ['restart', 'rebuild']) {
  test(`scoped shell (D121): ${mode} acts on the probed container name, never on the alias aura-shell`, () => {
    const { status, job, dockerCalls } = runMode(mode, { shellContainer: 'aura-0e39b142-shell' });
    assert.equal(status, 0, `script exited ${status}`);
    assert.equal(job.phase, 'done', JSON.stringify(job.log ?? []).slice(-400));
    const calls = dockerCalls.split('\n').filter(Boolean);
    assert.ok(calls.some((c) => / aura-0e39b142-shell$/.test(c) || /^(restart|exec) aura-0e39b142-shell\b/.test(c)), calls.join('\n'));
    if (mode === 'restart') assert.ok(calls.includes('restart aura-0e39b142-shell'), calls.join('\n'));
    assert.deepEqual(calls.filter((c) => /(^|\s)aura-shell(\s|$)/.test(c)), [], 'no docker call names the alias aura-shell');
  });
}

test('a shell container name that is not a plain docker name is refused at render time', () => {
  assert.throws(() => renderUpdaterScript({ jobFile: '/j', logFile: '/l', fetchUrl: '', mode: 'restart', branch: 'main', dryRun: false, shellContainer: 'x; rm -rf /' }), /not a shell container name/);
});

// vm5 2026-12-01 (job 2026-12-01T15-32-41-058Z): the shell had joined a D107 instance network, which docker inspect
// lists before aura-<scope>-net; the updater took "the first network", where `aura-shell` does not resolve, and the
// restart's health probe waited out its cap while the job held the update lock.
test('the updater joins the network on which the shell answers as aura-shell, never just the first one', () => {
  const scoped = {
    'aura-89def3fe-inst-com.e2e.netiso': { Aliases: [], DNSNames: ['aura-89def3fe-shell', '1748977bfe43'] },
    'aura-89def3fe-net': { Aliases: ['aura-89def3fe-shell', 'aura-os', 'aura-shell'], DNSNames: ['aura-89def3fe-shell', 'aura-os', 'aura-shell'] },
    'aura-89def3fe-term-default': { Aliases: [], DNSNames: ['aura-89def3fe-shell'] },
  };
  assert.equal(shellAliasNetwork(scoped), 'aura-89def3fe-net');
  // Only DNSNames (newer daemons fill both; either names the alias).
  assert.equal(shellAliasNetwork({ 'aura-a-inst-x': { DNSNames: ['x'] }, 'aura-a-net': { DNSNames: ['aura-shell'] } }), 'aura-a-net');
  // No network carries the alias: null (probe() refuses), never a guess.
  assert.equal(shellAliasNetwork({ 'aura-89def3fe-inst-x': { Aliases: null, DNSNames: ['aura-89def3fe-shell'] } }), null);
  assert.equal(shellAliasNetwork(undefined), null);
  assert.equal(shellAliasNetwork({}), null);
});

// D94: with an infrastructure config the Developer update/rebuild builds with the per-job override, then recreates from
// the recorded compose files alone (developerBuild.ts). Without one the program is the one it always was.
const buildLine = (r) => `compose -p aura ${r.composeFiles.map((f) => `-f ${f}`).join(' ')} -f ${r.work}/infra-run/compose.build.yml --project-directory ${r.work} build aura-base aura-os`;
const upLine = (r) => `compose -p aura ${r.composeFiles.map((f) => `-f ${f}`).join(' ')} --project-directory ${r.work} up -d --no-build aura-os`;
const composeRuns = (r) => r.composeArgs.split('\n').filter(Boolean);
const noSecret = (r) => assert.doesNotMatch(r.script + r.dockerCalls + r.transcript + JSON.stringify(r.job), /INFRA-CANARY/);

test('infra: without a config the program has no trace of it: one `up -d --build` with the recorded files', () => {
  for (const mode of ['update', 'rebuild']) {
    const r = runMode(mode);
    assert.deepEqual(composeRuns(r), [`compose -p aura ${r.composeFiles.map((f) => `-f ${f}`).join(' ')} --project-directory ${r.work} up -d --build aura-os`]);
    assert.doesNotMatch(r.script, /infra_|INFRA_|rt_|trap /);
  }
  const o = { jobFile: '/j', logFile: '/l', fetchUrl: 'u', mode: 'update', branch: 'main', dryRun: false };
  assert.equal(renderUpdaterScript({ ...o, infra: null }), renderUpdaterScript(o));
});

for (const mode of ['update', 'rebuild']) {
  test(`infra: ${mode} builds with the override, recreates without it (the recorded list stays), removes the secrets`, () => {
    const r = runMode(mode, { infra: true });
    assert.equal(r.status, 0, r.transcript);
    assert.deepEqual(composeRuns(r), [buildLine(r), upLine(r)]);
    assert.equal(r.step('recreate').status, 'done');
    assert.equal(r.buildSaw, `secret=${INFRA_CANARY.length}\n`, 'the secret file was there during the build');
    assert.equal(r.infraLeft, false);
    noSecret(r);
  });
}

test('infra: the registry bases are pulled by the daemon first, through the configured mirror; a failed pull builds nothing', () => {
  const r = runMode('rebuild', { infra: true, env: { STUB_PULLS: '1' } });
  assert.equal(r.status, 0, r.transcript);
  const calls = r.dockerCalls.split('\n');
  const pulls = calls.filter((c) => c.startsWith('pull -q '));
  assert.ok(pulls.length >= 3 && pulls.every((c) => c.startsWith('pull -q registry.corp.test/docker/')), pulls.join('\n'));
  assert.ok(calls.lastIndexOf(pulls.at(-1)) < calls.indexOf(buildLine(r)));
  const f = runMode('rebuild', { infra: true, env: { STUB_PULLS: 'fail' } });
  assert.equal(f.status, 1);
  assert.deepEqual(composeRuns(f), []);
  assert.equal(f.step('build').status, 'failed');
  assert.equal(f.infraLeft, false);
});

test('infra: a failed build fails the rebuild and removes the secrets; nothing is recreated', () => {
  const r = runMode('rebuild', { infra: true, env: { STUB_BUILD_FAILS: '1' } });
  assert.equal(r.status, 1);
  assert.deepEqual(composeRuns(r), [buildLine(r)]);
  assert.equal(r.infraLeft, false);
  noSecret(r);
});

test('infra: the rollback after a failed update build uses the same inputs, then removes them', () => {
  const r = runMode('update', { infra: true, env: { STUB_BUILD_FAILS: '1' } });
  assert.equal(r.status, 1);
  assert.equal(r.job.phase, 'rolled-back');
  assert.deepEqual(composeRuns(r), [buildLine(r), buildLine(r), upLine(r)]);
  assert.equal(r.buildSaw, `secret=${INFRA_CANARY.length}\n`.repeat(2));
  assert.equal(r.infraLeft, false);
  noSecret(r);
});

test('infra: the rollback after a failed gate uses the same inputs, then removes them', () => {
  const r = runMode('update', { infra: true, env: { STUB_ACCESS: access({ value: 'report' }), STUB_ANON: '200' } });
  assert.equal(r.status, 1);
  assert.deepEqual(composeRuns(r), [buildLine(r), upLine(r), buildLine(r), upLine(r)]);
  assert.equal(r.infraLeft, false);
});

test('infra: inputs that are gone when the script runs refuse the build, never build without them', () => {
  const r = runMode('rebuild', { infra: 'lost' });
  assert.equal(r.status, 1);
  assert.deepEqual(composeRuns(r), []);
  assert.match(r.transcript, /refusing to build without them/);
});

test('infra: a SIGTERM during the build removes the secrets at once (docker stop kills after 10 s)', () => {
  const r = runMode('rebuild', { infra: true, killWhenBuilding: true, env: { STUB_BUILD_HANGS: '1' } });
  assert.equal(r.status, 143);
  assert.equal(r.infraLeft, false);
  assert.ok(r.tookMs < 8_000, `${r.tookMs} ms`);
});

test('the commit that is checked is the one that is installed: a second fetch during the line check changes nothing (real git)', () => {
  const work = mkdtempSync(join(tmpdir(), 'aura-updater-race-'));
  const src = join(work, 'src'), ws = join(work, 'ws');
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8' }).trim();
  mkdirSync(join(src, 'os/release'), { recursive: true });
  for (const f of ['os/release/floor.mjs', 'os/release-verify.mjs', 'os/main-module.mjs']) copyFileSync(new URL(`../../../${f}`, import.meta.url), join(src, f));
  // The line check says yes to what it is given. While it runs, main moves on and Settings fetches (preflight).
  writeFileSync(join(src, 'os/release/lines.mjs'), `import { execFileSync } from 'node:child_process'; import { writeFileSync } from 'node:fs';
const { RACE_SRC, RACE_WS, RACE_TO, RACE_SAW } = process.env;
writeFileSync(RACE_SAW, process.argv[process.argv.indexOf('--to') + 1]);
execFileSync('git', ['-C', RACE_SRC, 'update-ref', 'refs/heads/main', RACE_TO]);
execFileSync('git', ['-C', RACE_WS, 'fetch', '-q', RACE_SRC, 'main']);
console.log('{"ok":true,"notice":null}');\n`);
  const commit = (version) => { writeFileSync(join(src, 'package.json'), JSON.stringify({ version })); git(src, 'add', '-A'); git(src, 'commit', '-qm', version); return git(src, 'rev-parse', 'HEAD'); };
  git(work, 'init', '-q', '-b', 'main', src);
  commit('0.0.72');
  git(work, 'clone', '-q', src, ws);
  const checked = commit('0.1.0-alpha.2'), later = commit('0.1.0-alpha.3');
  git(src, 'checkout', '-q', '--detach'); git(src, 'update-ref', 'refs/heads/main', checked);
  const bin = join(work, 'bin'), jobFile = join(work, 'job.json'), saw = join(work, 'saw');
  stubBin(bin);
  for (const real of ['git', 'stat']) rmSync(join(bin, real));
  writeFileSync(jobFile, JSON.stringify({ id: 'test', phase: 'queued', mode: 'update', branch: 'main', dryRun: true, steps: UPDATE_STEPS.map((s) => ({ ...s, status: 'pending' })), log: [] }));
  writeFileSync(join(work, 'run.sh'), renderUpdaterScript({ jobFile, logFile: join(work, 'job.log'), fetchUrl: src, mode: 'update', branch: 'main', dryRun: true, workDir: ws, composeFiles: [join(ws, 'docker-compose.yml')] }));
  execFileSync('bash', [join(work, 'run.sh')], { stdio: 'ignore', timeout: 60_000, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RACE_SRC: src, RACE_WS: ws, RACE_TO: later, RACE_SAW: saw } });
  const job = JSON.parse(readFileSync(jobFile, 'utf-8'));
  assert.equal(git(ws, 'rev-parse', 'FETCH_HEAD'), later, 'the second fetch did happen');
  assert.equal(readFileSync(saw, 'utf-8'), checked);
  assert.equal(git(ws, 'rev-parse', 'HEAD'), checked, 'installed = checked');
  assert.equal(job.toRev, checked);
  assert.equal(job.phase, 'done');
  rmSync(work, { recursive: true, force: true });
});

test('FETCH_HEAD is read once, right after the fetch: in the script and in the preflight', () => {
  const uses = (text) => text.split('\n').filter((l) => /FETCH_HEAD/.test(l) && !/^\s*(#|\/\/|\*)/.test(l)).map((l) => l.trim());
  const script = renderUpdaterScript({ jobFile: '/j', logFile: '/l', fetchUrl: 'https://example.invalid/x', mode: 'update', branch: 'main', dryRun: true });
  assert.equal(uses(script).length, 1);
  assert.match(uses(script)[0], /^FETCHED=\$\(g rev-parse --verify 'FETCH_HEAD\^\{commit\}'/);
  const src = readFileSync(new URL('../dist/updater/SelfUpdater.js', import.meta.url), 'utf8');
  assert.deepEqual(uses(src.slice(src.indexOf('preflight(branch'), src.indexOf('async prepareBuild'))), ["const to = git('rev-parse', '--verify', 'FETCH_HEAD^{commit}');"]);
});

test('update: a user and token in the remote address reach git, never the job or its log', () => {
  for (const fetchUrl of ['https://owner:tok@CANARY-41@git.example.invalid:8443/x.git', 'https://owner:12/CANARY-41@git.example.invalid:8443/x.git'])
  for (const env of [{}, { STUB_FETCH_FAILS: fetchUrl }]) {
    const r = runMode('update', { fetchUrl, env });
    assert.ok(r.script.includes(fetchUrl), 'the fetch itself uses it');
    assert.match(r.transcript, /fetching main from https:\/\/git\.example\.invalid:8443\/x\.git/);
    assert.equal(r.step('fetch').status, env.STUB_FETCH_FAILS ? 'failed' : 'done');
    if (env.STUB_FETCH_FAILS) assert.match(r.transcript, /unable to access 'https:\/\/git\.example\.invalid:8443/);
    for (const text of [r.transcript, JSON.stringify(r.job)]) assert.doesNotMatch(text, /CANARY-41|owner:/);
  }
});
