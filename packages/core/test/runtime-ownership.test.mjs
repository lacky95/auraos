// D121 runtime resource ownership (PLAN §4.1): the vocabulary, the scope, the container resolver's
// classification over a fake daemon, the GC and adopt plans, the duplicate-identity guard, the
// reidentify preview/refusal (D-8) and the D105 refusal codes. No Docker: a recording CLI.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OWNERSHIP_KEYS, RUNTIME_RESOURCE_KINDS, KIND_FIELDS, ownershipMetadata, parseOwnershipMetadata, classifyOwnership, OwnershipMetadataError,
  CATEGORY_OF_CODE, RuntimeOwnershipError, runtimeRefusal, runtimeErrorBody,
  GC_RETENTION_DEFAULTS, GC_RETENTION_FIELDS, retentionOf, runRuntimeGc, RUNTIME_OWNERSHIP_PERMISSIONS,
} from '../dist/index.js';
import {
  deriveScope, SCOPE_ALGORITHM, physicalNameProblem, hostnameOf, physicalName, legacyName, physical, composeProject,
  createContainerResolver, dockerOwnershipEngine, READ_ONLY_DOCKER_VERBS, selfContainerId, isAuraShaped,
  reidentifyPreview, reidentifyDecision, reidentifyRuntimeCheck, readRuntimeOwnerRecord,
  persistedEvidence, mergeEvidence, offlineInventory, containerOwnership,
} from '../dist/runtimes/container/ownership.js';
import { OWN, OTHER, SELF, daemon, recordingDocker } from './ari-conformance/ownership-fixture.mjs';
import * as names from '../dist/runtimes/container/names.js';
import { readRespawnRecord, writeRespawnRecord } from '../dist/runtimes/respawn.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

// ── The D-4 claim inventory (O9/O11 stage 1) ────────────────────────────────

const TOOL = '0'.repeat(64);
/** The legacy daemon plus the new release's ctl container (unnamed, /data from the same volume, read-only). */
function legacyWithTool({ secondShell = false, otherAura = false } = {}) {
  const d = daemon({ legacyOnly: true });
  const c = (id, name, labels, status, mounts) => ({ Id: id, Name: `/${name}`, Config: { Labels: labels }, State: { Status: status }, Mounts: mounts, NetworkSettings: { Networks: {} } });
  d.containers.push(c(TOOL, 'eloquent_ctl', {}, 'running', [{ Type: 'volume', Name: 'aura_aura-app-data', Destination: '/data' }]));
  // A legacy instance that mounts the data volume (homes, tools): exact evidence besides its record.
  d.containers.push(c('2'.repeat(64), 'aura-io.y.app-4', {}, 'running', [{ Type: 'volume', Name: 'aura_aura-app-data', Destination: '/home/aura' }]));
  // A shell of this systemId already running (e.g. the new release started early) beside the legacy one.
  if (secondShell) d.containers.push(c('3'.repeat(64), 'aura-1a2b3c4d-shell', { 'aura.system-id': OWN, 'aura.managed-by': 'auraos', 'aura.kind': 'shell', 'aura.logical': 'shell', 'aura.contract': '1' }, 'running', [{ Type: 'volume', Name: 'aura-1a2b3c4d-app-data', Destination: '/data' }]));
  if (otherAura) d.containers.push(c('4'.repeat(64), 'aura-shell', { 'com.docker.compose.project': 'other' }, 'running', [{ Type: 'volume', Name: 'other_aura-app-data', Destination: '/data' }]));
  return d;
}
const toolResolver = (d) => {
  const rec = recordingDocker(d);
  return { rec, res: createContainerResolver({ systemId: OWN, engine: dockerOwnershipEngine(rec.cli), self: TOOL, selfRole: 'tool' }) };
};

test('D121 inventory (tool): the ctl container finds the own shell by the data volume it mounts, is never a claim target, and the guard holds', () => {
  const { rec, res } = toolResolver(legacyWithTool());
  assert.equal(res.guard().state, 'ok', 'the one unlabelled shell on this data volume is this installation\'s');
  const inv = res.inventory({ evidence: { instanceIds: ['io.x.app-1'], instanceSources: { 'io.x.app-1': ['runtime-dir', 'warm-pool'] } }, required: { instanceIds: ['io.x.app-1'] }, basis: 'offline' });
  const it = Object.fromEntries(inv.claim.items.map((i) => [i.name, i]));
  assert.deepEqual(it['aura-shell'].evidence, ['own-shell']);
  assert.deepEqual(it['aura-io.x.app-1'].evidence, ['runtime-dir:io.x.app-1', 'warm-pool:io.x.app-1']);
  assert.deepEqual(it['aura-io.y.app-4'].evidence, ['mounts-own-data-volume:aura_aura-app-data']);
  assert.ok(it['aura_aura-app-data'].evidence.includes('mounted-by-own-shell'));
  assert.ok(!inv.claim.items.some((i) => i.ref === `container:${TOOL}`), 'the tool itself is never claimed');
  assert.deepEqual(inv.unreferenced.map((u) => u.name), ['aura-io.gone.app-9']);
  assert.match(inv.unreferenced[0].why, /never touched/);
  assert.equal(inv.basis, 'offline');
  assert.deepEqual(inv.evidence, { instances: 1, users: 0, sources: { 'runtime-dir': 1, 'warm-pool': 1 } });
  assert.deepEqual(inv.gc.items, [], 'nothing is owned yet: GC deletes nothing on a legacy daemon');
  assert.equal(inv.gc.skipped.ambiguous, inv.counts.ambiguous);
  assert.equal(inv.inventoryId, res.inventory({ evidence: { instanceIds: ['io.x.app-1'], instanceSources: { 'io.x.app-1': ['runtime-dir', 'warm-pool'] } }, required: { instanceIds: ['io.x.app-1'] }, basis: 'offline' }).inventoryId, 'stable');
  assertReadOnly(rec.calls);
});

test('D121 inventory (tool): a labelled shell of this systemId beside the legacy one → duplicate-identity; an unlabelled shell on another volume → conflicting; nothing adoptable', () => {
  const dup = toolResolver(legacyWithTool({ secondShell: true })).res.inventory({ evidence: { instanceIds: ['io.x.app-1'] }, required: {}, basis: 'offline' });
  assert.equal(dup.guard.state, 'duplicate-identity');
  assert.equal(dup.claim.adoptable, 0);
  const other = toolResolver(legacyWithTool({ otherAura: true })).res.inventory({ evidence: { instanceIds: ['io.x.app-1'] }, required: {}, basis: 'offline' });
  assert.equal(other.guard.state, 'conflicting-installation');
  assert.deepEqual(other.guard.conflicts.map((c) => c.ref), [`container:${'4'.repeat(64)}`]);
  assert.equal(other.claim.adoptable, 0);
});

test('D121 inventory: owned and foreign are listed, untouched; the GC dry run is the owned set (labelled daemon)', () => {
  const { res } = resolverOn(daemon());
  const inv = res.inventory({ evidence: { instanceIds: ['io.x.app-1'] }, required: { instanceIds: ['io.x.app-1', 'io.x.app-3'] }, basis: 'kernel' });
  assert.ok(inv.owned.some((o) => o.name === 'aura-io.x.app-1'));
  assert.ok(inv.foreign.every((f) => f.systemId === OTHER));
  assert.ok(!inv.claim.items.some((i) => i.current.class !== 'ambiguous'), 'the legacy claim only ever names ambiguous resources');
  assert.deepEqual(inv.gc.items.map((i) => i.name).sort(), ['aura-1a2b3c4d-inst-io.x.app-2', 'aura-io.x.app-2', 'aura-io.x.app-2--db']);
});

/** The respawn record's bytes as the kernel's own writer produces them (no hand-made shape: the field names are the contract). */
function respawnRecordAsWritten(entries, junk = []) {
  const dir = mkdtempSync(join(tmpdir(), 'd121-respawn-'));
  try {
    assert.equal(writeRespawnRecord(dir, { v: 1, entries }), true);
    const r = JSON.parse(readFileSync(join(dir, 'aura', 'runtime-respawn.json'), 'utf8'));
    assert.deepEqual(readRespawnRecord(dir).entries, entries, 'the kernel reads back what it wrote');
    return JSON.stringify({ ...r, entries: [...r.entries, ...junk] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('D121 persisted evidence: the restart record names instances by formerInstanceId (the kernel\'s field); the old instanceId read found nothing', () => {
  const rec = respawnRecordAsWritten([{ installationId: null, appId: 'io.r', formerInstanceId: 'io.r.app-9', state: 'started', owner: 'u-2' }]);
  const only = (text) => persistedEvidence('/d', { readdir: () => [], read: (f) => { if (f === '/d/aura/runtime-respawn.json') return text; throw new Error('ENOENT'); } });
  const ev = only(rec);
  assert.deepEqual(ev.instanceIds, ['io.r.app-9'], 'an instance known only from the restart record is evidenced');
  assert.deepEqual(ev.instanceSources['io.r.app-9'], ['respawn-record']);
  // A field the kernel never writes is no evidence (fail closed: never guessed from another shape).
  assert.deepEqual(only(JSON.stringify({ v: 1, entries: [{ instanceId: 'io.r.app-9', appId: 'io.r' }] })).instanceIds, []);
  assert.deepEqual(only(JSON.stringify({ v: 1, entries: 'x' })).instanceIds, []);
});

test('D121 persisted evidence: runtime dirs, warm pool, respawn record, homes; system dirs and junk ignored; read only', () => {
  const files = {
    '/d/aura/warm-pool.json': JSON.stringify(['io.x.app-2', '../etc']),
    '/d/aura/warm-pool-homes.json': JSON.stringify({ 'io.x.app-2': 'default', 'io.x.app-3': '' }),
    // The record exactly as the kernel writes it (runtimes/respawn.ts writeRespawnRecord), plus junk entries.
    '/d/aura/runtime-respawn.json': respawnRecordAsWritten([{ installationId: null, appId: 'io.p', formerInstanceId: 'io.p.app-1', state: 'started' }], [{ formerInstanceId: 7 }, null]),
  };
  const dirs = { '/d/aura/runtime': ['io.x.app-1', 'io.x.app-1--db', 'session-broker', 'migration-d121'], '/d/aura/home': ['default', 'u-2', '.hidden'] };
  const ev = persistedEvidence('/d/', { readdir: (d) => dirs[d] ?? [], read: (f) => { if (!(f in files)) throw new Error('ENOENT'); return files[f]; } });
  assert.deepEqual(ev.instanceIds, ['io.p.app-1', 'io.x.app-1', 'io.x.app-1--db', 'io.x.app-2', 'io.x.app-3']);
  assert.deepEqual(ev.instanceSources['io.x.app-2'], ['warm-pool']);
  assert.deepEqual(ev.instanceSources['io.p.app-1'], ['respawn-record']);
  assert.deepEqual(ev.userIds, ['default', 'u-2']);
  const m = mergeEvidence({ instanceIds: ['io.x.app-1', 'io.k.app-1'] }, ev);
  assert.deepEqual(m.instanceSources['io.x.app-1'], ['instance-record', 'runtime-dir']);
  assert.deepEqual(m.instanceSources['io.k.app-1'], ['instance-record']);
});

test('D121 offline inventory: systemId from system.json (none → refused, D105), evidence from /data, the resolver as a tool', () => {
  const d = legacyWithTool();
  const rec = recordingDocker(d);
  const sys = JSON.stringify({ systemId: OWN });
  const fs = { readdir: (dir) => (dir === '/data/aura/runtime' ? ['io.x.app-1'] : []), read: () => { throw new Error('ENOENT'); } };
  const inv = offlineInventory('/data', { engine: dockerOwnershipEngine(rec.cli), self: TOOL, read: (f) => { if (f === '/data/aura/system.json') return sys; throw new Error('ENOENT'); }, fs });
  assert.equal(inv.systemId, OWN);
  assert.equal(inv.guard.state, 'ok');
  assert.deepEqual(Object.fromEntries(inv.claim.items.map((i) => [i.name, i.evidence]))['aura-io.x.app-1'], ['runtime-dir:io.x.app-1']);
  assertReadOnly(rec.calls);
  assert.throws(() => offlineInventory('/data', { engine: dockerOwnershipEngine(rec.cli), self: TOOL, read: () => '{}', fs }), (e) => e.code === 'runtime-ownership-ambiguous');
});

test('D121 the ownership group answers the inventory with the persisted evidence merged in', async () => {
  const rec = recordingDocker(daemon({ legacyOnly: true }));
  const g = containerOwnership({ systemId: () => OWN, engine: dockerOwnershipEngine(rec.cli), self: () => SELF, dataDir: () => '/nonexistent-d121' });
  const inv = await g.inventory({ evidence: { instanceIds: ['io.x.app-1'] }, required: {}, basis: 'kernel' });
  assert.equal(inv.basis, 'kernel');
  assert.deepEqual(Object.fromEntries(inv.claim.items.map((i) => [i.name, i.evidence]))['aura-io.x.app-1'], ['instance-record:io.x.app-1']);
  assertReadOnly(rec.calls);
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

// ── Runtime GC (O10: D-10, OQ-1/OQ-2, the owner's GC boundary) ─────────────

/** The daemon plus a mutating docker that really removes (by exact id only) and records every call. */
function gcRig(d = daemon(), opts = {}) {
  const rec = recordingDocker(d);
  const mut = [];
  const gcDocker = (args) => {
    mut.push(args);
    const [a, b, c] = args;
    if (a === 'rm') {
      const id = args[args.length - 1];
      const i = d.containers.findIndex((x) => x.Id === id);
      if (i < 0) throw new Error(`No such container: ${id}`);
      if (d.containers[i].State.Status === 'running' && b !== '-f') throw new Error('cannot remove a running container');
      d.containers.splice(i, 1);
      return;
    }
    if (a === 'network' && b === 'rm') {
      const i = d.networks.findIndex((x) => x.Id === c);
      if (i < 0) throw new Error(`No such network: ${c}`);
      d.networks.splice(i, 1);
      return;
    }
    throw new Error(`unexpected mutating call: ${args.join(' ')}`);
  };
  const engine = opts.engine ? opts.engine(dockerOwnershipEngine(rec.cli)) : dockerOwnershipEngine(rec.cli);
  const g = containerOwnership({ systemId: () => OWN, engine, self: () => SELF, gcDocker, ...(opts.now ? { now: opts.now } : {}) });
  return { d, rec, mut, g };
}

test('O10 gc: the dry run is the apply set; deletion by exact id (rm without force, network rm); foreign, ambiguous, volumes, images untouched; idempotent', async () => {
  const { d, rec, mut, g } = gcRig();
  const required = { instanceIds: ['io.x.app-1', 'io.x.app-3'] };
  const plan = await g.gcPlan({ ...required, cause: 'manual' });
  const r = await g.gc({ ...required, cause: 'manual', planId: plan.planId });
  assert.equal(r.refused, undefined);
  assert.deepEqual(r.items.map((i) => [i.name, i.result, i.classification, i.cause]).sort(),
    plan.items.map((i) => [i.name, 'deleted', 'owned', 'manual']).sort(), 'exactly the dry run, each audited-shaped');
  assert.deepEqual(mut.map((a) => a.slice(0, a[0] === 'rm' ? 1 : 2).join(' ')).sort(), ['network rm', 'rm', 'rm']);
  assert.ok(mut.every((a) => /^(n\d|[0-9a-f]{64})$/.test(a[a.length - 1])), 'by id, never by name');
  assert.ok(d.containers.some((c) => c.Id === '7'.repeat(64)), 'the other installation\'s same app id stays');
  assert.ok(d.containers.some((c) => c.Id === '8'.repeat(64)) && d.containers.some((c) => c.Id === '9'.repeat(64)), 'ambiguous stay');
  assert.equal(d.volumes.length, 4);
  assertReadOnly(rec.calls);
  const again = await g.gc({ ...required, cause: 'manual' });
  assert.deepEqual(again.items, [], 'a second run finds nothing');
});

test('O10 gc: a manual run of a stale plan is refused; a duplicate identity collects nothing', async () => {
  const { mut, g } = gcRig();
  const stale = await g.gc({ instanceIds: [], cause: 'manual', planId: 'f'.repeat(32) });
  assert.equal(stale.refused.code, 'runtime-gc-plan-changed');
  const dup = gcRig(daemon({ duplicate: true }));
  const r = await dup.g.gc({ instanceIds: [], cause: 'reconcile' });
  assert.equal(r.refused.code, 'runtime-duplicate-identity');
  assert.deepEqual([...mut, ...dup.mut], []);
});

test('O10 gc: revalidation right before delete — a container running again is kept, never force-removed', async () => {
  const flip = '3'.repeat(64);
  const { mut, g } = gcRig(daemon(), { engine: (e) => ({ list: (t) => e.list(t), inspect: (t, id) => { const r = e.inspect(t, id); return r && id === flip ? { ...r, state: 'running' } : r; } }) });
  const r = await g.gc({ instanceIds: ['io.x.app-1', 'io.x.app-3'], cause: 'reconcile' });
  const it = r.items.find((i) => i.ref === `container:${flip}`);
  assert.equal(it.result, 'kept');
  assert.match(it.detail, /running again/);
  assert.ok(!mut.some((a) => a.includes(flip)));
});

test('O10 gc: an orphaned sidecar (instance gone) only after the reconcile misses (OQ-1: 2), then rm -f by id; a manual run never counts a miss', async () => {
  const d = daemon();
  d.containers = d.containers.filter((c) => c.Id !== '1'.repeat(64)); // io.x.app-1 gone; its db sidecar runs on
  const { mut, g } = gcRig(d);
  const req = { instanceIds: ['io.x.app-3'] };
  const db = `container:${'2'.repeat(64)}`;
  const m1 = await g.gc({ ...req, cause: 'manual' });
  assert.equal(m1.items.find((i) => i.ref === db), undefined);
  assert.equal((await g.gcPlan({ ...req, cause: 'manual' })).protected.find((i) => i.ref === db).reason, 'orphan-grace');
  await g.gc({ ...req, cause: 'reconcile' });
  assert.ok(!mut.some((a) => a.includes('2'.repeat(64))), 'one miss: kept');
  const r = await g.gc({ ...req, cause: 'reconcile' });
  assert.equal(r.items.find((i) => i.ref === db).result, 'deleted');
  assert.deepEqual(mut.find((a) => a.includes('2'.repeat(64))), ['rm', '-f', '2'.repeat(64)]);
});

test('O10 gc retention (OQ-1): exited workloads age from FinishedAt; an unknown exit time waits unless the retention is 0; settings fields and defaults', async () => {
  const d = daemon();
  const now = Date.parse('2026-11-30T12:00:00Z');
  d.containers.find((c) => c.Id === '3'.repeat(64)).State.FinishedAt = '2026-11-30T11:30:00Z';
  const { g } = gcRig(d, { now: () => now });
  const plan = await g.gcPlan({ instanceIds: ['io.x.app-1', 'io.x.app-3'], cause: 'manual', retention: { ...GC_RETENTION_DEFAULTS, exitedWorkloadMinutes: 60, unusedNetworks: false } });
  const kept = Object.fromEntries(plan.protected.map((i) => [i.name, i.reason]));
  assert.equal(kept['aura-io.x.app-2'], 'retention', '30 min < 60');
  assert.equal(kept['aura-io.x.app-2--db'], 'retention', 'unknown exit time: kept while the retention is > 0');
  assert.equal(kept['aura-1a2b3c4d-inst-io.x.app-2'], 'retention');
  assert.deepEqual(plan.items, []);
  assert.deepEqual(GC_RETENTION_DEFAULTS, { exitedWorkloadMinutes: 0, orphanSidecarMisses: 2, failedBuildTempHours: 24, unusedNetworks: true });
  assert.deepEqual(retentionOf({ gcExitedWorkloadMinutes: 5, gcOrphanSidecarMisses: 0, gcUnusedNetworks: 'x' }), { ...GC_RETENTION_DEFAULTS, exitedWorkloadMinutes: 5 });
  for (const f of Object.values(GC_RETENTION_FIELDS)) assert.ok(f.title && f.type, 'a settings field');
});

test('O10 the kernel side: runRuntimeGc passes the retention from settings and audits each deleted item (identity, classification, cause, result) plus the run', async () => {
  const audits = [];
  let seenRetention = null;
  const modules = [{ descriptor: { id: 'container' }, ownership: { gc: async (req) => {
    seenRetention = req.retention;
    return { planId: 'p', runtime: 'container', systemId: OWN, guard: 'ok', cause: req.cause, items: [
      { ref: 'container:x', name: 'aura-io.x.app-2', kind: 'instance', reason: 'exited-unreferenced', classification: 'owned', cause: req.cause, result: 'deleted' },
      { ref: 'container:y', name: 'aura-io.x.app-4', kind: 'instance', reason: 'exited-unreferenced', classification: 'owned', cause: req.cause, result: 'gone' },
    ] };
  } } }, { descriptor: { id: 'proot' } }];
  const out = await runRuntimeGc({ modules: () => modules, settingsOf: () => ({ gcOrphanSidecarMisses: 5 }), audit: (action, outcome, detail) => { audits.push({ action, outcome, detail }); } },
    { instanceIds: [], cause: 'uninstall' });
  assert.equal(out.length, 1, 'a runtime without gc is not asked');
  assert.equal(seenRetention.orphanSidecarMisses, 5);
  assert.deepEqual(audits.map((a) => a.action), ['runtime.gc.deleted', 'runtime.gc.run']);
  assert.deepEqual([audits[0].detail.ref, audits[0].detail.classification, audits[0].detail.cause, audits[0].detail.result], ['container:x', 'owned', 'uninstall', 'deleted']);
  assert.equal(RUNTIME_OWNERSHIP_PERMISSIONS.gc, 'runtime.gc.run');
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

test('D121 adopt preview (O6, H-O6-3): a legacy sidecar\'s dependency is its parent under the scoped physical name too', () => {
  const d = daemon({ legacyOnly: true });
  const scope = deriveScope(OWN);
  const parent = 'io.x.app-9';
  const c = (id, name, labels) => ({ Id: id, Name: `/${name}`, Config: { Labels: labels }, State: { Status: 'running' }, Mounts: [], NetworkSettings: { Networks: {} } });
  d.containers.push(c('9'.repeat(64), physicalName('instance', parent, scope), { ...ownershipMetadata({ systemId: OWN, kind: 'instance', logical: parent }) }));
  d.containers.push(c('8'.repeat(64), `aura-${parent}--db`, { 'aura.parent': parent }));
  const { res } = resolverOn(d);
  const plan = res.adoptPreview({ legacy: true, evidence: { instanceIds: [parent] } });
  const side = plan.items.find((i) => i.name === `aura-${parent}--db`);
  assert.ok(side, 'the legacy sidecar is a claim target');
  assert.ok(side.dependencies.includes(`container:${'9'.repeat(64)}`), 'its owned, scoped parent is its dependency');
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

import { parse as parseYaml } from 'yaml';
test('O3: every resource of the Developer docker-compose.yml is owned (labels), no service on the unlabelled default network; a fresh install has no scope collision', () => {
  // R4 RC4 L4 rehearsal (e2e d121-inventory-dry-run): the build-only aura-base service was unlabelled, so compose's
  // aura-<scope>-aura-base-1 (and its aura-<scope>_default network) were ambiguous under the installation's own scope.
  const ROOT = new URL('../../../', import.meta.url).pathname;
  const env = (s) => s.replace(/\$\{AURA_SYSTEM_ID(?::\?[^}]*)?\}/g, OWN);
  const compose = parseYaml(env(readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8')));
  const labelsOf = (x) => Object.fromEntries(Object.entries(x?.labels ?? {}).map(([k, v]) => [k, String(v)]));
  const groups = [['service', compose.services], ['network', compose.networks], ['volume', compose.volumes]];
  for (const [group, entries] of groups) {
    for (const [name, def] of Object.entries(entries ?? {})) {
      assert.equal(classifyOwnership(labelsOf(def), OWN).class, 'owned', `${group} ${name}: labelled as this installation's`);
      if (group === 'service') assert.ok(def.network_mode === 'none' || Object.keys(def.networks ?? {}).length > 0, `service ${name}: a named network or none, never compose's default`);
    }
  }
  // The resolver over a fresh install: the exited aura-base container carries the compose labels → no collision.
  const d = daemon();
  const base = compose.services['aura-base'];
  const baseName = `aura-${deriveScope(OWN)}-aura-base-1`;
  d.containers.push({ Id: 'ab'.repeat(32), Name: `/${baseName}`, Config: { Labels: { ...labelsOf(base), 'com.docker.compose.service': 'aura-base' } },
    State: { Status: 'exited' }, Mounts: [], NetworkSettings: { Networks: { none: {} } } });
  const { res } = resolverOn(d);
  assert.deepEqual(res.collisions().filter((c) => c.resource.name.includes('aura-base')), []);
  // ...and unlabelled (the defect) it is one.
  d.containers.at(-1).Config.Labels = { 'com.docker.compose.service': 'aura-base' };
  assert.ok(resolverOn(d).res.collisions().some((c) => c.resource.name === baseName));
});

// ── R-4 B: the scope witnesses W1-W3 and the `scope-mismatch` guard state (I3, section 3.4) ──────────────

import { SCOPE_REDECLARE_COMMANDS, scopeMismatchRefusal } from '../dist/runtimes/container/guard.js';
import { scopeWitnessesFromEnv } from '../dist/runtimes/container/ownership.js';

const SC = deriveScope(OWN);
const volLabels = (sid) => ({ 'aura.system-id': sid, 'aura.managed-by': 'auraos', 'aura.kind': 'volume', 'aura.logical': 'app-data', 'aura.contract': '1' });
/** A coherent installation: its shell named and labelled in the derived scope, its /data volume labelled for it. */
function coherent({ name = `aura-${SC}-shell`, label = OWN, volume = `aura-${SC}-app-data`, volumeLabels = volLabels(OWN), duplicate = false } = {}) {
  const d = daemon({ duplicate });
  const me = d.containers.find((c) => c.Id === SELF);
  me.Name = `/${name}`;
  if (label === null) delete me.Config.Labels['aura.system-id']; else me.Config.Labels['aura.system-id'] = label;
  me.Mounts = [{ Type: 'volume', Name: volume, Destination: '/data' }];
  d.volumes.push({ Name: volume, Labels: volumeLabels });
  return d;
}
const NET = `aura-${SC}-net`;
const VOL = `aura-${SC}-app-data`;
const guardOf = (d, witnesses, opts = {}) => resolverOn(d, { ...(witnesses ? { witnesses } : {}), ...opts }).res.guard();
const witnessesOf = (g) => (g.scope?.failures ?? []).map((f) => f.witness);

test('R-4 scope witnesses: a coherent installation is ok with every witness present (W1-W3 hold; zero change)', () => {
  const g = guardOf(coherent(), { network: NET, dataVolume: VOL });
  assert.equal(g.state, 'ok');
  assert.equal(g.scope, undefined);
  // An unlabelled /data volume (installed before the labels) is no witness failure.
  assert.equal(guardOf(coherent({ volumeLabels: {} }), { network: NET, dataVolume: VOL }).state, 'ok');
  // The environment reader: empty values are no witness.
  assert.deepEqual(scopeWitnessesFromEnv({ AURA_DOCKER_NETWORK: NET, AURA_APP_DATA_VOLUME: '' }), { network: NET, dataVolume: null });
  assert.deepEqual(scopeWitnessesFromEnv({}), { network: null, dataVolume: null });
});

test('R-4 scope witnesses: no witnesses handed in (tests, tools) = unchanged behaviour, even where a witness would fail', () => {
  // The shared fixture's shell is named in a scope that is not deriveScope(OWN): without witnesses nothing changes.
  const g = guardOf(daemon());
  assert.equal(g.state, 'ok');
  assert.equal(g.scope, undefined);
  // The same daemon with the witnesses opted in: W2 (the name) fails.
  const w = guardOf(daemon(), {});
  assert.equal(w.state, 'scope-mismatch');
  assert.deepEqual(witnessesOf(w), ['W2']);
  // A tool resolver (the D-4 ctl container) never evaluates them: it is not the deployment's shell.
  assert.equal(guardOf(coherent({ name: 'aura-deadbeef-shell' }), { network: 'aura-deadbeef-net' }, { selfRole: 'tool', self: 'b'.repeat(64), dataVolume: VOL }).state, 'ok');
});

test('R-4 W1: AURA_DOCKER_NETWORK other than the derived shared network → scope-mismatch naming both scopes', () => {
  const g = guardOf(coherent(), { network: 'aura-deadbeef-net', dataVolume: VOL });
  assert.equal(g.state, 'scope-mismatch');
  assert.deepEqual(g.conflicts, []);
  assert.deepEqual(witnessesOf(g), ['W1']);
  assert.equal(g.scope.expected, SC);
  assert.equal(g.scope.declared, 'deadbeef');
  assert.match(g.scope.failures[0].detail, new RegExp(`aura-deadbeef-net.*${NET}`));
});

test('R-4 W2: the own shell named in another scope, labelled for another systemId, or unlabelled → scope-mismatch', () => {
  const name = guardOf(coherent({ name: 'aura-deadbeef-shell' }), { network: NET });
  assert.equal(name.state, 'scope-mismatch');
  assert.deepEqual(witnessesOf(name), ['W2']);
  assert.equal(name.scope.declared, 'deadbeef');
  const other = guardOf(coherent({ label: OTHER }), { network: NET });
  assert.equal(other.state, 'scope-mismatch');
  assert.deepEqual(witnessesOf(other), ['W2']);
  assert.match(other.scope.failures[0].detail, new RegExp(OTHER));
  const none = guardOf(coherent({ label: null }), { network: NET });
  assert.equal(none.state, 'scope-mismatch');
  assert.match(none.scope.failures[0].detail, /carries no aura\.system-id label/);
  // A pre-O3 shell still named aura-shell running new code: explicit scope-mismatch (section 3.6).
  assert.equal(guardOf(coherent({ name: 'aura-shell' }), { network: NET }).state, 'scope-mismatch');
});

test('R-4 W3: the own /data volume labelled for another systemId, or not the declared AURA_APP_DATA_VOLUME → scope-mismatch', () => {
  const lab = guardOf(coherent({ volumeLabels: volLabels(OTHER) }), { network: NET, dataVolume: VOL });
  assert.equal(lab.state, 'scope-mismatch');
  assert.deepEqual(witnessesOf(lab), ['W3']);
  assert.match(lab.scope.failures[0].detail, new RegExp(`${VOL} is labelled aura.system-id=${OTHER}`));
  const env = guardOf(coherent(), { network: NET, dataVolume: 'aura-deadbeef-app-data' });
  assert.equal(env.state, 'scope-mismatch');
  assert.deepEqual(witnessesOf(env), ['W3']);
  // A neutral /data volume of a restored copy (any name) is checked by its label too; unlabelled it is no failure.
  const neutral = guardOf(coherent({ volume: 'copy-1', volumeLabels: volLabels(OTHER) }), { network: NET, dataVolume: 'copy-1' });
  assert.deepEqual(witnessesOf(neutral), ['W3']);
  assert.equal(guardOf(coherent({ volume: 'copy-1', volumeLabels: {} }), { network: NET, dataVolume: 'copy-1' }).state, 'ok');
});

test('R-4 self unknown: only W1 is checked (W2/W3 need this shell; F5)', () => {
  const bad = guardOf(coherent({ name: 'aura-deadbeef-shell', label: OTHER, volumeLabels: volLabels(OTHER) }), { network: 'aura-deadbeef-net', dataVolume: 'elsewhere' }, { self: null });
  assert.equal(bad.state, 'scope-mismatch');
  assert.deepEqual(witnessesOf(bad), ['W1']);
  assert.equal(bad.selfUnknown, true);
  const ok = guardOf(coherent({ name: 'aura-deadbeef-shell' }), { network: NET, dataVolume: 'elsewhere' }, { self: null });
  assert.equal(ok.state, 'ok', 'self unknown: W2 and W3 are no witnesses');
  // A known id that cannot be inspected counts as unknown for the witnesses (W1 only).
  assert.deepEqual(witnessesOf(guardOf(coherent(), { network: 'aura-deadbeef-net', dataVolume: 'elsewhere' }, { self: 'c0'.repeat(32) })), ['W1']);
});

test('R-4 precedence: duplicate-identity (and conflicting-installation) win over scope-mismatch; the failed witnesses are still reported', () => {
  const dup = guardOf(coherent({ duplicate: true }), { network: 'aura-deadbeef-net' });
  assert.equal(dup.state, 'duplicate-identity');
  assert.deepEqual(dup.conflicts.map((c) => c.name), ['aura-1a2b3c4d-shell-copy']);
  assert.deepEqual(witnessesOf(dup), ['W1']);
  const d = coherent();
  d.containers.push({ Id: 'e1'.repeat(32), Name: '/aura-shell', Config: { Labels: {} }, State: { Status: 'running' }, Mounts: [], NetworkSettings: { Networks: {} } });
  const conf = guardOf(d, { network: 'aura-deadbeef-net' });
  assert.equal(conf.state, 'conflicting-installation');
  assert.deepEqual(witnessesOf(conf), ['W1']);
});

test('R-4 consumers: report, inventory, adopt preview and the GC plan carry scope-mismatch; GC collects nothing; acceptMigration sees it', async () => {
  const d = coherent();
  const rec = recordingDocker(d);
  const mut = [];
  const g = containerOwnership({ systemId: () => OWN, engine: dockerOwnershipEngine(rec.cli), self: () => SELF, witnesses: () => ({ network: 'aura-deadbeef-net' }),
    gcDocker: (args) => { mut.push(args); throw new Error('no mutation expected'); }, dataDir: () => mkdtempSync(join(tmpdir(), 'r4-scope-')) });
  const rep = await g.report();
  assert.equal(rep.guard.state, 'scope-mismatch');
  assert.equal(rep.guard.scope.declared, 'deadbeef');
  const plan = await g.gcPlan({ instanceIds: [] });
  assert.equal(plan.guard, 'scope-mismatch');
  assert.deepEqual(plan.items, []);
  const run = await g.gc({ instanceIds: [], cause: 'reconcile' });
  assert.equal(run.refused.code, 'runtime-scope-mismatch');
  const adopt = await g.adoptPreview({ legacy: true, evidence: {} });
  assert.equal(adopt.guard, 'scope-mismatch');
  assert.ok(adopt.items.length && adopt.items.every((i) => i.refusal?.code === 'runtime-scope-mismatch'));
  const inv = await g.inventory({ evidence: {}, required: { instanceIds: [] }, basis: 'kernel' });
  assert.equal(inv.v, 1);
  assert.equal(inv.guard.state, 'scope-mismatch');
  assert.deepEqual(mut, []);
  assertReadOnly(rec.calls);
  // acceptMigration gets `resolver().guard().state` from this same group (migration-d121.test.mjs: it refuses scope-mismatch).
  // The same installation coherent: every consumer is unchanged.
  const ok = containerOwnership({ systemId: () => OWN, engine: dockerOwnershipEngine(recordingDocker(coherent()).cli), self: () => SELF, witnesses: () => ({ network: NET }) });
  assert.equal((await ok.report()).guard.state, 'ok');
  assert.equal((await ok.gcPlan({ instanceIds: [] })).guard, 'ok');
});

test('R-4 O4 guard: scope-mismatch blocks (D105 runtime-scope-mismatch, runtime-unavailable, both scopes and the redeclare commands); audited detected once and cleared', async () => {
  const audits = [];
  let d = coherent();
  let network = NET;
  const eng = () => dockerOwnershipEngine(recordingDocker(d).cli);
  const g = createContainerGuard({ systemId: () => OWN, self: () => SELF, candidates: async () => shellsOf(d)(), log: () => {},
    witnesses: () => ({ network, dataVolume: VOL }), inspect: async (t, id) => eng().inspect(t, id),
    audit: (a, outcome, detail) => audits.push({ a, outcome, detail }) });
  assert.equal((await g.evaluate()).state, 'ok', 'coherent');
  assert.deepEqual(audits, []);
  assert.equal(g.scope(), null);
  network = 'aura-deadbeef-net';
  assert.equal((await g.evaluate()).state, 'scope-mismatch');
  assert.equal(g.blocked(), true);
  assert.throws(() => g.assertMutable(), (e) => {
    const r = runtimeRefusal(e);
    return r.code === 'runtime-scope-mismatch' && r.category === 'runtime-unavailable'
      && r.hint.includes('deadbeef') && r.hint.includes(SC)
      && r.hint.includes(SCOPE_REDECLARE_COMMANDS.normal) && r.hint.includes(SCOPE_REDECLARE_COMMANDS.developer);
  });
  const h = g.healthCheck();
  assert.equal(h.ok, false);
  assert.equal(h.code, 'runtime-scope-mismatch');
  assert.match(h.detail, /W1: AURA_DOCKER_NETWORK is aura-deadbeef-net/);
  await g.evaluate();
  assert.deepEqual(audits.map((x) => x.a), [OWNERSHIP_GUARD_AUDIT.scopeDetected], 'the same failures again are not audited again');
  assert.equal(audits[0].a, 'runtime.scope-mismatch.detected');
  assert.equal(audits[0].outcome, 'failed');
  assert.deepEqual([audits[0].detail.expected, audits[0].detail.declared], [SC, 'deadbeef']);
  // Another witness fails as well: a changed set is audited again.
  d = coherent({ volumeLabels: volLabels(OTHER) });
  await g.evaluate();
  assert.deepEqual(audits.map((x) => x.a), [OWNERSHIP_GUARD_AUDIT.scopeDetected, OWNERSHIP_GUARD_AUDIT.scopeDetected]);
  assert.deepEqual(g.scope().failures.map((f) => f.witness), ['W1', 'W3']);
  // Redeclared: cleared after a successful check.
  network = NET; d = coherent();
  assert.equal((await g.evaluate()).state, 'ok');
  assert.equal(g.blocked(), false);
  assert.equal(audits.at(-1).a, 'runtime.scope-mismatch.cleared');
  assert.equal(audits.at(-1).outcome, 'ok');
  assert.equal(audits.filter((x) => x.a.startsWith('runtime.duplicate-identity')).length, 0, 'no duplicate-identity audit for a scope mismatch');
});

test('R-4 O4 guard: duplicate-identity wins while both hold; when the duplicate goes, it is cleared and the scope-mismatch remains', async () => {
  const audits = [];
  const logs = [];
  let d = coherent({ duplicate: true });
  const g = createContainerGuard({ systemId: () => OWN, self: () => SELF, candidates: async () => shellsOf(d)(), log: (l) => logs.push(l),
    witnesses: () => ({ network: 'aura-deadbeef-net' }), inspect: async (t, id) => dockerOwnershipEngine(recordingDocker(d).cli).inspect(t, id),
    audit: (a) => audits.push(a) });
  assert.equal((await g.evaluate()).state, 'duplicate-identity');
  assert.throws(() => g.assertMutable(), (e) => runtimeRefusal(e)?.code === 'runtime-duplicate-identity');
  assert.deepEqual(audits.sort(), [OWNERSHIP_GUARD_AUDIT.detected, OWNERSHIP_GUARD_AUDIT.scopeDetected].sort());
  d = coherent();
  assert.equal((await g.evaluate()).state, 'scope-mismatch');
  assert.ok(audits.includes(OWNERSHIP_GUARD_AUDIT.cleared), 'the duplicate is cleared');
  assert.equal(audits.filter((a) => a === OWNERSHIP_GUARD_AUDIT.scopeDetected).length, 1, 'the unchanged scope failures are not audited again');
  assert.equal(logs.filter((l) => /\] scope-mismatch: /.test(l)).length, 1, 'entering scope-mismatch from duplicate-identity is logged (once)');
  await g.evaluate();
  assert.equal(logs.filter((l) => /\] scope-mismatch: /.test(l)).length, 1, 'staying in it with the same failures logs nothing more');
  assert.throws(() => g.assertMutable(), (e) => runtimeRefusal(e)?.code === 'runtime-scope-mismatch');
});

test('R-4 O4 guard: a witness that cannot be read (inspect error other than not found) fails the check; the last verified state stands', async () => {
  const audits = [];
  let mode = 'ok';
  const d = coherent({ volumeLabels: volLabels(OTHER) });
  const eng = () => dockerOwnershipEngine(recordingDocker(d).cli);
  const mk = () => createContainerGuard({ systemId: () => OWN, self: () => SELF, candidates: async () => shellsOf(d)(), log: () => {},
    witnesses: () => ({ network: NET, dataVolume: VOL }), audit: (a) => audits.push(a),
    inspect: async (t, id) => {
      if (t === 'volume' && mode === 'fail') throw new Error('Cannot connect to the Docker daemon');
      if (t === 'volume' && mode === 'gone') return null;
      return eng().inspect(t, id);
    } });
  const g = mk();
  assert.equal((await g.evaluate()).state, 'scope-mismatch');
  assert.deepEqual(g.scope().failures.map((f) => f.witness), ['W3']);
  mode = 'fail';
  assert.equal(await g.evaluate(), null, 'the check failed');
  assert.equal(g.state(), 'scope-mismatch', 'a W3-only mismatch never flips to ok on an unreadable volume');
  assert.equal(g.blocked(), true);
  assert.deepEqual(audits, [OWNERSHIP_GUARD_AUDIT.scopeDetected], 'no cleared/detected flap');
  // A first check that cannot read a witness is unverified (fail closed), never ok.
  const fresh = mk();
  assert.equal(await fresh.evaluate(), null);
  assert.equal(fresh.state(), 'unverified');
  // A volume that does not exist (inspect null) is no witness: not a read failure.
  mode = 'gone';
  assert.equal((await g.evaluate()).state, 'ok');
});

test('R-4 O4 guard: self unknown checks W1 only; without witnesses the guard is unchanged', async () => {
  const d = coherent({ name: 'aura-deadbeef-shell' });
  const g = createContainerGuard({ systemId: () => OWN, self: () => null, candidates: async () => shellsOf(d)(), log: () => {},
    witnesses: () => ({ network: NET, dataVolume: 'elsewhere' }), inspect: async () => { throw new Error('self unknown: nothing to inspect'); } });
  assert.equal((await g.evaluate()).state, 'ok');
  const plain = createContainerGuard({ systemId: () => OWN, self: () => SELF, candidates: async () => shellsOf(d)(), log: () => {} });
  assert.equal((await plain.evaluate()).state, 'ok', 'no witnesses: the misnamed shell is no finding');
  assert.equal(plain.scope(), null);
});

test('R-4 container module: scope-mismatch makes the runtime unavailable, every mutating member refuses, resolve refuses with the code; coherent is ok', async () => {
  const { RuntimeRegistry, builtInRuntimeRecord } = await import('../dist/runtimes/registry.js');
  const mk = (d, network) => containerRuntime({ capabilities: () => ({}), joinOwnedNetworks: () => {}, ownershipGate: undefined },
    { systemId: () => OWN, ownershipEngine: dockerOwnershipEngine(recordingDocker(d).cli), selfContainerId: () => SELF, scopeWitnesses: () => ({ network, dataVolume: VOL }) });
  const ok = mk(coherent(), NET);
  await ok.init();
  assert.equal(ok.health().status, 'ok');
  const bad = mk(coherent(), 'aura-deadbeef-net');
  await bad.init();
  const h = bad.health();
  assert.equal(h.status, 'unavailable');
  assert.equal(h.checks.find((c) => c.id === 'ownership-guard').code, 'runtime-scope-mismatch');
  assert.equal(CATEGORY_OF_CODE['runtime-scope-mismatch'], 'runtime-unavailable');
  const reg = new RuntimeRegistry();
  reg.register(bad);
  const rec = { ...builtInRuntimeRecord(reg), enabled: ['container'] };
  assert.throws(() => reg.resolve({ manifest: { id: 'org.k.app', sandbox: 'container' }, installationId: 'i', sourceMode: 'open', record: rec }),
    (e) => e instanceof RuntimeOwnershipError && e.code === 'runtime-scope-mismatch' && runtimeRefusal(e).category === 'runtime-unavailable');
  // Every mutating member refuses with the same code; reads stay.
  assert.throws(() => bad.runner.ownershipGate(), (e) => runtimeRefusal(e)?.code === 'runtime-scope-mismatch');
  ok.runner.ownershipGate();
  assert.equal((await bad.ownership.report()).guard.state, 'scope-mismatch');
});

// ─── C18 P2 option A: per-app sidecar volumes are evidenced from the installed apps' manifests ────────────────

const manifestFs = (extraFiles = {}) => {
  const files = {
    '/data/scopes/global/apps/io.x.app/app.manifest.json': JSON.stringify({ id: 'io.x.app', services: [{ name: 'db', volumes: [{ name: 'data', target: '/d' }, { name: 'raw', target: '/r', volume: 'elsewhere' }] }] }),
    '/data/scopes/users/default/apps/io.u.app/app.manifest.json': JSON.stringify({ id: 'io.u.app', services: [{ name: 'w', volumes: [{ name: 'cache', target: '/c' }] }] }),
    // A directory whose manifest names another id is no evidence (never guessed).
    '/data/scopes/global/apps/io.liar/app.manifest.json': JSON.stringify({ id: 'io.other', services: [{ name: 'x', volumes: [{ name: 'data', target: '/d' }] }] }),
    // An app id with '-' is not an app id (APP_ID_PATTERN): `aura-<appId>-<vol>` must parse one way only.
    '/data/scopes/global/apps/io.x-y/app.manifest.json': JSON.stringify({ id: 'io.x-y', services: [{ name: 'z', volumes: [{ name: 'data', target: '/d' }] }] }),
    ...extraFiles,
  };
  const dirs = { '/data/scopes/global/apps': ['io.x.app', 'io.liar', 'io.x-y', '../etc'], '/data/scopes/users': ['default', '..'], '/data/scopes/users/default/apps': ['io.u.app'] };
  return { readdir: (d) => dirs[d] ?? [], read: (f) => { if (!(f in files)) throw new Error('ENOENT'); return files[f]; } };
};

test('C18 P2 (A) persisted evidence: the installed apps\' declared per-app sidecar volumes (global + user scopes), exact and read only', () => {
  const ev = persistedEvidence('/data', manifestFs());
  assert.deepEqual(ev.perAppVolumes, ['io.u.app/cache', 'io.x.app/data'], 'volume/subpath templates and a mismatching manifest id are not evidence');
  assert.deepEqual(mergeEvidence({ instanceIds: [] }, ev).perAppVolumes, ['io.u.app/cache', 'io.x.app/data']);
  assert.equal('perAppVolumes' in mergeEvidence({ instanceIds: [] }, { instanceIds: [] }), false);
});

test('C18 P2 (A) inventory: an unlabelled aura-<appId>-<vol> is claimed (per-app-volume-of); a foreign-labelled one and a non-matching name get no evidence', () => {
  const d = legacyWithTool();
  d.volumes.push({ Name: 'aura-io.x.app-data', Labels: {} });
  d.volumes.push({ Name: 'aura-io.u.app-cache', Labels: ownershipMetadata({ systemId: OTHER, kind: 'volume', logical: 'aura-io.u.app-cache' }) });
  d.volumes.push({ Name: 'aura-io.x.app-other', Labels: {} });
  const rec = recordingDocker(d);
  const inv = offlineInventory('/data', { engine: dockerOwnershipEngine(rec.cli), self: TOOL,
    read: (f) => { if (f === '/data/aura/system.json') return JSON.stringify({ systemId: OWN }); throw new Error('ENOENT'); }, fs: manifestFs() });
  const it = Object.fromEntries(inv.claim.items.map((i) => [i.name, i]));
  assert.deepEqual(it['aura-io.x.app-data'].evidence, ['per-app-volume-of:io.x.app/data']);
  assert.equal(it['aura-io.x.app-data'].refusal, undefined, 'claimable: the migration copies it');
  assert.equal(it['aura-io.x.app-data'].change, 'record');
  assert.equal(it['aura-io.u.app-cache'], undefined, 'another installation\'s volume is never a legacy claim item');
  assert.ok(inv.foreign.some((f) => f.name === 'aura-io.u.app-cache'));
  assert.equal(it['aura-io.x.app-other'].refusal?.code, 'no-evidence', 'only the declared name is evidenced');
  // Even asked for explicitly, the foreign one carries no per-app evidence and is refused.
  const res = createContainerResolver({ systemId: OWN, engine: dockerOwnershipEngine(rec.cli), self: TOOL, selfRole: 'tool' });
  const p = res.adoptPreview({ refs: ['volume:aura-io.u.app-cache'], evidence: { perAppVolumes: ['io.u.app/cache'] } });
  assert.deepEqual(p.items[0].evidence, []);
  assert.ok(p.items[0].refusal);
  assertReadOnly(rec.calls);
});
