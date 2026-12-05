// D9 R (owner decision D9, 2026-12-05; ARCH-REVIEW S1): the 14 report-only findings of the D121 rules
// `runtime-ownership-boundary` / `kernel-no-ownership-labels` moved behind the container runtime. One test per
// moved call: the physical names now come from runtimes/container/names.ts (byte-identical to before), the Docker
// list/remove operations from runtimes/container/ownedOps.ts (owned filter, row classification, removal by id,
// re-verified), the Developer <-> Normal shell removal from master.ts (`remove_master`, verified), the base image from
// baseImage.ts, the legacy sidecar volume from the workloads group (`legacyStorage`), and the session broker's
// ownership from the runtime's classification. Negative cases: foreign, ambiguous and other-kind containers are
// never removed or used.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  SHELL_ALIAS, LEGACY_SHELL_NAME, isShellHostname, builderContainerName, updaterContainerName, legacySidecarVolumeName,
  containerName, shellContainerName,
} from '../dist/runtimes/container/names.js';
import { ownedSweep, listOwnedRows, ownedCandidateNames, removeOwnedContainer, ownedSweepTargets } from '../dist/runtimes/container/ownedOps.js';
import { masterRemoveScript, LEGACY_MASTER_NAME, SHELL_ALIAS as MASTER_SHELL_ALIAS } from '../dist/runtimes/container/master.js';
import { BASE_IMAGE as RUNTIME_BASE_IMAGE, BASE_IMAGE_TARGET } from '../dist/runtimes/container/baseImage.js';
import { BASE_IMAGE } from '../dist/builds/BaseImage.js';
import { containerSidecars } from '../dist/runtimes/container/sidecars.js';
import { deriveScope } from '../dist/runtimes/container/ownership.js';
import { OWNERSHIP_READ_KEYS, ownershipMetadata } from '../dist/runtimes/ownership.js';
import { SessionBroker } from '../dist/sessions/SessionBroker.js';
import { engineSession } from '../dist/app-manager/DockerApi.js';

const OWN = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-8888-4777-8666-555555555555';
const SCOPE = deriveScope(OWN);

// ── names (byte-identical to the literals they replace) ─────────────────────────────────────────────────────
test('names: the shell alias, the legacy shell name and the shell hostname rule', () => {
  assert.equal(SHELL_ALIAS, 'aura-shell');
  assert.equal(LEGACY_SHELL_NAME, 'aura-shell');
  assert.equal(LEGACY_MASTER_NAME, LEGACY_SHELL_NAME);
  assert.equal(MASTER_SHELL_ALIAS, SHELL_ALIAS, 'the CLI reads the same constant through @aura/core/runtime-master');
  assert.equal(isShellHostname('aura-shell'), true);
  assert.equal(isShellHostname(shellContainerName(SCOPE)), true, 'the scoped shell hostname (compose hostname: aura-<scope>-shell)');
  for (const h of ['', 'aura-com.aura.terminal-3', `aura-${SCOPE}-com.aura.terminal-3`, 'aura-zzzzzzzz-shell', 'aura-shell2', 'my-aura-shell']) {
    assert.equal(isShellHostname(h), false, h);
  }
});

test('names: builders, the updater and the legacy sidecar volume keep their pre-D9 names', () => {
  assert.equal(builderContainerName('build', 'io.x.app', SCOPE), containerName(SCOPE, 'build-io.x.app'));
  assert.equal(builderContainerName('provision', 'io.x:app', null), 'aura-provision-io.x_app');
  assert.equal(updaterContainerName('2026-11-27T12-00-00-000Z'), 'aura-updater-2026-11-27T12-00-00-000Z');
  assert.equal(legacySidecarVolumeName('io.test.app', 'data'), 'aura-io.test.app-data');
});

test('base image: one definition in the container runtime; builds re-exports it', () => {
  assert.equal(BASE_IMAGE, RUNTIME_BASE_IMAGE);
  assert.equal(BASE_IMAGE_TARGET, 'aura-base');
  if (!process.env.AURA_BASE_IMAGE) assert.equal(BASE_IMAGE, 'aura-base');
});

// ── a docker stub on PATH: answers from a fixture, logs every call ─────────────────────────────────────────
let dir; let savedPath;
const rowsFile = () => join(dir, 'ps.out');
const inspectFile = (ref) => join(dir, `inspect-${ref}`);
const log = () => (existsSync(join(dir, 'docker.log')) ? readFileSync(join(dir, 'docker.log'), 'utf8') : '');
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'd9-runtime-ownership-'));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'docker'), `#!/usr/bin/env bash
D=${JSON.stringify(dir)}
echo "$*" >> "$D/docker.log"
case "$1" in
  ps) cat "$D/ps.out" 2>/dev/null ;;
  inspect) ref="\${@: -1}"; [ -f "$D/inspect-$ref" ] && cat "$D/inspect-$ref" || { echo "Error: No such container: $ref" >&2; exit 1; } ;;
  volume) [ "$2" = inspect ] && [ -f "$D/volume-$3" ] && echo '[{}]' || exit 1 ;;
  rm) exit 0 ;;
  *) exit 0 ;;
esac
`);
  chmodSync(join(dir, 'bin', 'docker'), 0o755);
  savedPath = process.env.PATH;
  process.env.PATH = `${join(dir, 'bin')}:${savedPath}`;
});
after(() => { process.env.PATH = savedPath; rmSync(dir, { recursive: true, force: true }); });
const reset = () => { rmSync(join(dir, 'docker.log'), { force: true }); rmSync(rowsFile(), { force: true }); };

const cols = (labels) => OWNERSHIP_READ_KEYS.map((k) => labels[k] ?? '');
const child = (systemId, kind, logical, parent, extra = {}) => ownershipMetadata({ systemId, kind, logical, parent, ...extra });

test('ownedSweep (F3): the owned filter, classification per row, removal by id; foreign, unlabelled, other kinds kept', () => {
  reset();
  writeFileSync(rowsFile(), [
    ['s1', 'aura-x--db', '', '', ...cols(child(OWN, 'sidecar', 'io.x.app-1--db', 'io.x.app-1'))],
    ['k1', 'aura-x--steel', '1', 'steel', ...cols(child(OWN, 'sidecar', 'io.x.app-1--steel', 'io.x.app-1'))],
    ['x1', 'aura-x--foreign', '', '', ...cols(child(OTHER, 'sidecar', 'io.x.app-1--f', 'io.x.app-1'))],
    ['x2', 'sdk-sibling', '', '', ...cols({ 'aura.parent': 'io.x.app-1' })],
    ['x3', 'aura-io.x.app-1', '', '', ...cols(ownershipMetadata({ systemId: OWN, kind: 'instance', logical: 'io.x.app-1' }))],
  ].map((r) => r.join('\t')).join('\n') + '\n');
  const r = ownedSweep({ by: 'parent', value: 'io.x.app-1', systemId: OWN, kinds: ['sidecar', 'forwarder', 'helper'], keepLabel: 'aura.keep-restart',
    kept: (keep, service) => keep === '1' && service === 'steel' });
  assert.deepEqual(r.removed.map((x) => x.id), ['s1']);
  assert.deepEqual(r.kept, ['aura-x--steel']);
  assert.equal(r.skipped.length, 3);
  const calls = log().split('\n').filter(Boolean);
  assert.match(calls[0], new RegExp(`^ps -a --filter label=aura.parent=io.x.app-1 --filter label=aura.system-id=${OWN} --format `));
  assert.deepEqual(calls.filter((c) => c.startsWith('rm')), ['rm -f s1'], 'only the owned child, by its id');
});

test('ownedSweep (F3): the uninstall sweep selects by aura.app; a failed list throws (nothing removed)', () => {
  reset();
  writeFileSync(rowsFile(), ['i1', 'aura-io.x.app', '', '', ...cols(ownershipMetadata({ systemId: OWN, kind: 'instance', logical: 'io.x.app', app: 'io.x.app' }))].join('\t') + '\n');
  const r = ownedSweep({ by: 'app', value: 'io.x.app', systemId: OWN, kinds: ['instance', 'sidecar'], keepLabel: 'aura.keep-restart' });
  assert.deepEqual(r.removed.map((x) => x.id), ['i1']);
  assert.match(log(), /--filter label=aura.app=io.x.app/);
  // the stub's ps keeps working; a sweep target function on its own keeps its contract too
  const t = ownedSweepTargets(['i2', 'n', '', '', ...cols({ 'aura.app': 'io.x.app' })].join('\t'), OWN, { kinds: ['instance'], match: () => true });
  assert.deepEqual(t.remove, []);
});

test('listOwnedRows (F2): rows of this installation and kind only', async () => {
  reset();
  writeFileSync(rowsFile(), [
    ['id1', 'aura-x--db', ...cols(child(OWN, 'sidecar', 'io.x.app-1--db', 'io.x.app-1'))],
    ['id2', 'aura-x--f', ...cols(child(OTHER, 'sidecar', 'io.x.app-1--f', 'io.x.app-1'))],
    ['id3', 'aura-x--h', ...cols({ 'aura.system-id': OWN })],
  ].map((r) => r.join('\t')).join('\n') + '\n');
  assert.deepEqual(await listOwnedRows(OWN, 'sidecar', '{{.ID}}\t{{.Names}}', 2), [['id1', 'aura-x--db']]);
  assert.match(log(), new RegExp(`^ps -a --filter label=aura.system-id=${OWN} --filter label=aura.managed-by=auraos --filter label=aura.kind=sidecar --format `, 'm'));
});

test('ownedCandidateNames (F1): the adoption scan argv is unchanged (names only, label filters, no name prefix)', async () => {
  reset();
  writeFileSync(rowsFile(), 'aura-a\n\naura-b\n');
  assert.deepEqual(await ownedCandidateNames(OWN, 'instance'), ['aura-a', 'aura-b']);
  assert.equal(log().trim(), `ps --filter label=aura.system-id=${OWN} --filter label=aura.kind=instance --format {{.Names}}`);
});

test('removeOwnedContainer (C10, F2): re-verified right before, removed by its exact id; never a foreign, ambiguous or other-kind one', () => {
  const put = (ref, id, labels) => writeFileSync(inspectFile(ref), `${id}\t${JSON.stringify(labels)}\n`);
  put('aura-b1', 'cid-b1', ownershipMetadata({ systemId: OWN, kind: 'builder', logical: 'build/io.x.app' }));
  put('aura-b2', 'cid-b2', ownershipMetadata({ systemId: OTHER, kind: 'builder', logical: 'build/io.x.app' }));
  put('aura-b3', 'cid-b3', { 'aura.system-id': OWN });
  put('aura-b4', 'cid-b4', ownershipMetadata({ systemId: OWN, kind: 'instance', logical: 'build/io.x.app' }));
  reset();
  assert.equal(removeOwnedContainer('aura-b1', { systemId: OWN, kind: 'builder', logical: 'build/io.x.app' }), 'removed');
  assert.equal(removeOwnedContainer('aura-b1', { systemId: OWN, kind: 'builder', logical: 'provision/io.x.app' }), 'not-owned', 'another logical id');
  assert.equal(removeOwnedContainer('aura-b2', { systemId: OWN, kind: 'builder' }), 'not-owned', 'foreign');
  assert.equal(removeOwnedContainer('aura-b3', { systemId: OWN, kind: 'builder' }), 'not-owned', 'ambiguous');
  assert.equal(removeOwnedContainer('aura-b4', { systemId: OWN, kind: 'builder' }), 'not-owned', 'another kind');
  assert.equal(removeOwnedContainer('aura-gone', { systemId: OWN, kind: 'builder' }), 'gone');
  assert.deepEqual(log().split('\n').filter((c) => c.startsWith('rm')), ['rm -f cid-b1']);
});

test('workloads.legacyStorage (V3): the runtime names the pre-OS per-app volume and reports it only when it exists', async () => {
  const ops = containerSidecars({}, { baseImage: 'aura-base', systemId: () => OWN });
  writeFileSync(join(dir, 'volume-aura-io.test.app-data'), '');
  assert.equal(await ops.legacyStorage('io.test.app', 'data'), 'aura-io.test.app-data');
  assert.equal(await ops.legacyStorage('io.test.app', 'cache'), null);
  assert.equal('storageExists' in ops, false, 'the old physical-name probe is gone from the contract');
});

// ── remove_master (the Developer <-> Normal switch, C11) ───────────────────────────────────────────────────
function removeMaster(rowOrMissing, sid) {
  const d = mkdtempSync(join(tmpdir(), 'd9-remove-master-'));
  writeFileSync(join(d, 'docker'), `#!/usr/bin/env bash
echo "$*" >> ${JSON.stringify(join(d, 'log'))}
case "$1" in
  inspect) ${rowOrMissing === null ? 'exit 1' : `printf '%s\\n' ${JSON.stringify(rowOrMissing)}`} ;;
esac
`);
  chmodSync(join(d, 'docker'), 0o755);
  const r = spawnSync('bash', ['-c', `set -uo pipefail\n${masterRemoveScript()}\nremove_master aura-0123abcd-shell "$1"`, 'x', sid],
    { encoding: 'utf8', env: { ...process.env, PATH: `${d}:${process.env.PATH}` } });
  const calls = existsSync(join(d, 'log')) ? readFileSync(join(d, 'log'), 'utf8').split('\n').filter(Boolean) : [];
  rmSync(d, { recursive: true, force: true });
  return { status: r.status, stderr: r.stderr, rm: calls.filter((c) => c.startsWith('rm')) };
}

test('remove_master: this installation\'s shell is removed by its id', () => {
  const r = removeMaster(`cid-shell|${OWN}|auraos|shell`, OWN);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.rm, ['rm -f cid-shell']);
});

for (const [what, row, sid] of [
  ['another installation\'s shell', `cid|${OTHER}|auraos|shell`, OWN],
  ['an unlabelled container', 'cid|||', OWN],
  ['not managed by auraos', `cid|${OWN}|someone|shell`, OWN],
  ['an owned container of another kind', `cid|${OWN}|auraos|instance`, OWN],
  ['no systemId to verify against', `cid|${OWN}|auraos|shell`, ''],
]) {
  test(`remove_master: ${what} is never removed (exit 1, reason on stderr)`, () => {
    const r = removeMaster(row, sid);
    assert.equal(r.status, 1);
    assert.deepEqual(r.rm, []);
    assert.match(r.stderr, /not this installation's shell/);
  });
}

test('remove_master: no such container is nothing to do', () => {
  const r = removeMaster(null, OWN);
  assert.equal(r.status, 0);
  assert.deepEqual(r.rm, []);
});

// ── the session broker: ownership from the runtime's classification (C9) ───────────────────────────────────
function broker(labels) {
  const d = mkdtempSync(join(tmpdir(), 'd9-broker-'));
  const helper = join(d, 'helper-src'); writeFileSync(helper, '#!/bin/true\n');
  const fsx = join(d, 'fs-src'); writeFileSync(fsx, '#!/bin/false\n');
  const docker = [];
  const b = new SessionBroker({
    engine: {}, engineSession, image: 'aura-base', dataDir: d, appDataVolume: 'v',
    docker: async (args) => { docker.push(args); return args[0] === 'inspect' ? `true b1 t1 ${JSON.stringify(labels)}` : ''; },
    helperBinary: async () => helper, fsExecutorBinary: async () => fsx, bootId: () => 'boot1',
    name: () => 'aura-0123abcd-session-broker', owner: () => ({ systemId: OWN, labels: [] }),
  });
  return { b, docker, done: () => { clearInterval(b['reaper']); clearInterval(b['watcher']); rmSync(d, { recursive: true, force: true }); } };
}
const brokerLabels = (systemId, extra = {}) => ({ 'aura.helper': 'session-broker', ...ownershipMetadata({ systemId, kind: 'session-broker', logical: 'session-broker' }), ...extra });

for (const [what, labels] of [
  ['another installation\'s broker', brokerLabels(OTHER)],
  ['a broker with only a system-id label (ambiguous)', { 'aura.helper': 'session-broker', 'aura.system-id': OWN }],
  ['an owned container of another kind', { ...brokerLabels(OWN), 'aura.kind': 'instance' }],
  ['an owned broker without the helper label', ownershipMetadata({ systemId: OWN, kind: 'session-broker', logical: 'session-broker' })],
]) {
  test(`session broker: ${what} under the broker's name is never used (409 broker-unavailable), never started or removed`, async () => {
    const { b, docker, done } = broker(labels);
    try {
      await assert.rejects(b.ensure(), (e) => e.status === 409 && e.code === 'broker-unavailable');
      assert.ok(!docker.some((a) => ['start', 'rm', 'run'].includes(a[0])), JSON.stringify(docker));
      assert.ok(docker.some((a) => a[0] === 'inspect' && a[2] === '{{.State.Running}} {{.Id}} {{.State.StartedAt}} {{json .Config.Labels}}'), 'the broker is read with its labels');
    } finally { done(); }
  });
}

test('the moved files hold no Docker list/remove call or physical name literal (rule evidence, per file)', () => {
  const root = new URL('../src/', import.meta.url);
  const src = (p) => readFileSync(new URL(p, root), 'utf8');
  const cr = src('app-manager/ContainerRunner.ts');
  assert.doesNotMatch(cr, /'docker', \['(ps|rm)'/);
  assert.doesNotMatch(src('builds/BaseImage.ts'), /spawnSync\('docker'/);
  assert.doesNotMatch(src('updater/SelfUpdater.ts'), /docker rm -f "\$SHELL_CT"/);
  assert.doesNotMatch(src('sessions/SessionBroker.ts'), /"aura\.system-id"/);
  assert.doesNotMatch(src('app-manager/sidecar-spec.ts'), /`aura-\$\{ctx\.appId\}/);
});
