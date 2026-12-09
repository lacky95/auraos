// D94-DNS-1 (restricted lane 20261208-170826-vm6): a release builder that ends before it saved its job leaves a
// failed job (code builder-start) with its exit code and last lines; the builder saves its job before it reads
// its --infra inputs, so a missing or broken inputs file is a failed job, never a printed job id without one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { builderScript, builderStartFailure, recordBuilderStart, updaterHostBinds } from '../dist/updater/SelfUpdater.js';
import { ROOT } from './release-fixtures.mjs';

const ID = '2026-12-08T18-38-45-400Z';

test('builderScript: output captured from the first line, trap after it, argv quoted', () => {
  const s = builderScript({ jobId: ID, argv: ['node', '/data/releases/r1/os/release/builder.mjs', 'build', '--infra', '/data/aura/infra/run/build-1/inputs.json'], infraDir: '/data/aura/infra/run/build-1' });
  const lines = s.trim().split('\n');
  assert.equal(lines[0], 'set -uo pipefail');
  assert.equal(lines[1], 'mkdir -p /data/aura/release/jobs || exit 70');
  assert.equal(lines[2], `exec >>/data/aura/release/jobs/${ID}.out 2>&1`);
  assert.match(lines[3], /^trap 'rm -rf \/data\/aura\/infra\/run\/build-1' EXIT$/);
  assert.equal(lines[4], 'node /data/releases/r1/os/release/builder.mjs build --infra /data/aura/infra/run/build-1/inputs.json');
  assert.equal(builderScript({ jobId: ID, argv: ['node'], infraDir: null }).includes('trap'), false);
});

test('builderScript: a failure before node (here: the command itself) still lands in <id>.out', () => {
  const d = mkdtempSync(join(tmpdir(), 'bstart-'));
  const s = builderScript({ jobId: ID, argv: ['sh', '-c', 'echo boom-before-save >&2; exit 1'], infraDir: join(d, 'run') }).replaceAll('/data/', `${d}/`);
  mkdirSync(join(d, 'run'));
  const r = spawnSync('bash', ['-c', s]);
  assert.equal(r.status, 1);
  assert.match(readFileSync(join(d, `aura/release/jobs/${ID}.out`), 'utf8'), /boom-before-save/);
  assert.equal(existsSync(join(d, 'run')), false, 'the trap removed the secret dir');
});

test('recordBuilderStart: no job of its own → a failed builder-start job with exit code and last lines', () => {
  const d = mkdtempSync(join(tmpdir(), 'bstart-'));
  const jobs = join(d, 'aura/release/jobs');
  mkdirSync(jobs, { recursive: true });
  writeFileSync(join(jobs, `${ID}.start.log`), 'docker: Error response from daemon: something failed at start\n');
  assert.equal(recordBuilderStart(d, ID, 125), true);
  const j = JSON.parse(readFileSync(join(jobs, `${ID}.json`), 'utf8'));
  assert.equal(j.phase, 'failed');
  assert.equal(j.code, 'builder-start');
  assert.equal(j.exitCode, 125);
  assert.match(j.error, /exit 125.*something failed at start/);
  assert.deepEqual(j.log, ['container: docker: Error response from daemon: something failed at start']);
});

test('recordBuilderStart: a builder that saved its job keeps it (never overwritten)', () => {
  const d = mkdtempSync(join(tmpdir(), 'bstart-'));
  const jobs = join(d, 'aura/release/jobs');
  mkdirSync(jobs, { recursive: true });
  writeFileSync(join(jobs, `${ID}.json`), '{"id":"x","phase":"done"}');
  assert.equal(recordBuilderStart(d, ID, 0), false);
  assert.equal(JSON.parse(readFileSync(join(jobs, `${ID}.json`), 'utf8')).phase, 'done');
});

test('builderStartFailure: no output at all still names the exit code', () => {
  const j = builderStartFailure({ jobId: ID, exitCode: null, out: [], start: [], now: new Date(0) });
  assert.equal(j.error, 'the release builder ended (exit unknown) before it saved its job: no output');
});

test('builder.mjs build --infra <missing file>: the job is saved and failed (infra-inputs), not a crash without one', () => {
  const d = mkdtempSync(join(tmpdir(), 'bstart-'));
  const r = spawnSync(process.execPath, [join(ROOT, 'os/release/builder.mjs'), 'build', '--data-root', d, '--data-volume', 'v',
    '--fetch-from', '/nowhere', '--channel', 'main', '--job', ID, '--infra', join(d, 'missing/inputs.json')], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  const j = JSON.parse(readFileSync(join(d, `aura/release/jobs/${ID}.json`), 'utf8'));
  assert.equal(j.phase, 'failed');
  assert.equal(j.code, 'infra-inputs');
  assert.match(j.error, /infrastructure inputs .*missing\/inputs\.json/);
});

// D94-DNS-1 (restricted lane 20261209-080526-vm6): in the Normal layout the shell's compose files and project directory
// are app-data volume paths (release-ctl.sh ran compose with the volume at /data). Bound as host paths they shadowed
// the volume: /data/aura/release read-only in the builder, `mkdir /data/aura/release/jobs` failed (exit 70).
test('updater host binds: Normal layout (compose paths on the data volume) binds nothing over /data', () => {
  const args = updaterHostBinds('/data/releases/r1', ['/data/releases/r1/docker-compose.release.yml', '/data/aura/release/compose.infra.yml']);
  assert.deepEqual(args, []);
  assert.deepEqual(updaterHostBinds('/data', ['/data/docker-compose.yml']), []);
});

test('updater host binds: Developer layout keeps the checkout rw and outside compose dirs ro at their host paths', () => {
  assert.deepEqual(updaterHostBinds('/srv/auraos-test', ['/srv/auraos-test/docker-compose.yml', '/srv/auraos-test/docker-compose.override.yml']),
    ['-v', '/srv/auraos-test:/srv/auraos-test']);
  assert.deepEqual(updaterHostBinds('/srv/a', ['/srv/a/docker-compose.yml', '/etc/aura/compose.infra.yml', '/etc/aura/x.yml']),
    ['-v', '/srv/a:/srv/a', '-v', '/etc/aura:/etc/aura:ro']);
  // only the volume's own prefix: a sibling like /database is a host path
  assert.deepEqual(updaterHostBinds('/database/aura', ['/database/aura/docker-compose.yml']), ['-v', '/database/aura:/database/aura']);
});
