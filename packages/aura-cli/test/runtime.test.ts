// Phase 5 stream R: `aura runtime` (commands/runtime.ts) and `aura dev new`'s
// runtime choice (commands/dev.ts): `key=value` parsing, the list rows and
// the capability wording, and that a new app's manifest names no runtime
// unless one was chosen (it follows the Runtime Settings default, Q18).
//
//   pnpm --filter @aura/cli test   (via node tools/run-tests.mjs --only=aura-cli)
import './helpers/dev-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Command } from 'commander';
import { capabilityText, featureText, guardLines, parseAssignments, printInventory, refusalKind, registerRuntime, reportRows, runtimeRows, type MigrationReportView, type RuntimesState } from '../src/commands/runtime.js';
import { manifestFromConfig, printRuntimeRequirements, registerDev } from '../src/commands/dev.js';
import { AppManifestSchema, requirementsOf } from '@aura/core';

test('set: key=value pairs, values kept as strings for the schema', () => {
  assert.deepEqual(parseAssignments(['placement=master', 'groups=a,b', 'x=']), { placement: 'master', groups: 'a,b', x: '' });
  assert.throws(() => parseAssignments(['placement']), /expected <key>=<value>/);
  assert.throws(() => parseAssignments(['=master']), /expected <key>=<value>/);
});

test('capabilities read for people: a missing fail-closed one says so', () => {
  assert.equal(capabilityText('privateHomeSession', false), 'no, fails closed');
  assert.equal(capabilityText('readOnlyBinds', false), 'no, fails closed');
  assert.equal(capabilityText('sidecars', false), 'no, fails closed');
  assert.equal(capabilityText('survivesShellRestart', false), 'no', 'a fact, never a need');
  assert.equal(capabilityText('mounts', true), 'yes');
  assert.equal(capabilityText('isolation', 'ptrace'), 'ptrace');
});

test('ls rows: enabled, default, health, apps and instances per runtime', () => {
  const s = {
    default: 'container', trusted: true, useProotEnv: 'true', overrides: [], pending: [], migration: { d75: null },
    runtimes: [
      { id: 'container', title: 'Container', isDefault: true, enabled: true, health: { status: 'ok' }, instances: [{}] },
      { id: 'proot', title: 'PRoot', isDefault: false, enabled: false, health: { status: 'unavailable' }, instances: [] },
    ],
    installations: [
      { appId: 'a', runtime: 'container' }, { appId: 'b', runtime: 'container' }, { appId: 'c', runtime: 'proot', error: { code: 'x', message: 'y' } },
    ],
  } as unknown as RuntimesState;
  const rows = runtimeRows(s);
  assert.deepEqual(rows.map((r) => [r['RUNTIME'], r['APPS'], r['INSTANCES']]), [['container', '2', '1'], ['proot', '0', '0']]);
  assert.match(rows[0]!['DEFAULT']!, /\*/);
  assert.match(rows[1]!['HEALTH']!, /unavailable/);
});

test('the command tree: ls, show, set, enable, disable, default, check, override ls|rm, migrate; D121 ownership, adopt, gc, migration', () => {
  const program = new Command();
  registerRuntime(program);
  const rt = program.commands.find((c) => c.name() === 'runtime')!;
  assert.deepEqual(rt.commands.map((c) => c.name()).sort(),
    ['adopt', 'check', 'default', 'disable', 'enable', 'gc', 'ls', 'migrate', 'migration', 'override', 'ownership', 'set', 'show']);
  const mig = rt.commands.find((c) => c.name() === 'migration')!;
  assert.ok(['--accept', '--report', '--decide'].every((f) => mig.options.some((o) => o.long === f)), 'migration --accept --report --decide');
  const gc = rt.commands.find((c) => c.name() === 'gc')!;
  assert.ok(gc.options.some((o) => o.long === '--dry-run') && gc.options.some((o) => o.long === '--apply'), 'gc --dry-run, --apply');
  const adopt = rt.commands.find((c) => c.name() === 'adopt')!;
  assert.deepEqual(adopt.options.map((o) => o.long).filter((l) => ['--preview', '--legacy', '--apply'].includes(l!)).sort(), ['--apply', '--legacy', '--preview']);
  // D121 O9/O11: the D-4 inventory runs read-only without a shell (the release ctl container).
  for (const name of ['ownership', 'adopt', 'gc']) {
    const c = rt.commands.find((x) => x.name() === name)!;
    assert.ok(c.options.some((o) => o.long === '--offline') && c.options.some((o) => o.long === '--data'), `${name} --offline --data`);
  }
  assert.deepEqual(rt.commands.find((c) => c.name() === 'override')!.commands.map((c) => c.name()).sort(), ['ls', 'rm', 'set']);
  const migrate = rt.commands.find((c) => c.name() === 'migrate')!;
  assert.ok(migrate.options.some((o) => o.long === '--report'), 'migrate --report');
});

test('dev new writes no sandbox unless one is chosen; --sandbox has no default', () => {
  const base = { appId: 'com.example.hello', name: 'Hello', shape: 'activity' as const, instanceMode: 'single' as const, tools: [], scope: 'user' as const };
  assert.equal('sandbox' in manifestFromConfig(base), false, 'follows the Runtime Settings default');
  assert.equal(manifestFromConfig({ ...base, sandbox: 'proot' })['sandbox'], 'proot');
  assert.equal(manifestFromConfig({ ...base, sandbox: 'container' })['sandbox'], 'container');
  const program = new Command();
  registerDev(program);
  const dnew = program.commands.find((c) => c.name() === 'dev')!.commands.find((c) => c.name() === 'new')!;
  const opt = dnew.options.find((o) => o.long === '--sandbox')!;
  assert.equal(opt.defaultValue, undefined);
});

/** Console output of `fn`, ANSI colours stripped. */
async function captured(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const saved = [console.log, console.error, console.warn];
  console.log = console.error = console.warn = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try { await fn(); } finally { [console.log, console.error, console.warn] = saved; }
  // eslint-disable-next-line no-control-regex
  return lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
}

test('dev validate: the runtime requirements, checked against each enabled local runtime, with suggest and A6 notes', async () => {
  const manifest = AppManifestSchema.parse({
    id: 'org.v.app', name: 'V', version: '1.0.0', sandbox: 'proot', tools: ['docker'],
    services: [{ name: 'db', image: 'redis:7', publish: [{ host: 9000, container: 90 }] }],
  });
  const posted: unknown[] = [];
  const client = {
    get: async () => ({ runtimes: [{ id: 'container', enabled: true }, { id: 'proot', enabled: true }, { id: 'gvisor', enabled: false }] }),
    post: async (_p: string, body: { runtime: string }) => {
      posted.push(body);
      return body.runtime === 'container' ? { ok: true, missing: [] } : { ok: false, missing: ['sidecars'], suggest: ['container'] };
    },
  } as never;
  const out = await captured(() => printRuntimeRequirements([{ manifest, req: requirementsOf(manifest) }], client));
  assert.match(out, /Runtime requirements/);
  assert.match(out, /org\.v\.app \(sandbox: proot\): hostFilesystem, sidecars/);
  assert.match(out, /host filesystem \(A4\): tools: docker, services\[db\]\.publish/);
  assert.match(out, /note: services\[db\]\.publish: .*informational/);
  assert.match(out, /container: ok/);
  assert.match(out, /proot: missing sidecars; it could run on: container/);
  assert.doesNotMatch(out, /gvisor/, 'only enabled runtimes are checked');
  assert.deepEqual(posted, [
    { runtime: 'container', requirements: { needs: { sidecars: true, hostFilesystem: true } } },
    { runtime: 'proot', requirements: { needs: { sidecars: true, hostFilesystem: true } } },
  ]);
});

test('dev validate: without a reachable AuraOS the requirements print, unchecked', async () => {
  const manifest = AppManifestSchema.parse({ id: 'org.v.plain', name: 'P', version: '1.0.0' });
  const client = { get: async () => { throw new Error('connect ECONNREFUSED'); }, post: async () => { throw new Error('unreachable'); } } as never;
  const out = await captured(() => printRuntimeRequirements([{ manifest, req: requirementsOf(manifest) }], client));
  assert.match(out, /org\.v\.plain: nothing beyond the basics/);
  assert.match(out, /runtimes: not checked \(no AuraOS reachable\)/);
});

test('refusals say what kind of no they are (D100 §17): category first, else the code', () => {
  assert.equal(refusalKind({ category: 'PERMISSION_DENIED' }), 'not authorized');
  assert.equal(refusalKind({ category: 'UNSUPPORTED_FEATURE' }), 'not supported');
  assert.equal(refusalKind({ category: 'RESTART_REQUIRED' }), 'restart required');
  assert.equal(refusalKind({ category: 'RUNTIME_UNAVAILABLE' }), 'temporarily failed');
  assert.equal(refusalKind({ category: 'ENFORCEMENT_FAILED' }), 'not applied');
  assert.equal(refusalKind({ category: 'unsupported-feature' }), 'not supported', 'the kernel\'s kebab-case');
  assert.equal(refusalKind({ category: 'restart-required' }), 'restart required');
  assert.equal(refusalKind({ error: 'capability-missing' }), 'not supported');
  assert.equal(refusalKind({ error: 'conflict' }), 'temporarily failed');
  assert.equal(refusalKind({ error: 'invalid-request' }), null);
});

test('features read for people; advisory stays visible as a constraint, never "enforced"', () => {
  assert.equal(featureText({ id: 'tools.liveRevoke', support: 'conditional', applyMode: 'live', constraints: { enforcement: 'advisory' } }),
    'conditional, live, enforcement: advisory');
  assert.equal(featureText({ id: 'mount.live', support: 'supported' }), 'supported');
});

test('migrate --report rows: before, the D75 row, what is recorded and what a start does now', () => {
  const r = {
    d75: '2026-11-26T12:00:00.000Z', env: { useProotEnv: 'true', rootfsPresent: true }, reports: [],
    installations: [
      { appId: 'a', installationId: 'i-a', sandbox: 'omitted', legacy: 'proot-master', decision: 'override', reason: '',
        override: { installationId: 'i-a', runtime: 'proot', source: 'migration', recordedAt: 'x' }, pending: null, current: { runtime: 'proot', source: 'migration' } },
      { appId: 'b', installationId: 'i-b', sandbox: 'omitted', legacy: 'master-direct', decision: 'incompatible', reason: '', override: null,
        pending: { installationId: 'i-b', appId: 'b', legacy: 'master-direct', reason: 'master-direct', sandbox: 'omitted', recordedAt: 'x' },
        current: { runtime: null, source: null, error: { code: 'runtime-decision-needed', message: 'm' } } },
    ],
  } as MigrationReportView;
  const rows = reportRows(r);
  assert.deepEqual([rows[0]!['RECORDED'], rows[0]!['NOW']], ['migration → proot', 'proot (migration)']);
  assert.match(rows[1]!['RECORDED']!, /decision open \(master-direct\)/);
  assert.match(rows[1]!['NOW']!, /runtime-decision-needed/);
});

test('D121 inventory text: the claim with evidence, the unreferenced ambiguous (never touched), foreign, the GC dry run', () => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try {
    printInventory({
      v: 1, inventoryId: 'inv1', runtime: 'container', systemId: 'S', scope: 'abcd1234', basis: 'offline',
      guard: { state: 'ok', conflicts: [] }, counts: { owned: 0, foreign: 1, ambiguous: 3 },
      claim: { planId: 'p1', runtime: 'container', guard: 'ok', adoptable: 1, notFound: [], items: [
        { ref: 'container:a', name: 'aura-io.x.app-1', kind: 'instance', current: { class: 'ambiguous', reason: 'unlabelled' }, evidence: ['runtime-dir:io.x.app-1'], dependencies: [], change: 'recreate' },
        { ref: 'container:b', name: 'aura-io.gone.app-9', kind: 'instance', current: { class: 'ambiguous', reason: 'unlabelled' }, evidence: [], dependencies: [], change: 'recreate', refusal: { code: 'no-evidence', message: 'x' } },
        { ref: 'container:c', name: 'aura-io.x.app-2', kind: 'instance', current: { class: 'ambiguous', reason: 'unlabelled' }, evidence: ['runtime-dir:io.x.app-2'], dependencies: [], change: 'recreate', refusal: { code: 'runtime-ownership-collision', message: 'scope' } },
      ] },
      unreferenced: [{ ref: 'container:b', name: 'aura-io.gone.app-9', kind: 'instance', reason: 'unlabelled', state: 'exited', why: 'never touched' }],
      owned: [], collisions: [], foreign: [{ ref: 'container:f', name: 'aura-9f9f9f9f-shell', kind: 'shell', systemId: 'T', state: 'running' }],
      gc: { planId: 'g1', runtime: 'container', guard: 'ok', items: [], protected: [], skipped: { foreign: 1, ambiguous: 3 } },
      evidence: { instances: 2, users: 1, sources: { 'runtime-dir': 2 } },
    });
  } finally { console.log = log; }
  const text = lines.join('\n');
  assert.match(text, /inventory inv1 \(offline\)/);
  assert.match(text, /1 of 3 ambiguous resource\(s\) would become this installation's/);
  assert.match(text, /runtime-dir:io\.x\.app-1/);
  assert.match(text, /refused \(1\)[\s\S]*runtime-ownership-collision/);
  assert.match(text, /Ambiguous, not referenced[\s\S]*aura-io\.gone\.app-9/);
  assert.match(text, /Foreign[\s\S]*aura-9f9f9f9f-shell/);
  assert.match(text, /GC dry run[\s\S]*0 would be deleted/);
});

test('R-4 guard text: a scope mismatch names both scopes, each failed witness and the redeclare commands; ok and conflicts unchanged', () => {
  assert.deepEqual(guardLines({ state: 'ok', conflicts: [] }), []);
  const conflict = guardLines({ state: 'duplicate-identity', conflicts: [{ ref: 'container:x', kind: 'shell', kindKnown: true, name: 'aura-1a2b3c4d-shell-copy', class: 'owned', reason: 'verified' }] });
  assert.equal(conflict.length, 1);
  assert.match(conflict[0]!, /conflict: aura-1a2b3c4d-shell-copy/);
  const text = guardLines({ state: 'scope-mismatch', conflicts: [], scope: { expected: 'abcd1234', declared: 'deadbeef', failures: [
    { witness: 'W1', detail: 'AURA_DOCKER_NETWORK is aura-deadbeef-net, the derived shared network is aura-abcd1234-net' },
    { witness: 'W2', detail: 'this shell container is aura-deadbeef-shell, the derived name is aura-abcd1234-shell' },
  ] } }).join('\n');
  assert.match(text, /declares scope deadbeef, this systemId derives scope abcd1234/);
  assert.match(text, /W1: AURA_DOCKER_NETWORK is aura-deadbeef-net/);
  assert.match(text, /W2: this shell container is aura-deadbeef-shell/);
  assert.match(text, /release-ctl\.sh env --redeclare --confirm redeclare/);
  assert.match(text, /identity-env\.sh --redeclare-from/);
  assert.match(guardLines({ state: 'scope-mismatch', conflicts: [], scope: { expected: 'abcd1234', declared: null, failures: [{ witness: 'W3', detail: 'x' }] } }).join('\n'), /declares scope unknown/);
});
