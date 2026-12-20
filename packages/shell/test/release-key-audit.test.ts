// Owner R-2 K1: the shell's key-set audit (lib/release/releaseAdmin.ts auditKeySet) over the real
// os/release/activate.mjs and a temp data root: boot, status read, build and activation audit every
// change of the release trust set; a build/activation is refused while a change cannot be audited.
//
//   node tools/run-tests.mjs --only=shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CallerPrincipal } from '../src/lib/access/identify.ts';
import {
  auditKeySet, getStatus, postActivate, postBuild, postConvert, postRollback, releaseActivator, reportReleaseJobs, resetKeyAuditBackoff, type ActivationModule, type ReleaseAdminDeps,
} from '../src/lib/release/releaseAdmin.ts';
import type { OwnerActor } from '../src/lib/approvals/admin.ts';

const ROOT = new URL('../../../', import.meta.url).pathname;
const A = await import(join(ROOT, 'os/release/activate.mjs')) as ActivationModule & { trustKey(d: string, o: { pem: string; by?: string }): { keyId: string } };
const JOB = '2026-11-27T12-00-00-000Z';
const AID = 'main-aaaaaaaaaaaa-11111111';

const pem = (): string => generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();

interface Fake { deps: ReleaseAdminDeps; rows: Array<{ action: string; detail?: Record<string, unknown> }>; ownerAudits: string[]; builds: number; data: string; failAudit: boolean }

function fake(o: { recordAudit?: boolean } = {}): Fake {
  resetKeyAuditBackoff();
  const data = mkdtempSync(join(tmpdir(), 'aura-keyaudit-'));
  const tree = join(data, 'releases', AID);
  mkdirSync(join(tree, 'os/release-keys'), { recursive: true });
  writeFileSync(join(tree, 'os/release-keys/aura.pub'), pem());
  writeFileSync(join(tree, '.complete'), 'x\n');
  mkdirSync(join(data, 'aura/release'), { recursive: true });
  writeFileSync(join(data, 'aura/release/pointer.json'), JSON.stringify({ v: 1, current: AID, previous: null, switchedAt: 'x', jobId: JOB }));
  writeFileSync(join(data, 'aura/release/source.json'), JSON.stringify({ url: 'file:///src' }));
  process.env['AURA_DATA_DIR'] = data; // postBuild reads source.json through core releasePaths.dataLayout()
  const f: Fake = { rows: [], ownerAudits: [], builds: 0, data, failAudit: false, deps: null as unknown as ReleaseAdminDeps };
  const actor: OwnerActor = { by: { kind: 'user', userId: 'default' } as never, detail: {} };
  const principal: CallerPrincipal = { kind: 'operator', verification: 'verified' } as never;
  f.deps = {
    dataDir: data,
    developerMode: () => false,
    activation: async () => A,
    trustedTree: () => tree,
    updater: () => ({ isRunning: () => false, readJob: () => null, startBuild: () => { f.builds++; return { ok: true, jobId: JOB }; } }) as never,
    channel: async () => 'main',
    securityPolicy: async () => 'follow-signed',
    authenticate: async () => principal,
    ownerAction: async () => actor,
    audit: async (_a, action) => { f.ownerAudits.push(action); },
    ...(o.recordAudit === false ? {} : { recordAudit: async (action: string, opts: { detail?: Record<string, unknown> }) => {
      if (f.failAudit) throw new Error('audit store down');
      f.rows.push({ action, ...(opts.detail ? { detail: opts.detail } : {}) });
    } }),
    plannedRestart: async () => ({ ok: true, job: { id: JOB } }),
    convertSource: () => ({ ok: true, head: 'h'.repeat(40) }),
    incompatibleApps: () => [],
    acceptWrites: () => undefined,
    switchSystemApps: async () => undefined,
    notify: async () => undefined,
  };
  return f;
}

const ctx = { request: new Request('http://shell/api/admin/release/x', { method: 'POST' }), cookies: {} as never };

test('boot: the first set is a baseline row; the record is written after it', async () => {
  const f = fake();
  await reportReleaseJobs(f.deps, { maxPolls: 0 });
  assert.deepEqual(f.rows.map((r) => r.action), ['release.keys-baseline']);
  assert.ok(existsSync(join(f.data, 'aura/release/keys-audited.json')));
  await reportReleaseJobs(f.deps, { maxPolls: 0 });
  assert.equal(f.rows.length, 1, 'no change, no row');
});

test('a host key change by hand is audited on the next status read (release.trusted-keys)', async () => {
  const f = fake();
  await auditKeySet(f.deps);
  mkdirSync(join(f.data, 'aura/release/trusted-keys'), { recursive: true });
  const p = pem();
  writeFileSync(join(f.data, 'aura/release/trusted-keys/e2e-c.pub'), p);
  const r = await getStatus(f.deps);
  assert.equal(r.status, 200);
  assert.deepEqual(f.rows.map((x) => x.action), ['release.keys-baseline', 'release.trusted-keys']);
  assert.equal((f.rows[1]!.detail!['added'] as unknown[]).length, 1);
});

test('build: the change is audited BEFORE the build starts; a failing audit refuses the build (503) and re-audits later', async () => {
  const f = fake();
  await auditKeySet(f.deps);
  A.trustKey(f.data, { pem: pem(), by: 'alice' });
  f.failAudit = true;
  const refused = await postBuild(ctx, f.deps, {});
  assert.equal(refused.status, 503);
  assert.equal((await refused.json() as { error: string }).error, 'key-audit-failed');
  assert.equal(f.builds, 0, 'nothing built with an unaudited trust change');
  assert.ok(f.ownerAudits.includes('release.build'), 'the refused build is audited');
  f.failAudit = false;
  const ok = await postBuild(ctx, f.deps, {});
  assert.equal(ok.status, 202);
  assert.equal(f.builds, 1);
  const tk = f.rows.filter((x) => x.action === 'release.trusted-keys');
  assert.equal(tk.length, 1, 'audited exactly once, after the failure');
  assert.equal((tk[0]!.detail!['hostCommands'] as Array<{ by: string }>)[0]!.by, 'alice');
});

test('activation: a failing key audit refuses before the preflight', async () => {
  const f = fake();
  await auditKeySet(f.deps);
  A.trustKey(f.data, { pem: pem() });
  f.failAudit = true;
  const r = await postActivate(ctx, f.deps, { releaseId: AID });
  assert.equal(r.status, 503);
  assert.equal((await r.json() as { error: string }).error, 'key-audit-failed');
});

test('concurrent callers audit one change once; without recordAudit (or an older release module) nothing happens', async () => {
  const f = fake();
  await auditKeySet(f.deps);
  A.trustKey(f.data, { pem: pem() });
  const n = await Promise.all([auditKeySet(f.deps), auditKeySet(f.deps), getStatus(f.deps)]);
  assert.equal(f.rows.filter((x) => x.action === 'release.trusted-keys').length, 1, `rows ${JSON.stringify(n.slice(0, 2))}`);
  const g = fake({ recordAudit: false });
  assert.equal(await auditKeySet(g.deps), 0);
  const old = fake();
  const { keyAuditPlan: _p, writeKeyAuditRecord: _w, ...olderModule } = A;
  old.deps.activation = async () => olderModule as ActivationModule;
  assert.equal(await auditKeySet(old.deps), 0);
  assert.equal(old.rows.length, 0);
});

test('rollback audits without refusing (recovery path); convert and the system-patch activation refuse an unaudited change', async () => {
  const f = fake();
  await auditKeySet(f.deps);
  A.trustKey(f.data, { pem: pem() });
  f.failAudit = true;
  const conv = await postConvert(ctx, { ...f.deps, trustedTree: () => null }, { clean: true, head: 'h'.repeat(40) }, 'desktop');
  assert.equal(conv.status, 503);
  const pa = await releaseActivator(f.deps).activate({ releaseId: AID, when: 'next-start' } as never);
  assert.equal(pa.ok, false);
  assert.match(String((pa as { reason?: string }).reason), /audited/);
  const rb = await postRollback(ctx, f.deps, {});
  assert.notEqual(rb.status, 503, 'a rollback is never refused for the audit');
  f.failAudit = false;
  await auditKeySet(f.deps, { strict: true });
  const row = f.rows.find((x) => x.action === 'release.trusted-keys');
  assert.ok(row, 'the change is audited once the store is back');
  assert.equal(typeof row!.detail!['plan'], 'string', 'each row names its plan');
});

test('after a failure, status reads back off (no row per poll); a strict caller still audits', async () => {
  const f = fake();
  await auditKeySet(f.deps);
  A.trustKey(f.data, { pem: pem() });
  f.failAudit = true;
  assert.equal(await auditKeySet(f.deps), 0);
  f.failAudit = false;
  assert.equal(await auditKeySet(f.deps), 0, 'backing off');
  assert.equal(await auditKeySet(f.deps, { strict: true }), 1);
});
