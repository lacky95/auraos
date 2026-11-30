// D121 runtime resource ownership (PLAN §4.1): the vocabulary, the scope, the container resolver's
// classification over a fake daemon, the GC and adopt plans, the duplicate-identity guard, the
// reidentify preview/refusal (D-8) and the D105 refusal codes. No Docker: a recording CLI.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OWNERSHIP_KEYS, RUNTIME_RESOURCE_KINDS, KIND_FIELDS, ownershipMetadata, parseOwnershipMetadata, classifyOwnership, OwnershipMetadataError,
  CATEGORY_OF_CODE, RuntimeOwnershipError, runtimeRefusal, runtimeErrorBody,
} from '../dist/index.js';
import {
  deriveScope, SCOPE_ALGORITHM, physicalNameProblem, hostnameOf, physicalName, legacyName, physical, composeProject,
  createContainerResolver, dockerOwnershipEngine, READ_ONLY_DOCKER_VERBS, selfContainerId, isAuraShaped,
  reidentifyPreview, reidentifyDecision, reidentifyRuntimeCheck, readRuntimeOwnerRecord,
} from '../dist/runtimes/container/ownership.js';
import { OWN, OTHER, SELF, daemon, recordingDocker } from './ari-conformance/ownership-fixture.mjs';
import * as names from '../dist/runtimes/container/names.js';

const resolverOn = (d, opts = {}) => {
  const r = recordingDocker(d);
  return { rec: r, res: createContainerResolver({ systemId: OWN, engine: dockerOwnershipEngine(r.cli), self: SELF, ...opts }) };
};
const assertReadOnly = (calls) => {
  for (const argv of calls) {
    assert.ok(READ_ONLY_DOCKER_VERBS.some((v) => v.every((w, i) => argv[i] === w)), `read-only verb: ${argv.join(' ')}`);
  }
};

// ── Vocabulary (O1) ─────────────────────────────────────────────────────────

test('D121 vocabulary: generate/parse round trip for every kind; owned when verified', () => {
  for (const kind of RUNTIME_RESOURCE_KINDS) {
    const input = { systemId: OWN, kind, logical: `l-${kind}` };
    for (const f of KIND_FIELDS[kind].required) input[f] = 'io.x.app-1';
    const meta = ownershipMetadata(input);
    assert.equal(meta[OWNERSHIP_KEYS.systemId], OWN, 'the FULL systemId');
    const p = parseOwnershipMetadata(meta);
    assert.deepEqual(p.problems, [], kind);
    assert.equal(p.kind, kind);
    assert.deepEqual(classifyOwnership(meta, OWN), { class: 'owned', reason: 'verified', systemId: OWN });
  }
});

test('D121 vocabulary: generation refuses what a reader would call ambiguous', () => {
  assert.throws(() => ownershipMetadata({ systemId: 'abc', kind: 'instance', logical: 'x' }), OwnershipMetadataError);
  assert.throws(() => ownershipMetadata({ systemId: OWN, kind: 'nope', logical: 'x' }), OwnershipMetadataError);
  assert.throws(() => ownershipMetadata({ systemId: OWN, kind: 'sidecar', logical: 'i--db' }), /needs aura.parent/);
  assert.throws(() => ownershipMetadata({ systemId: OWN, kind: 'shell', logical: 'shell', user: 'default' }), /takes no aura.owner/);
  assert.throws(() => ownershipMetadata({ systemId: OWN, kind: 'instance', logical: 'has space' }), OwnershipMetadataError);
});

test('D121 classification: missing/invalid/incomplete → ambiguous; another systemId → foreign; claims (D-5, D-4)', () => {
  const good = ownershipMetadata({ systemId: OWN, kind: 'sidecar', logical: 'i--db', parent: 'i' });
  assert.equal(classifyOwnership({}, OWN).reason, 'unlabelled');
  assert.equal(classifyOwnership({ ...good, [OWNERSHIP_KEYS.systemId]: 'OWN' }, OWN).reason, 'invalid-system-id');
  const noParent = { ...good }; delete noParent['aura.parent'];
  assert.deepEqual([classifyOwnership(noParent, OWN).class, classifyOwnership(noParent, OWN).reason], ['ambiguous', 'incomplete']);
  assert.equal(classifyOwnership({ ...good, 'aura.contract': '99' }, OWN).reason, 'unsupported-contract');
  assert.equal(classifyOwnership({ ...good, 'aura.managed-by': 'someone' }, OWN).reason, 'not-managed');
  assert.deepEqual(classifyOwnership({ ...good, [OWNERSHIP_KEYS.systemId]: OTHER }, OWN), { class: 'foreign', reason: 'other-system', systemId: OTHER });
  // Another installation's half-labelled resource is still foreign (never ours), never adopted.
  assert.equal(classifyOwnership({ [OWNERSHIP_KEYS.systemId]: OTHER }, OWN).class, 'foreign');
  assert.equal(classifyOwnership(good, OWN, { expectKind: 'instance' }).reason, 'kind-mismatch');
  // The approved claim makes an unlabelled resource owned; a contradicting label makes it ambiguous.
  assert.deepEqual(classifyOwnership({}, OWN, { claimed: true }), { class: 'owned', reason: 'claimed' });
  assert.equal(classifyOwnership({ ...good, [OWNERSHIP_KEYS.systemId]: OTHER }, OWN, { claimed: true }).reason, 'claim-conflict');
  // `aura.parent` and `aura.owner` keep their existing meanings (associations, not ownership).
  const p = parseOwnershipMetadata({ ...good, 'aura.owner': 'default' });
  assert.equal(p.parent, 'i');
  assert.equal(p.user, 'default');
  assert.throws(() => classifyOwnership(good, 'not-a-uuid'), OwnershipMetadataError);
});

// ── Scope and names (O1, D-3) ───────────────────────────────────────────────

test('D121 scope (OQ-3): sha256("aura-scope/1:" + systemId), first 8 lowercase hex; fixed test vectors; never from a name', () => {
  assert.equal(SCOPE_ALGORITHM, 'aura-scope/1');
  // Test vectors (cross-checked with `printf 'aura-scope/1:<id>' | sha256sum`): a change of algorithm is a new version.
  assert.equal(deriveScope('11111111-2222-4333-8444-555555555555'), '6cd3d3e7');
  assert.equal(deriveScope('99999999-8888-4777-8666-555555555555'), '06cc0b3e');
  assert.equal(deriveScope('00000000-0000-4000-8000-000000000000'), '1ed9012b');
  assert.equal(deriveScope(OWN), deriveScope(OWN));
  assert.throws(() => deriveScope('aura-shell'));
  assert.throws(() => deriveScope('ab3be32e-0000-4000-8000-00000000000A'), 'only the canonical (lower-case) systemId');
});

test('D121 physical names are validated against Docker and DNS limits (OQ-3)', () => {
  assert.equal(physicalNameProblem('instance', 'aura-6cd3d3e7-io.x.app-1'), null);
  assert.match(physicalNameProblem('instance', '-bad'), /not a valid Docker object name/);
  assert.match(physicalNameProblem('image', 'aura-6cd3d3e7-Shell'), /image repository/);
  assert.throws(() => physicalName('instance', 'x', 'nothex!!'), /physical scope/);
  assert.equal(physicalName('image', 'App-io.X', deriveScope(OWN)), `aura-${deriveScope(OWN)}-app-io.x`);
});

test('D121 collision before create (OQ-3): a name held by another or unverifiable resource fails closed', () => {
  const s = deriveScope(OWN);
  const d = daemon();
  d.containers.push({ Id: 'c1'.repeat(32), Name: `/aura-${s}-io.x.app-9`, Config: { Labels: {} }, State: { Status: 'exited' }, Mounts: [], NetworkSettings: { Networks: {} } });
  const { res } = resolverOn(d);
  assert.throws(() => res.assertCreatable({ kind: 'instance', logical: 'io.x.app-9' }),
    (e) => e.code === 'runtime-ownership-collision' && e.resource.name === `aura-${s}-io.x.app-9` && runtimeRefusal(e).category === 'conflict');
  assert.equal(res.assertCreatable({ kind: 'instance', logical: 'io.x.app-8' }).name, `aura-${s}-io.x.app-8`);
  // The adopt plan refuses while the scope collides.
  const p = res.adoptPreview({ refs: [`container:${'8'.repeat(64)}`], evidence: { instanceIds: ['io.legacy.app-1'] } });
  assert.equal(p.items[0].refusal.code, 'runtime-ownership-collision');
});

test('D121 physical names: aura-<scope>-<logical> per kind; hostnames ≤ 63 and stable; legacy names for the claim mapping', () => {
  const s = deriveScope(OWN);
  assert.equal(physicalName('shell', 'shell', s), `aura-${s}-shell`);
  assert.equal(physicalName('instance', 'io.x.app:1', s), `aura-${s}-io.x.app_1`);
  assert.equal(physicalName('network', 'net', s), `aura-${s}-net`);
  assert.equal(physicalName('network', 'term/default', s), `aura-${s}-term-default`);
  assert.equal(physicalName('network', 'inst/io.x.app-1', s), `aura-${s}-inst-io.x.app-1`);
  assert.equal(physicalName('session-broker', 'broker', s), `aura-${s}-session-broker`);
  assert.equal(composeProject(s), `aura-${s}`);
  const long = physicalName('sidecar', `io.example.with-a-very-long-application-id-1--${'x'.repeat(40)}`, s);
  assert.ok(long.length > 63, 'a long container name is valid for Docker; its hostname is hashed');
  const h = hostnameOf(long);
  assert.ok(h.length <= 63);
  assert.equal(h, hostnameOf(long));
  assert.notEqual(hostnameOf(`${long}y`), h);
  assert.equal(hostnameOf('aura-short'), 'aura-short');
  assert.equal(legacyName('instance', 'io.x.app-1'), 'aura-io.x.app-1');
  assert.equal(legacyName('sidecar', 'io.x.app-1--db'), 'aura-io.x.app-1--db');
  assert.equal(legacyName('network', 'term/default'), 'aura-term-default');
  assert.equal(legacyName('shell', 'shell'), 'aura-shell');
  // D121 O6: the runtime's own names (names.ts, a leaf) are the resolver's: scoped containers, legacy names = aliases.
  for (const id of ['io.x.app-1', 'a:b/c']) {
    assert.equal(names.containerName(s, id), physicalName('instance', id, s));
    assert.equal(names.instanceAlias(id), legacyName('instance', id));
  }
  assert.equal(names.sidecarContainerName(s, 'io.x.app-1', 'db'), physicalName('sidecar', 'io.x.app-1--db', s));
  assert.equal(names.sidecarAlias('io.x.app-1', 'db'), legacyName('sidecar', 'io.x.app-1--db'));
  const p = physical({ systemId: OWN, kind: 'instance', logical: 'io.x.app-1', user: 'default' }, s);
  assert.equal(p.labels['aura.owner'], 'default');
  assert.equal(classifyOwnership(p.labels, OWN).class, 'owned');
});

// ── Classify / listOwned / inspectOwned (O1, O2) ────────────────────────────

test('D121 resolver: discovers Aura-shaped resources only, classifies each, lists only owned; engine use is read-only', () => {
  const { rec, res } = resolverOn(daemon());
  const found = res.discover();
  const by = (name) => found.find((r) => r.name === name);
  assert.equal(by('postgres'), undefined, 'unrelated resources are not discovered');
  assert.equal(by('pgdata'), undefined);
  assert.equal(by('aura-io.x.app-1').class, 'owned');
  assert.equal(by('aura-9f9f9f9f-io.x.app-2').class, 'foreign');
  assert.equal(by('aura-io.legacy.app-1').class, 'ambiguous');
  assert.equal(by('aura-io.legacy.app-1').kindKnown, false, 'a guessed kind is marked as a guess');
  assert.equal(by('aura-io.half.app-1').reason, 'incomplete');
  assert.equal(by('aura_aura-app-data').class, 'ambiguous');
  for (const r of res.listOwned()) assert.equal(r.class, 'owned');
  assert.deepEqual(res.listOwned('sidecar').map((r) => r.name).sort(), ['aura-io.x.app-1--db', 'aura-io.x.app-2--db']);
  assert.equal(res.inspectOwned(`container:${'1'.repeat(64)}`)?.name, 'aura-io.x.app-1');
  assert.equal(res.inspectOwned(`container:${'7'.repeat(64)}`), null, 'a foreign resource never passes the pre-removal check');
  assert.equal(res.inspectOwned(`container:${'8'.repeat(64)}`), null, 'nor an ambiguous one');
  assert.equal(res.inspectOwned('bogus'), null);
  const r = res.report();
  assert.equal(r.counts.owned + r.counts.foreign + r.counts.ambiguous, r.resources.length);
  assert.equal(r.guard.state, 'ok');
  assertReadOnly(rec.calls);
});

test('D121 resolver: never ownership by prefix; a scope collision is reported (runtime-ownership-collision)', () => {
  const d = daemon();
  const s = deriveScope(OWN);
  d.containers.push({ Id: 'c0'.repeat(32), Name: `/aura-${s}-io.x.app-1`, Config: { Labels: {} }, State: { Status: 'exited' }, Mounts: [], NetworkSettings: { Networks: {} } });
  d.networks.push({ Id: 'nx', Name: `aura-${s}-net`, Labels: { 'aura.system-id': OTHER, 'aura.managed-by': 'auraos', 'aura.kind': 'network', 'aura.logical': 'net', 'aura.contract': '1' }, Containers: {} });
  const { res } = resolverOn(d);
  const found = res.discover();
  assert.equal(found.find((r) => r.name === `aura-${s}-io.x.app-1`).class, 'ambiguous', 'the own prefix is no proof');
  const col = res.collisions(found).map((c) => c.resource.name).sort();
  assert.deepEqual(col, [`aura-${s}-io.x.app-1`, `aura-${s}-net`]);
});

test('D121 guard: duplicate identity (another live shell of this systemId) and a conflicting unlabelled Aura (D-7)', () => {
  const dup = resolverOn(daemon({ duplicate: true })).res.guard();
  assert.equal(dup.state, 'duplicate-identity');
  assert.deepEqual(dup.conflicts.map((c) => c.name), ['aura-1a2b3c4d-shell-copy']);
  // A legacy daemon: our own unlabelled shell is self, nothing conflicts.
  assert.equal(resolverOn(daemon({ legacyOnly: true })).res.guard().state, 'ok');
  // The same daemon seen from another container: the unlabelled shell is another installation's.
  assert.equal(resolverOn(daemon({ legacyOnly: true }), { self: 'f'.repeat(64) }).res.guard().state, 'conflicting-installation');
  // Self unknown: a single legacy shell is reported, not a conflict; flagged.
  const unknown = resolverOn(daemon({ legacyOnly: true }), { self: null }).res.guard();
  assert.equal(unknown.state, 'ok');
  assert.equal(unknown.selfUnknown, true);
});

// ── GC plan (D-10) and adopt preview (D-6, D-4) ─────────────────────────────

test('D121 gc plan: exited unreferenced owned workloads and unused instance networks; required, active, volumes, foreign kept', () => {
  const { rec, res } = resolverOn(daemon());
  const plan = res.gcPlan({ instanceIds: ['io.x.app-1', 'io.x.app-3'] });
  assert.deepEqual(plan.items.map((i) => i.name).sort(), ['aura-1a2b3c4d-inst-io.x.app-2', 'aura-io.x.app-2', 'aura-io.x.app-2--db']);
  const kept = Object.fromEntries(plan.protected.map((i) => [i.name, i.reason]));
  assert.equal(kept['aura-io.x.app-3'], 'required-instance');
  assert.equal(kept['aura-io.x.app-1'], 'active');
  assert.equal(kept['aura-1a2b3c4d-app-data'], 'persistent-data');
  assert.equal(kept['aura-1a2b3c4d-term-default'], 'user-network');
  assert.equal(kept['aura-1a2b3c4d-shell'], 'infrastructure');
  assert.ok(!plan.items.some((i) => i.name.startsWith('aura-9f9f9f9f')), 'the other installation\'s same app id is never collected');
  assert.deepEqual(plan.skipped, { foreign: 5, ambiguous: 3 });
  assertReadOnly(rec.calls);
});

test('D121 adopt preview (--legacy): evidence from persisted state, refusals without it; single-installation proof', () => {
  const { res } = resolverOn(daemon({ legacyOnly: true }));
  const plan = res.adoptPreview({ legacy: true, evidence: { instanceIds: ['io.x.app-1'], userIds: ['default'] } });
  const it = Object.fromEntries(plan.items.map((i) => [i.name, i]));
  assert.deepEqual(it['aura-shell'].evidence, ['own-shell']);
  assert.deepEqual(it['aura-io.x.app-1'].evidence, ['instance-record:io.x.app-1']);
  assert.ok(it['aura-io.x.app-1--db'].evidence.includes('parent-instance:io.x.app-1'));
  assert.ok(it['aura-io.x.app-1--db'].dependencies.includes(`container:${'b'.repeat(64)}`));
  assert.deepEqual(it['aura-term-default'].evidence.sort(), ['joined-by-own-shell', 'terminal-network:default']);
  assert.deepEqual(it['aura_aura-app-data'].evidence, ['mounted-by-own-shell']);
  assert.equal(it['aura_aura-app-data'].change, 'record', 'volumes cannot be relabelled: recorded');
  assert.equal(it['aura-io.x.app-1'].change, 'recreate');
  assert.equal(it['aura-io.gone.app-9'].refusal.code, 'no-evidence');
  assert.equal(plan.adoptable, plan.items.length - 1);
  // Seen from another container (two Auras on the daemon), the claim is refused as a whole.
  const other = resolverOn(daemon({ legacyOnly: true }), { self: 'f'.repeat(64) }).res.adoptPreview({ legacy: true, evidence: { instanceIds: ['io.x.app-1'] } });
  assert.equal(other.guard, 'conflicting-installation');
  assert.equal(other.adoptable, 0);
  // The plan id binds the exact state: a changed resource changes it.
  const d = daemon({ legacyOnly: true });
  const before = resolverOn(d).res.adoptPreview({ legacy: true, evidence: { instanceIds: ['io.x.app-1'] } }).planId;
  d.containers[1].State.Status = 'exited';
  assert.notEqual(resolverOn(d).res.adoptPreview({ legacy: true, evidence: { instanceIds: ['io.x.app-1'] } }).planId, before);
});

test('D121 adopt preview: an active foreign owner is refused, an inactive one needs release first', () => {
  const d = daemon();
  const { res } = resolverOn(d);
  const p = res.adoptPreview({ refs: [`container:${'7'.repeat(64)}`] });
  assert.equal(p.items[0].refusal.code, 'runtime-adopt-active-owner');
  d.containers.find((c) => c.Id === '6'.repeat(64)).State.Status = 'exited';
  assert.equal(resolverOn(d).res.adoptPreview({ refs: [`container:${'7'.repeat(64)}`] }).items[0].refusal.code, 'needs-release');
  assert.equal(res.adoptPreview({ refs: [`container:${'1'.repeat(64)}`] }).items[0].change, 'none');
});

// ── Reidentify preview and refusal (O8, D-8) ────────────────────────────────

const RECORD = { v: 1, systemId: OWN, shellContainerId: SELF };

test('D121 reidentify: the original with running resources is refused; --orphan-runtime needs the plan and fresh auth', () => {
  const p = reidentifyPreview({ systemId: OWN, engine: dockerOwnershipEngine(recordingDocker(daemon()).cli), self: SELF, record: RECORD });
  assert.equal(p.verdict, 'original');
  assert.ok(p.resources.length > 0 && p.resources.every((r) => r.class === 'owned'));
  const no = reidentifyDecision(p);
  assert.equal(no.allowed, false);
  assert.equal(no.code, 'runtime-reidentify-would-orphan');
  assert.match(no.hint, new RegExp(p.planId));
  assert.equal(reidentifyDecision(p, { orphanRuntime: true, approvedPlanId: p.planId }).allowed, false, 'no fresh auth');
  assert.equal(reidentifyDecision(p, { orphanRuntime: true, freshAuth: true, approvedPlanId: 'other' }).allowed, false, 'another plan');
  assert.equal(reidentifyDecision(p, { orphanRuntime: true, freshAuth: true, approvedPlanId: p.planId }).allowed, true);
});

test('D121 reidentify: stopped containers and volumes only still refuse; a copy is allowed; indistinguishable fails closed', () => {
  const d = daemon();
  for (const c of d.containers) c.State.Status = 'exited';
  const stopped = reidentifyPreview({ systemId: OWN, engine: dockerOwnershipEngine(recordingDocker(d).cli), self: SELF, record: RECORD });
  assert.equal(reidentifyDecision(stopped).allowed, false, 'stopped resources count');
  const volOnly = daemon(); volOnly.containers = volOnly.containers.filter((c) => c.Id === SELF); volOnly.networks = [];
  volOnly.containers[0].Config.Labels = {};
  const v = reidentifyPreview({ systemId: OWN, engine: dockerOwnershipEngine(recordingDocker(volOnly).cli), self: SELF, record: RECORD });
  assert.ok(v.resources.some((r) => r.kind === 'volume'));
  assert.equal(reidentifyDecision(v).allowed, false, 'volumes only count');
  // A copy on the same daemon: the recorded shell is another container with another data volume.
  const copySelf = 'b'.repeat(64);
  const dc = daemon();
  dc.containers.push({ Id: copySelf, Name: '/aura-copy-shell', Config: { Labels: {} }, State: { Status: 'running' },
    Mounts: [{ Type: 'volume', Name: 'copy_aura-app-data', Destination: '/data' }], NetworkSettings: { Networks: {} } });
  const copy = reidentifyPreview({ systemId: OWN, engine: dockerOwnershipEngine(recordingDocker(dc).cli), self: copySelf, record: RECORD });
  assert.equal(copy.verdict, 'copy');
  assert.equal(reidentifyDecision(copy).allowed, true, 'a copy is never blocked by the original\'s resources');
  // A copy on another daemon: nothing of the systemId there.
  const empty = { containers: [], networks: [], volumes: [], images: [] };
  assert.equal(reidentifyPreview({ systemId: OWN, engine: dockerOwnershipEngine(recordingDocker(empty).cli), self: null, record: null }).verdict, 'no-resources');
  // No record: original and copy cannot be told apart.
  const ind = reidentifyPreview({ systemId: OWN, engine: dockerOwnershipEngine(recordingDocker(daemon()).cli), self: SELF, record: null });
  assert.equal(ind.verdict, 'indistinguishable');
  assert.equal(reidentifyDecision(ind).allowed, false);
  // Legacy, unlabelled resources are listed but never block (they are not verifiably this installation's).
  const legacy = reidentifyPreview({ systemId: OWN, engine: dockerOwnershipEngine(recordingDocker(daemon({ legacyOnly: true })).cli), self: SELF, record: null });
  assert.equal(legacy.verdict, 'no-resources');
  assert.ok(legacy.unlabelled > 0);
});

test('D121 runtime owner record: strict parse', () => {
  const files = { '/d/aura/runtime/owner.json': JSON.stringify(RECORD) };
  assert.deepEqual(readRuntimeOwnerRecord('/d', (f) => files[f]), RECORD);
  assert.equal(readRuntimeOwnerRecord('/d', () => '{"v":1,"systemId":"x","shellContainerId":"zz"}'), null);
  assert.equal(readRuntimeOwnerRecord('/d', () => { throw new Error('ENOENT'); }), null);
});

// ── D105 codes ──────────────────────────────────────────────────────────────

test('D121 refusal codes: categories, the named resource in details', () => {
  assert.equal(CATEGORY_OF_CODE['runtime-duplicate-identity'], 'runtime-unavailable');
  for (const c of ['runtime-ownership-foreign', 'runtime-ownership-ambiguous', 'runtime-ownership-collision', 'runtime-reidentify-would-orphan', 'runtime-adopt-active-owner']) {
    assert.equal(CATEGORY_OF_CODE[c], 'conflict', c);
  }
  const resource = { ref: 'container:abc', name: 'aura-x', kind: 'instance', class: 'foreign', reason: 'other-system', systemId: OTHER };
  const e = new RuntimeOwnershipError('runtime-ownership-collision', 'container', 'the name aura-x is held by another installation', 'aura runtime ownership', resource);
  const r = runtimeRefusal(e);
  assert.equal(r.code, 'runtime-ownership-collision');
  assert.equal(r.category, 'conflict');
  const body = runtimeErrorBody(r);
  assert.equal(body.error, 'runtime-ownership-collision');
  assert.equal(body.hint, 'aura runtime ownership');
  assert.deepEqual(body.details.resource, resource);
});

test('D121 helpers: self container id from mountinfo; discovery shape', () => {
  assert.equal(selfContainerId(() => `1 2 0:1 /var/lib/docker/containers/${SELF}/hostname /etc/hostname rw`), SELF);
  assert.equal(selfContainerId(() => 'nothing'), null);
  assert.equal(isAuraShaped({ type: 'image', id: 'x', name: 'aura-base', labels: {} }), false, 'shared base images are no installation resource');
  assert.equal(isAuraShaped({ type: 'volume', id: 'v', name: 'myproj_aura-app-data', labels: {} }), true);
});

test('D121 reidentify host check: no identity → nothing to check; an unreachable runtime fails closed (owner decision: no evidence of nothing owned)', () => {
  const sys = JSON.stringify({ v: 1, systemId: OWN, publicKey: 'k' });
  const dead = { list: () => { throw new Error('docker: not found'); }, inspect: () => null };
  assert.equal(reidentifyRuntimeCheck('/d', { engine: dead, self: null, read: () => { throw new Error('ENOENT'); } }), null);
  for (const record of [null, RECORD]) {
    const p = reidentifyRuntimeCheck('/d', { engine: dead, self: null, read: (f) => { if (f.endsWith('system.json')) return sys; if (record) return JSON.stringify(record); throw new Error('ENOENT'); } });
    assert.equal(p.verdict, 'runtime-unreachable');
    const d = reidentifyDecision(p);
    assert.equal(d.allowed, false, 'never allowed without seeing the runtime');
    assert.equal(d.code, 'runtime-reidentify-would-orphan');
    assert.equal(reidentifyDecision(p, { orphanRuntime: true, freshAuth: false, approvedPlanId: p.planId }).allowed, false);
  }
  const live = reidentifyRuntimeCheck('/d', { engine: dockerOwnershipEngine(recordingDocker(daemon()).cli), self: SELF, read: (f) => (f.endsWith('system.json') ? sys : JSON.stringify(RECORD)) });
  assert.equal(live.verdict, 'original');
});

test('D121 semantics: system ownership, user ownership, lifecycle parent and app association never conflate (owner decision)', () => {
  const base = ownershipMetadata({ systemId: OWN, kind: 'sidecar', logical: 'i--db', parent: 'i', user: 'alice', app: 'io.x' });
  // The class depends on aura.system-id (and its completeness) only: user, parent (once present) and app never change it.
  for (const [k, v] of [['aura.owner', 'mallory'], ['aura.parent', 'other-instance'], ['aura.app', 'io.evil'], ['aura.app-installation', 'inst-9']]) {
    assert.deepEqual(classifyOwnership({ ...base, [k]: v }, OWN), classifyOwnership(base, OWN), `${k} is no system ownership`);
  }
  // A user or a parent of this installation never makes an unlabelled resource owned.
  assert.equal(classifyOwnership({ 'aura.owner': 'default', 'aura.parent': 'io.x.app-1', 'aura.app': 'io.x' }, OWN).class, 'ambiguous');
  // Another installation's resource stays foreign whatever user or parent it names.
  assert.equal(classifyOwnership({ ...base, 'aura.system-id': OTHER, 'aura.owner': 'default' }, OWN).class, 'foreign');
  // User ownership is never required by any kind; the lifecycle parent only by sidecar and forwarder.
  for (const kind of RUNTIME_RESOURCE_KINDS) {
    assert.ok(!KIND_FIELDS[kind].required.includes('user'), `${kind}: user ownership is never required`);
    assert.equal(KIND_FIELDS[kind].required.includes('parent'), ['sidecar', 'forwarder'].includes(kind), kind);
  }
  for (const kind of ['shell', 'instance', 'session-broker', 'builder', 'updater']) {
    assert.throws(() => ownershipMetadata({ systemId: OWN, kind, logical: 'x', parent: 'i' }), /takes no aura.parent/, kind);
  }
  // The parsed record keeps the four apart.
  const p = parseOwnershipMetadata(base);
  assert.deepEqual([p.systemId, p.user, p.parent, p.app], [OWN, 'alice', 'i', 'io.x']);
});

// ── O4: the duplicate-identity / conflicting-installation guard (D-7) ──────────

import { createContainerGuard, runningShellCandidates, OWNERSHIP_GUARD_AUDIT } from '../dist/runtimes/container/guard.js';

const shellsOf = (d) => async () => {
  // As `runningShellCandidates` would hand them over: running containers only, parsed by the resolver's own parser.
  const r = recordingDocker(d);
  return dockerOwnershipEngine(r.cli).list('container').filter((c) => c.state === 'running');
};

test('O4 guard: unchecked gates nothing; a clean daemon is ok; a running copy of this systemId → duplicate-identity, audited once; cleared after a clean check', async () => {
  const audits = [];
  let d = daemon();
  const g = createContainerGuard({ systemId: () => OWN, self: () => SELF, candidates: async () => shellsOf(d)(), audit: (a, outcome, detail) => audits.push({ a, outcome, detail }), log: () => {} });
  assert.equal(g.state(), 'unchecked');
  assert.equal(g.blocked(), false);
  assert.equal(g.healthCheck(), null);
  g.assertMutable();
  assert.equal((await g.evaluate()).state, 'ok', 'the foreign shell of another systemId is no conflict');
  assert.deepEqual(g.healthCheck(), { id: 'ownership-guard', ok: true });
  assert.deepEqual(audits, []);
  d = daemon({ duplicate: true });
  assert.equal((await g.evaluate()).state, 'duplicate-identity');
  assert.equal(g.blocked(), true);
  assert.throws(() => g.assertMutable(), (e) => {
    const r = runtimeRefusal(e);
    return r.code === 'runtime-duplicate-identity' && r.category === 'runtime-unavailable' && r.resource.ref === `container:${'f'.repeat(64)}` && /reidentify/.test(r.hint);
  });
  await g.evaluate();
  assert.equal(audits.length, 1, 'the same verdict again is not audited again');
  assert.equal(audits[0].a, OWNERSHIP_GUARD_AUDIT.detected);
  assert.equal(audits[0].a, 'runtime.duplicate-identity.detected');
  assert.equal(audits[0].outcome, 'failed');
  assert.deepEqual(audits[0].detail.conflicts.map((c) => c.name), ['aura-1a2b3c4d-shell-copy']);
  d = daemon();
  assert.equal((await g.evaluate()).state, 'ok');
  assert.equal(g.blocked(), false);
  assert.equal(audits[1].a, 'runtime.duplicate-identity.cleared');
  assert.equal(audits[1].outcome, 'ok');
});

test('O4 guard: a failed first check is unverified (fail closed); a failed later check keeps the last verified state; the state is left only by a clean check', async () => {
  let mode = 'fail';
  const g = createContainerGuard({ systemId: () => OWN, self: () => SELF, log: () => {},
    candidates: async () => { if (mode === 'fail') throw new Error('Cannot connect to the Docker daemon'); return shellsOf(daemon({ duplicate: mode === 'dup' }))(); } });
  assert.equal(await g.evaluate(), null);
  assert.equal(g.state(), 'unverified');
  assert.equal(g.blocked(), true);
  const h = g.healthCheck();
  assert.equal(h.ok, false);
  assert.equal(h.code, 'runtime-ownership-ambiguous');
  assert.match(h.detail, /Cannot connect/);
  assert.throws(() => g.assertMutable(), (e) => runtimeRefusal(e)?.code === 'runtime-ownership-ambiguous');
  mode = 'dup';
  await g.evaluate();
  assert.equal(g.state(), 'duplicate-identity');
  mode = 'fail';
  assert.equal(await g.evaluate(), null);
  assert.equal(g.state(), 'duplicate-identity', 'a failed re-check never leaves a blocking state');
  mode = 'ok';
  await g.evaluate();
  assert.equal(g.state(), 'ok');
  mode = 'fail';
  await g.evaluate();
  assert.equal(g.state(), 'ok', 'a transient docker failure does not flap a verified runtime');
});

test('O4 guard: an unlabelled Aura shell that is not this one → conflicting-installation (D105 ambiguous); this unlabelled legacy shell alone is ok', async () => {
  const legacy = daemon({ legacyOnly: true });
  const g = createContainerGuard({ systemId: () => OWN, self: () => SELF, candidates: shellsOf(legacy), log: () => {} });
  assert.equal((await g.evaluate()).state, 'ok', 'the own pre-D121 shell is self');
  const other = { ...legacy, containers: legacy.containers.map((c) => (c.Id === SELF ? { ...c, Name: '/aura-1a2b3c4d-shell', Config: { Labels: { 'aura.system-id': OWN, 'aura.managed-by': 'auraos', 'aura.kind': 'shell', 'aura.logical': 'shell', 'aura.contract': '1' } } } : c))
    .concat([{ Id: 'e'.repeat(64), Name: '/aura-shell', Config: { Labels: {} }, State: { Status: 'running' }, Mounts: [], NetworkSettings: { Networks: {} } }]) };
  const g2 = createContainerGuard({ systemId: () => OWN, self: () => SELF, candidates: shellsOf(other), log: () => {} });
  assert.equal((await g2.evaluate()).state, 'conflicting-installation');
  assert.throws(() => g2.assertMutable(), (e) => runtimeRefusal(e)?.code === 'runtime-ownership-ambiguous' && runtimeRefusal(e).resource.name === 'aura-shell');
});

test('O4 guard: the candidates are two filtered `docker ps` and one inspect (async, read-only), parsed like the resolver', async () => {
  const calls = [];
  const d = daemon({ duplicate: true });
  const docker = async (args) => {
    calls.push(args);
    if (args[0] === 'ps') return args.includes('label=aura.kind=shell') ? `${SELF}\n${'f'.repeat(64)}\n${'6'.repeat(64)}\n` : '';
    if (args[0] === 'inspect') return JSON.stringify(args.slice(3).map((id) => d.containers.find((c) => c.Id === id)));
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const found = await runningShellCandidates(docker);
  assert.deepEqual(found.map((r) => r.name).sort(), ['aura-1a2b3c4d-shell', 'aura-1a2b3c4d-shell-copy', 'aura-9f9f9f9f-shell']);
  assert.deepEqual(calls.map((a) => a.slice(0, 2)), [['ps', '-q'], ['ps', '-q'], ['inspect', '--type']]);
  assertReadOnly(calls.filter((a) => a[0] !== 'ps'));
  assert.deepEqual(await runningShellCandidates(async () => ''), []);
});

// ── F6 follow-up: the networks are joined when the guard clears after a blocked boot (lead 8) ──────────

import { containerRuntime, GUARD_CLEAR_EVERY } from '../dist/runtimes/container/index.js';

test('F6: init joins the owned networks only when the guard passes; a guard that clears on a later tick joins them then (once per clear)', async () => {
  let d = daemon({ duplicate: true });
  const engine = { list: (k) => dockerOwnershipEngine(recordingDocker(d).cli).list(k), inspect: (k, id) => dockerOwnershipEngine(recordingDocker(d).cli).inspect(k, id) };
  let joins = 0;
  const m = containerRuntime({ capabilities: () => ({}), joinOwnedNetworks: () => { joins++; } },
    { systemId: () => OWN, ownershipEngine: engine, selfContainerId: () => SELF });
  await m.init();
  assert.equal(m.health().status, 'unavailable');
  assert.equal(joins, 0, 'a blocked guard joins nothing at boot');
  await m.ownership.revalidate();
  assert.equal(joins, 0, 'still blocked: still nothing');
  d = daemon();
  assert.equal((await m.ownership.revalidate()).state, 'ok');
  assert.equal(joins, 1, 'the blocked → clear transition joins the networks before the reconciler adopts');
  await m.ownership.revalidate();
  assert.equal(joins, 1, 'a clear tick after a clear tick joins nothing again');
  // Throttle: while verified clear only every GUARD_CLEAR_EVERY-th tick checks the daemon; a duplicate that starts
  // meanwhile is found within that many ticks, and from then on every tick checks until it clears.
  d = daemon({ duplicate: true });
  let seen = 0;
  for (let i = 0; i < GUARD_CLEAR_EVERY && m.health().status !== 'unavailable'; i++) { await m.ownership.revalidate(); seen = i + 1; }
  assert.equal(m.health().status, 'unavailable', `found within ${GUARD_CLEAR_EVERY} clear ticks`);
  assert.ok(seen > 1, 'the clear ticks before it were throttled');
  d = daemon();
  assert.equal((await m.ownership.revalidate())?.state, 'ok', 'a blocked guard is checked on the very next tick');
  assert.equal(joins, 2, 'every later clear transition joins again (idempotent)');

  let joins2 = 0;
  const clean = containerRuntime({ capabilities: () => ({}), joinOwnedNetworks: () => { joins2++; } },
    { systemId: () => OWN, ownershipEngine: dockerOwnershipEngine(recordingDocker(daemon()).cli), selfContainerId: () => SELF });
  await clean.init();
  await clean.ownership.revalidate();
  assert.equal(joins2, 1, 'a clean boot joins in init and not again on a tick');
});

test('F7: diagnostics.dataVolume is the runtime-resolved app-data volume; unresolved it throws (no fallback name; system patches read it through the registry)', () => {
  const resolved = containerRuntime({ capabilities: () => ({}), sidecarRuntime: () => ({ appDataVolume: 'aura-1a2b3c4d-app-data' }) }, { systemId: () => OWN });
  assert.equal(resolved.diagnostics.dataVolume(), 'aura-1a2b3c4d-app-data');
  const fromEnv = containerRuntime({ capabilities: () => ({}) }, { systemId: () => OWN, env: { AURA_APP_DATA_VOLUME: 'explicit-vol' } });
  assert.equal(fromEnv.diagnostics.dataVolume(), 'explicit-vol', 'the explicit override');
  const none = containerRuntime({ capabilities: () => ({}) }, { systemId: () => OWN, env: {} });
  assert.throws(() => none.diagnostics.dataVolume(), /no fallback name/);
});

// ── The master target (OQ-7, container/master.ts) ───────────────────────────
import { resolveMasterTarget, LEGACY_MASTER_NAME } from '../dist/runtimes/container/master.js';

const masterDocker = (d) => {
  const r = recordingDocker(d);
  // The fixture serves inspect by id; the legacy path inspects by name; `--format {{.State.Pid}}` gets a pid.
  const cli = (args) => {
    if (args[0] === 'inspect' && args.includes('--format')) { r.calls.push(args); return '4242\n'; }
    if (args[0] === 'inspect') {
      const byName = d.containers.find((c) => c.Name === `/${args[args.length - 1]}`);
      if (byName) return r.cli([...args.slice(0, -1), byName.Id]);
    }
    return r.cli(args);
  };
  return { cli, calls: r.calls };
};

test('master: by full systemId and verified labels; the exact id, re-verified, read-only', () => {
  const { cli, calls } = masterDocker(daemon());
  const m = resolveMasterTarget({ systemId: OWN, docker: cli });
  assert.deepEqual(m, { containerId: SELF, pid: 4242, systemId: OWN, name: 'aura-1a2b3c4d-shell', via: 'label' });
  assert.equal(resolveMasterTarget({ systemId: OTHER, docker: cli }).containerId, '6'.repeat(64), 'the other installation by its systemId');
  assert.ok(calls.some((a) => a[0] === 'ps' && a.includes('label=aura.kind=shell')), 'server-side shell pre-filter');
  assertReadOnly(calls);
});

test('master: two installations without a systemId, a duplicate identity, none, or an invalid id fail closed (D105)', () => {
  const code = (fn) => { try { fn(); return 'ok'; } catch (e) { return e.code; } };
  assert.equal(code(() => resolveMasterTarget({ docker: masterDocker(daemon()).cli })), 'runtime-ownership-ambiguous');
  assert.equal(code(() => resolveMasterTarget({ systemId: OWN, docker: masterDocker(daemon({ duplicate: true })).cli })), 'runtime-duplicate-identity');
  assert.equal(code(() => resolveMasterTarget({ systemId: '22222222-2222-4222-8222-222222222222', docker: masterDocker(daemon()).cli })), 'runtime-master-unresolved');
  assert.equal(code(() => resolveMasterTarget({ systemId: 'not-a-uuid', docker: masterDocker(daemon()).cli })), 'runtime-master-unresolved');
  assert.equal(CATEGORY_OF_CODE['runtime-master-unresolved'], 'runtime-unavailable');
});

test('master: the legacy aura-shell only on request and only while no shell on the daemon is labelled; never for a name', () => {
  const legacy = masterDocker(daemon({ legacyOnly: true })).cli;
  const code = (fn) => { try { fn(); return 'ok'; } catch (e) { return e.code; } };
  assert.equal(code(() => resolveMasterTarget({ systemId: OWN, docker: legacy })), 'runtime-master-unresolved', 'the kernel path never falls back');
  const m = resolveMasterTarget({ legacy: true, docker: legacy });
  assert.equal(m.via, 'legacy'); assert.equal(m.name, LEGACY_MASTER_NAME); assert.equal(m.containerId, SELF);
  // A labelled but unverifiable shell disables the legacy path (a name is no proof).
  const d = daemon({ legacyOnly: true });
  d.containers.push({ Id: 'f'.repeat(64), Name: '/aura-x-shell', Config: { Labels: { 'aura.kind': 'shell' } }, State: { Status: 'running' }, Mounts: [], NetworkSettings: { Networks: {} } });
  assert.equal(code(() => resolveMasterTarget({ legacy: true, docker: masterDocker(d).cli })), 'runtime-master-unresolved');
});

test('O3: the installation-scoped names of names.ts equal the resolver\'s physicalName (one rule; O11 and install.sh use them)', () => {
  const sc = deriveScope(OWN);
  assert.equal(names.sharedNetworkName(sc), physicalName('network', 'net', sc));
  assert.equal(names.termNetworkName(sc, 'default'), physicalName('network', 'term/default', sc));
  assert.equal(names.instanceNetworkName(sc, 'io.x.app-1'), physicalName('network', 'inst/io.x.app-1', sc));
  assert.equal(names.shellContainerName(sc), physicalName('shell', 'shell', sc));
  assert.equal(names.sessionBrokerName(sc), physicalName('session-broker', 'session-broker', sc));
  assert.equal(names.volumeName(sc, 'app-data'), physicalName('volume', 'app-data', sc));
  assert.equal(names.composeProjectName(sc), composeProject(sc));
  assert.equal(names.imageRepository(sc, 'shell'), physicalName('image', 'shell', sc));
  assert.equal(names.scopeOfName(`aura-${sc}-shell`), sc);
  assert.equal(names.scopeOfName('aura-shell'), null);
  for (const bad of ['', 'ABCDEF12', '1a2b3c4', '*']) {
    assert.throws(() => names.sharedNetworkName(bad)); assert.throws(() => names.composeProjectName(bad)); assert.throws(() => names.imageRepository(bad, 'shell'));
  }
});
