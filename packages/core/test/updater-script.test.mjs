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
import { composeConfigFiles, renderUpdaterScript, UPDATE_STEPS } from '../dist/index.js';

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
case "$*" in
  *"exec aura-shell aura admin security"*) printf %s "$STUB_ACCESS" ;;
  *"{{.HostConfig.Memory}}"*)      if [ -f /tmp/rebuilt ] && [ ! -f /tmp/updated ]; then echo "\${STUB_LIMITS_AFTER:-$STUB_LIMITS}"; else echo "$STUB_LIMITS"; fi ;;
  update*)                         echo "$*" >> /tmp/limits-updates; [ -n "\${STUB_UPDATE_FAILS:-}" ] && exit 1; touch /tmp/updated ;;
  *"com.docker.compose.project.config_files"*) printf %s "\${STUB_LABEL:-}" ;;
  *PortBindings*)                  printf '%s\n' "\${STUB_BINDINGS:-3000/tcp||3000}" ;;
  *Config.Env*)                    printf '%s\n' "\${STUB_ENV:-AURA_USE_PROOT=true}" ;;
  *"inspect -f {{.Id}}"*)          [ -f /tmp/rebuilt ] && echo newidnewidnewid || echo oldidoldidoldid ;;
  *"inspect -f {{.State.Running}}"*) echo true ;;
  *"inspect -f {{.State.StartedAt}}"*) [ -f /tmp/restarted ] && echo 2026-01-01T00:00:01Z || echo 2026-01-01T00:00:00Z ;;
  *"compose version"*)             echo 2.40.3 ;;
  *"compose"*up*)                  touch /tmp/rebuilt; [ -n "\${STUB_ARGS:-}" ] && echo "$*" >> "$STUB_ARGS"; echo "Container aura-shell Recreated" ;;
  *restart*)                       touch /tmp/restarted; echo aura-shell ;;
  *logs*)                          echo "some build output" ;;
  *)                               echo "docker $*" ;;
esac`);
  write('git', `
case "$*" in
  *"rev-parse --git-dir"*)     echo .git ;;
  *"status --porcelain"*)      : ;;                       # clean tree
  *"rev-parse --abbrev-ref"*)  echo main ;;
  *"rev-parse HEAD"*)          [ -f /tmp/rebased ] && echo bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb || echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ;;
  *"rev-parse FETCH_HEAD"*)    echo bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb ;;
  *fetch*)                     : ;;
  *"rev-list --count"*)        echo "\${STUB_AHEAD:-0}" ;;
  *"merge --ff-only"*)         touch /tmp/rebased ;;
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

function runMode(mode, { dryRun = false, env = {}, files = ['docker-compose.yml', 'docker-compose.override.yml'], missing = [], devEnv = null } = {}) {
  const work = mkdtempSync(join(tmpdir(), 'aura-updater-'));
  // D117.6/D117.7: a checkout with os/developer-env.sh (devEnv: the .env it starts with, '' = none).
  if (devEnv !== null) {
    mkdirSync(join(work, 'os'));
    copyFileSync(new URL('../../../os/developer-env.sh', import.meta.url), join(work, 'os/developer-env.sh'));
    if (devEnv) writeFileSync(join(work, '.env'), devEnv);
  }
  const composeFiles = files.map((f) => join(work, f));
  for (const f of composeFiles) if (!missing.some((m) => f.endsWith(m))) writeFileSync(f, 'services: {}\n');
  const argsFile = join(work, 'compose-args');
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

  const script = renderUpdaterScript({
    jobFile, logFile, fetchUrl: 'https://example.invalid/repo.git', mode, branch: 'main', dryRun, composeFiles,
    ...(devEnv !== null ? { workDir: work } : {}),
  });
  const scriptFile = join(work, 'run.sh');
  writeFileSync(scriptFile, script);

  // Syntax first: a truncated template fails here with a clear message.
  execFileSync('bash', ['-n', scriptFile], { stdio: ['ignore', 'pipe', 'pipe'] });

  for (const f of ['/tmp/rebuilt', '/tmp/restarted', '/tmp/rebased', '/tmp/updated', '/tmp/limits-updates']) rmSync(f, { force: true });
  const bin = stubBin(join(work, 'bin'));
  let status = 0;
  try {
    execFileSync('bash', [scriptFile], {
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000,
      env: { ...process.env, STUB_LABEL: composeFiles.join(','), STUB_ARGS: argsFile, STUB_ACCESS: access({}), STUB_LIMITS: '10737418240 10737418240 0 0', ...env, PATH: `${bin}:${process.env.PATH}` },
    });
  } catch (err) {
    status = err.status ?? 1;
  }
  const job = JSON.parse(readFileSync(jobFile, 'utf-8'));
  let composeArgs = '';
  try { composeArgs = readFileSync(argsFile, 'utf-8'); } catch { /* compose never ran */ }
  let limitUpdates = '';
  try { limitUpdates = readFileSync('/tmp/limits-updates', 'utf-8'); } catch { /* none */ }
  const dotEnv = existsSync(join(work, '.env')) ? readFileSync(join(work, '.env'), 'utf-8') : null;
  rmSync(work, { recursive: true, force: true });
  return { status, job, composeFiles, composeArgs, limitUpdates, dotEnv, step: (k) => job.steps.find((s) => s.key === k) };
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
