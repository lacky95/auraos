// D60: the system mode (lib/systemMode.ts) and its routes' refusals that need
// no owner: the default and the overrides, the clean-tree listing, the patch
// export, the automatic clean-up to a dev/<date> branch, and the Developer
// Mode gate of `aura dev rebuild|restart`.
//
//   node tools/run-tests.mjs --only=shell
// @security-test system-mode
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operatorRequestSubject } from '@aura/core/setup-tickets';
import {
  DEFAULT_SYSTEM_MODE, devBackupsDir, exportPatches, migrateSystemModeFile, moveToDevBranch, pruneDevBackups, systemMode,
  systemModeFile, systemModeState, workspaceTree, writeSystemMode,
} from '../src/lib/systemMode.ts';
import { PUT as systemModePut } from '../src/pages/api/admin/system-mode.ts';
import { POST as devRestartPost } from '../src/pages/api/admin/dev/restart.ts';

let root: string;
let ws: string;
const saved = { data: process.env['AURA_DATA_DIR'], ws: process.env['AURA_WORKSPACE_DIR'], mode: process.env['AURA_SYSTEM_MODE'] };

/** Where core keeps the services (auth/owner.ts). */
const AUTH_SERVICES_GLOBAL_KEY = '__auraAuthServices';
const git = (...args: string[]) => execFileSync('git', ['-C', ws, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { encoding: 'utf-8' }).trim();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aura-sysmode-'));
  ws = join(root, 'ws');
  mkdirSync(ws);
  process.env['AURA_DATA_DIR'] = join(root, 'data');
  process.env['AURA_WORKSPACE_DIR'] = ws;
  delete process.env['AURA_SYSTEM_MODE'];
  git('init', '-q', '-b', 'main');
  writeFileSync(join(ws, 'a.txt'), 'one\n');
  writeFileSync(join(ws, '.gitignore'), 'node_modules/\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'release');
  git('remote', 'add', 'origin', 'https://example.invalid/aura.git');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  for (const [k, v] of [['AURA_DATA_DIR', saved.data], ['AURA_WORKSPACE_DIR', saved.ws], ['AURA_SYSTEM_MODE', saved.mode]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

function dirty(): void {
  writeFileSync(join(ws, 'a.txt'), 'two\n');                      // uncommitted
  writeFileSync(join(ws, 'b.txt'), 'local\n');
  git('add', 'b.txt');
  git('commit', '-q', '-m', 'local work');                          // a local commit
  writeFileSync(join(ws, 'new.txt'), 'untracked\n');               // untracked
  mkdirSync(join(ws, 'node_modules'));
  writeFileSync(join(ws, 'node_modules', 'x.js'), 'ignored\n');    // ignored: never listed, never touched
}

test('the mode: normal by default (Phase 6), the switch file, AURA_SYSTEM_MODE may only tighten (D117.10)', () => {
  assert.equal(DEFAULT_SYSTEM_MODE, 'normal');
  assert.deepEqual(systemModeState(), { mode: 'normal', configured: null, env: null, default: 'normal', normalEnforced: false, release: null });
  writeSystemMode('normal');
  assert.equal(readFileSync(systemModeFile(), 'utf8'), 'normal\n');
  assert.equal(systemModeState().mode, 'normal');
  assert.equal(systemMode(), 'normal', 'a write drops the cache');
  process.env['AURA_SYSTEM_MODE'] = 'developer';
  assert.deepEqual([systemModeState().mode, systemModeState().env, systemModeState().configured, systemModeState().envIgnored], ['normal', 'developer', 'normal', true],
    'D117.10: the host variable never turns Developer Mode on');
  assert.equal(systemMode(Date.now() + 10_000), 'normal');
  writeSystemMode('developer');
  assert.deepEqual([systemModeState().mode, systemModeState().envIgnored], ['developer', undefined], 'the owner\'s switch decides');
  process.env['AURA_SYSTEM_MODE'] = 'normal';
  assert.deepEqual([systemModeState().mode, systemMode(Date.now() + 20_000)], ['normal', 'normal'], 'normal on the host tightens a developer file');
  writeSystemMode('normal');
  process.env['AURA_SYSTEM_MODE'] = 'bogus';
  assert.equal(systemModeState().mode, 'normal', 'an invalid override is ignored');
  writeFileSync(systemModeFile(), 'root\n');
  delete process.env['AURA_SYSTEM_MODE'];
  assert.equal(systemModeState().mode, 'normal', 'an invalid file falls back to the default');
});

test('writing the mode: a full disk or a kill leaves the old value, never an empty file (a checkout would start in Developer Mode)', () => {
  writeSystemMode('normal');
  const next = `${systemModeFile()}.new`;
  symlinkSync('/dev/full', next);
  assert.throws(() => writeSystemMode('developer'), /ENOSPC/);
  assert.equal(readFileSync(systemModeFile(), 'utf8'), 'normal\n');
  assert.equal(systemMode(), 'normal');
  assert.equal(existsSync(next), false, 'nothing left beside it');

  // Killed between the write and the rename: a process of its own, SIGKILL at the rename.
  const lib = new URL('../src/lib/systemMode.ts', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    fs.renameSync = () => process.kill(process.pid, 'SIGKILL'); syncBuiltinESMExports();
    (await import(${JSON.stringify(lib)})).writeSystemMode('developer');`], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(readFileSync(next, 'utf8'), 'developer\n', 'killed right there');
  assert.equal(readFileSync(systemModeFile(), 'utf8'), 'normal\n');
  assert.equal(migrateSystemModeFile(), null, 'the next start changes nothing');
  writeSystemMode('developer');
  assert.equal(readFileSync(systemModeFile(), 'utf8'), 'developer\n', 'a leftover is written over');
});

test('Phase 6 migration (D60): a checkout install without a mode gets developer, audited once; set files and release trees are untouched', async () => {
  const audits: Array<Record<string, unknown>> = [];
  const audit = async (e: Record<string, unknown>) => { audits.push(e); };
  // An existing (or Developer-layout) install: no file, /workspace a git checkout.
  assert.deepEqual(migrateSystemModeFile(audit), { mode: 'developer', reason: 'no-file', workspace: ws });
  assert.equal(readFileSync(systemModeFile(), 'utf8'), 'developer\n');
  assert.equal(systemMode(), 'developer', 'its mode never changes');
  assert.deepEqual(audits.map((a) => [a['action'], (a['by'] as { kind: string }).kind, a['outcome']]), [['system-mode.migrated', 'system', 'ok']]);
  assert.equal(migrateSystemModeFile(audit), null, 'idempotent: the file is set now');
  assert.equal(audits.length, 1);

  // The owner's choice is never touched.
  writeSystemMode('normal');
  assert.equal(migrateSystemModeFile(audit), null);
  assert.equal(systemMode(), 'normal');

  // An invalid file read as the old default (developer): rewritten to it.
  writeFileSync(systemModeFile(), 'root\n');
  assert.equal(migrateSystemModeFile(audit)?.reason, 'invalid-file');
  assert.equal(systemMode(), 'developer');

  // A worktree checkout (.git is a file) counts as a checkout too.
  rmSync(systemModeFile());
  rmSync(join(ws, '.git'), { recursive: true, force: true });
  writeFileSync(join(ws, '.git'), 'gitdir: /elsewhere\n');
  assert.equal(migrateSystemModeFile()?.mode, 'developer');

  // A release tree (Normal layout, no .git): nothing written, the default holds.
  rmSync(systemModeFile());
  rmSync(join(ws, '.git'));
  assert.equal(migrateSystemModeFile(audit), null);
  assert.equal(existsSync(systemModeFile()), false);
  assert.equal(systemMode(Date.now() + 10_000), 'normal');

  // AURA_SYSTEM_MODE does not stop the record of the old default; the env still wins.
  process.env['AURA_SYSTEM_MODE'] = 'normal';
  git('init', '-q');
  assert.equal(migrateSystemModeFile(() => Promise.reject(new Error('no audit store')))?.mode, 'developer', 'a failing audit never fails it');
  assert.equal(systemModeState().mode, 'normal');
});

test('workspaceTree: clean at the release; lists uncommitted, untracked and local commits, never ignored files', () => {
  const clean = workspaceTree();
  assert.equal(clean.clean, true);
  assert.equal(clean.branch, 'main');
  assert.equal(clean.release?.ref, 'origin/main');
  dirty();
  const t = workspaceTree();
  assert.equal(t.clean, false);
  assert.deepEqual(t.uncommitted, ['a.txt']);
  assert.deepEqual(t.untracked, ['new.txt']);
  assert.deepEqual(t.localCommits.map((c) => c.subject), ['local work']);
  assert.deepEqual(t.counts, { uncommitted: 1, untracked: 1, localCommits: 1 });
});

test('workspaceTree: no fetched remote main means no release, and no git means no tree', () => {
  git('update-ref', '-d', 'refs/remotes/origin/main');
  assert.equal(workspaceTree().release, null);
  rmSync(join(ws, '.git'), { recursive: true, force: true });
  assert.equal(workspaceTree().git, false);
});

test('exportPatches: commits as format-patch files, uncommitted and untracked diffs, a README; the tree is unchanged', () => {
  dirty();
  const before = execFileSync('git', ['-C', ws, 'status', '--porcelain'], { encoding: 'utf-8' });
  const out = exportPatches();
  assert.ok(out.dir.startsWith(join(root, 'data', 'aura', 'dev-patches')));
  assert.deepEqual(out.files.map((f) => f.replace(/^commits\/0001-.*$/, 'commits/0001')).sort(), ['README.txt', 'commits/0001', 'uncommitted.diff', 'untracked.diff']);
  assert.match(readFileSync(join(out.dir, 'uncommitted.diff'), 'utf8'), /^\+two$/m);
  assert.match(readFileSync(join(out.dir, 'untracked.diff'), 'utf8'), /new\.txt[\s\S]*\+untracked/);
  assert.doesNotMatch(readFileSync(join(out.dir, 'untracked.diff'), 'utf8'), /node_modules/);
  assert.equal(execFileSync('git', ['-C', ws, 'status', '--porcelain'], { encoding: 'utf-8' }), before);
});

test('moveToDevBranch: everything on dev/<date>, a backup, main reset to the release, ignored files kept', () => {
  dirty();
  const release = git('rev-parse', 'refs/remotes/origin/main');
  const r = moveToDevBranch(new Date('2026-11-25T18:30:05Z'));
  assert.equal(r.branch, 'dev/2026-11-25T18-30-05');
  assert.equal(git('rev-parse', 'HEAD'), release, 'reset to the release');
  assert.equal(git('symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(git('status', '--porcelain'), '', 'clean');
  assert.equal(readFileSync(join(ws, 'a.txt'), 'utf8'), 'one\n');
  assert.ok(existsSync(join(ws, 'node_modules', 'x.js')), 'ignored files stay');
  // The branch holds all of it.
  assert.equal(git('show', `${r.branch}:a.txt`), 'two');
  assert.equal(git('show', `${r.branch}:b.txt`), 'local');
  assert.equal(git('show', `${r.branch}:new.txt`), 'untracked');
  assert.ok(existsSync(join(r.backup, 'dev.bundle')));
  assert.ok(existsSync(join(r.backup, 'patches', 'README.txt')));
  assert.equal(workspaceTree().clean, true);
  assert.throws(() => moveToDevBranch(new Date('2026-11-25T18:30:05Z')), /exists already/);
});

test('moveToDevBranch: on another branch, main\'s own commits are kept on a branch too', () => {
  writeFileSync(join(ws, 'm.txt'), 'main work\n');
  git('add', 'm.txt');
  git('commit', '-q', '-m', 'main work');
  git('checkout', '-q', '-b', 'feature', 'refs/remotes/origin/main');
  writeFileSync(join(ws, 'f.txt'), 'feature\n');
  const r = moveToDevBranch(new Date('2026-11-25T19:00:00Z'));
  assert.equal(r.mainBranch, 'dev/2026-11-25T19-00-00-main');
  assert.equal(git('show', `${r.mainBranch}:m.txt`), 'main work');
  assert.equal(git('symbolic-ref', '--short', 'HEAD'), 'main');
});

test('moveToDevBranch: refused without a known release', () => {
  git('update-ref', '-d', 'refs/remotes/origin/main');
  writeFileSync(join(ws, 'a.txt'), 'two\n');
  assert.throws(() => moveToDevBranch(), /no release commit is known/);
  assert.equal(readFileSync(join(ws, 'a.txt'), 'utf8'), 'two\n', 'nothing changed');
});

test('pruneDevBackups: only backups older than 30 days go', () => {
  const now = new Date('2026-11-25T00:00:00Z');
  for (const [name, days] of [['old', 31], ['recent', 29]] as const) {
    const p = join(devBackupsDir(), name);
    mkdirSync(p, { recursive: true });
    const t = new Date(now.getTime() - days * 86_400_000);
    utimesSync(p, t, t);
  }
  assert.deepEqual(pruneDevBackups(now), ['old']);
  assert.deepEqual(readdirSync(devBackupsDir()), ['recent']);
});

const put = (body: unknown) => new Request('http://x/api/admin/system-mode', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

test('PUT system-mode: bad bodies are 400; switching off with a tree that differs is 409 with the list and the recommendations', async () => {
  const status = async (body: unknown) => (await systemModePut({ request: put(body) } as never) as Response).status;
  assert.equal(await status({ mode: 'root' }), 400);
  assert.equal(await status({ mode: 'normal', cleanup: 'reset' }), 400);
  assert.equal(await status({ mode: 'developer', cleanup: 'branch' }), 400);
  writeSystemMode('developer');
  dirty();
  const r = await systemModePut({ request: put({ mode: 'normal' }) } as never) as Response;
  assert.equal(r.status, 409);
  const body = await r.json() as { error: string; tree: { counts: unknown }; recommend: Array<{ step: string }> };
  assert.equal(body.error, 'tree-not-clean');
  assert.deepEqual(body.tree.counts, { uncommitted: 1, untracked: 1, localCommits: 1 });
  assert.deepEqual(body.recommend.map((s) => s.step), ['a', 'b', 'c']);
  assert.equal(systemModeState().mode, 'developer', 'the mode is unchanged');
});

// ── the plain switch-off, run (D80/D57): what is recorded after a restart that is not safe, and what the owner reads ──
type Report = { state: string; failed: Array<{ instanceId: string; appId: string; error: string; running: boolean }>; error?: Record<string, string> };
const DEV_ERROR = { error: 'mode-switch-unsafe', category: 'restart-required', message: 'core says so.', hint: 'core hint.' };
const REPORTS: Record<string, () => Report> = {
  unsafe: () => ({ state: 'unsafe', error: DEV_ERROR, failed: [
    { instanceId: 'com.aura.counter-2', appId: 'com.aura.counter', error: 'still runs', running: true },
    { instanceId: 'com.aura.notes-1', appId: 'com.aura.notes', error: 'did not start', running: false },
    { instanceId: 'com.aura.docs-3', appId: 'com.aura.docs', error: 'still runs', running: true }] }),
  unknown: () => ({ state: 'unknown', error: { ...DEV_ERROR, error: 'mode-switch-unverified', category: 'unavailable', message: 'Developer Mode is not turned off: not listed.' }, failed: [] }),
  incomplete: () => ({ state: 'incomplete', error: { ...DEV_ERROR, error: 'mode-switch-restart-failed' }, failed: [{ instanceId: 'com.aura.notes-1', appId: 'com.aura.notes', error: 'did not start', running: false }] }),
  throws: () => { throw new Error('runtime gone'); },
};
interface Answer { status: number; body: Record<string, string> & { ok: boolean; restart?: Report }; audits: Array<{ action: string; outcome?: string; detail?: Record<string, unknown> }> }

/** PUT { mode: 'normal' } as the host operator, with the lifecycle's answers given. */
async function switchOff(enforce: () => Report, needsBuild: () => unknown = () => null): Promise<Answer> {
  const g = globalThis as Record<string, unknown>;
  const keys = ['__aura_app_manager__', AUTH_SERVICES_GLOBAL_KEY] as const;
  const before = keys.map((k) => g[k]);
  const audits: Answer['audits'] = [];
  g[keys[0]] = {
    lifecycle: { enforceReadOnlyCode: async () => enforce(), prepareReadOnlyCode: async () => needsBuild(), modeSwitchRestartScope: async () => ({ complete: true, entries: [] }) },
    mounts: { revokeWritable: async () => [], workspaceMounts: () => [], remove: async () => undefined },
  };
  g[keys[1]] = {
    version: Number.MAX_SAFE_INTEGER, apiKeys: null, audit: { record: async (e: Answer['audits'][number]) => { audits.push(e); } },
    setupTickets: { claim: async () => ({ subject: operatorRequestSubject('PUT', '/api/admin/system-mode') }) },
  };
  try {
    const req = put({ mode: 'normal' });
    req.headers.set('x-aura-operator', 'code');
    const r = await systemModePut({ request: req } as never) as Response;
    return { status: r.status, body: await r.json() as Answer['body'], audits };
  } finally { keys.forEach((k, i) => { if (before[i] === undefined) delete g[k]; else g[k] = before[i]; }); }
}
const STAYS_ON = /Developer Mode (stays on|is not turned off)|turn Developer Mode off again/i;
const recorded = (): string | null => (existsSync(systemModeFile()) ? readFileSync(systemModeFile(), 'utf8') : null);
function record(raw: string | null): void {
  rmSync(systemModeFile(), { force: true });
  if (raw !== null) { mkdirSync(join(root, 'data', 'aura'), { recursive: true }); writeFileSync(systemModeFile(), raw); }
}

for (const [name, report] of Object.entries(REPORTS)) {
  test(`PUT normal from developer, the restart ${name}: 409, Developer Mode is back, the answer as before`, async () => {
    record('developer\n');
    const { status, body, audits } = await switchOff(report);
    assert.deepEqual([status, body.ok, body['mode'], recorded()], [409, false, 'developer', 'developer\n']);
    assert.match(body['message']!, / Developer Mode stays on \(nothing was converted, the checkout is unchanged; apps restarted so far keep read-only code\)\.$/);
    if (name === 'unsafe') assert.deepEqual([body['error'], body['hint'], body['message']!.startsWith('core says so. ')], ['mode-switch-unsafe', 'core hint.', true]);
    assert.deepEqual(audits.map((a) => [a.action, a.outcome, a.detail?.['before']]), [['system-mode.normal', 'failed', 'developer']]);
  });

  test(`PUT normal when Normal is recorded, or nothing valid, the restart ${name}: 409, Normal stays, and the answer says what is wrong`, async () => {
    for (const raw of ['normal\n', null, 'root\n']) {
      record(raw);
      const { status, body, audits } = await switchOff(report);
      assert.deepEqual([status, body.ok, body['mode'], recorded()], [409, false, 'normal', 'normal\n'], 'never developer, never no file');
      assert.equal(migrateSystemModeFile(), null, 'the next start keeps it');
      assert.doesNotMatch(JSON.stringify(body), STAYS_ON);
      assert.match(body['message']!, /^Normal mode stays recorded/);
      assert.deepEqual(audits.map((a) => [a.action, a.outcome]), [['system-mode.normal', 'failed']]);
      if (name === 'unsafe') {
        assert.equal(body['error'], 'mode-switch-unsafe');
        assert.match(body['message']!, /can still write the AuraOS system code: com\.aura\.counter-2, com\.aura\.docs-3\.$/, 'the ones that run, not the stopped one');
        assert.match(body['hint']!, /aura restart inst com\.aura\.counter-2; aura restart inst com\.aura\.docs-3\) or stop them \(aura stop inst com\.aura\.counter-2/);
      } else if (name === 'incomplete') {
        assert.equal(body['error'], 'mode-switch-restart-failed');
        assert.match(body['message']!, /no container can write .* are stopped: com\.aura\.notes-1\.$/);
        assert.match(body['hint']!, /aura start app com\.aura\.notes\)/);
      } else {
        assert.equal(body['error'], 'mode-switch-unverified');
        assert.match(body['message']!, name === 'throws' ? /could not be checked .* \(runtime gone\)\.$/ : /could not be checked/);
      }
    }
  });
}

test('PUT normal over a recorded developer that AURA_SYSTEM_MODE tightens: what was recorded is back, not the mode in effect', async () => {
  process.env['AURA_SYSTEM_MODE'] = 'normal';
  record('developer\n');
  assert.equal((await switchOff(REPORTS['unknown']!)).status, 409);
  assert.equal(recorded(), 'developer\n');
});

test('PUT normal, a build is missing: 409 and nothing recorded; from Normal the answer never says that Developer Mode is on', async () => {
  const never = () => { throw new Error('must not restart'); };
  const needs = { error: 'mode-switch-needs-build', category: 'provisioning-failed', apps: [{ appId: 'com.aura.docs', reason: 'the build failed: x' }], message: 'Developer Mode is not turned off: com.aura.docs.', hint: 'Build it, then turn Developer Mode off again.' };
  const broken = () => { throw new Error('no builder'); };
  record('developer\n');
  const dev = await switchOff(never, () => needs);
  assert.deepEqual([dev.status, dev.body['message'], dev.body['hint'], recorded()], [409, needs.message, needs.hint, 'developer\n']);
  assert.match((await switchOff(never, broken)).body['message']!, /^Developer Mode is not turned off: the builds/);
  record('normal\n');
  for (const [build, says] of [[() => needs, /com\.aura\.docs \(the build failed: x\)\. Nothing was restarted\.$/], [broken, /could not be checked\. Nothing was restarted\.$/]] as const) {
    const { status, body, audits } = await switchOff(never, build);
    assert.deepEqual([status, body['error'], body['mode'], recorded()], [409, 'mode-switch-needs-build', 'normal', 'normal\n']);
    assert.match(body['message']!, says);
    assert.doesNotMatch(JSON.stringify(body), STAYS_ON);
    assert.equal(audits[0]?.outcome, 'failed');
  }
});

test('PUT normal, safe: 200 and Normal recorded, from developer and from normal', async () => {
  for (const raw of ['developer\n', 'normal\n']) {
    record(raw);
    const { status, body, audits } = await switchOff(() => ({ state: 'safe', failed: [], restarted: [], stopped: [] } as Report));
    assert.deepEqual([status, body.ok, recorded(), audits[0]?.outcome], [200, true, 'normal\n', undefined]);
  }
});

test('aura dev rebuild|restart: refused outside Developer Mode, before anyone is asked', async () => {
  process.env['AURA_SYSTEM_MODE'] = 'normal';
  const r = await devRestartPost({
    request: new Request('http://x/api/admin/dev/restart', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"build":true}' }),
  } as never) as Response;
  assert.equal(r.status, 409);
  assert.equal((await r.json() as { error: string }).error, 'not-developer-mode');
});

// Phase 6 L: Normal is enforced when AuraOS runs from a release (os/release-entry.sh: /workspace → /releases/<id>).
function releaseLayout(id = '0.1.0-0123456789ab-cafebabe', record: Record<string, unknown> = {}): string {
  const rel = join(root, 'data', 'releases', id);
  mkdirSync(rel, { recursive: true });
  writeFileSync(join(rel, 'release.json'), JSON.stringify({
    v: 1, id, version: '0.1.0', commit: '0123456789abcdef0123456789abcdef01234567', channel: 'signed', maturity: 'alpha',
    provenance: 'upstream-signed', meta: { signed: true, keyId: 'abcd1234abcd1234', metaDigest: 'sha256:x', securityUpdate: false }, ...record,
  }));
  writeFileSync(join(rel, '.complete'), '');
  mkdirSync(join(root, 'data', 'aura', 'release'), { recursive: true });
  writeFileSync(join(root, 'data', 'aura', 'release', 'pointer.json'), JSON.stringify({ v: 1, current: id, previous: '0.0.9-aaaaaaaaaaaa-bbbbbbbb', switchedAt: 'x', jobId: 'y' }));
  const link = join(root, 'ws-release');
  symlinkSync(rel, link);
  process.env['AURA_WORKSPACE_DIR'] = link;
  return id;
}

test('Phase 6 L: from a release, Normal is enforced whatever the switch says, with the release shown', () => {
  writeSystemMode('developer');
  const id = releaseLayout();
  const s = systemModeState();
  assert.equal(s.mode, 'normal', 'a release has no checkout: never Developer Mode');
  assert.equal(s.configured, 'developer');
  assert.equal(s.normalEnforced, true);
  assert.deepEqual(s.release, {
    id, commit: '0123456789abcdef0123456789abcdef01234567', version: '0.1.0', channel: 'signed', maturity: 'alpha', provenance: 'upstream-signed',
    base: null, signed: true, keyId: 'abcd1234abcd1234', previous: '0.0.9-aaaaaaaaaaaa-bbbbbbbb',
  });
  assert.equal(systemMode(), 'normal');
});

test('Phase 6 L: a locally modified release is never shown as signed (D71)', () => {
  releaseLayout('0.1.0-0123456789ab-11111111', { provenance: 'locally-modified', base: { commit: 'fedcba9876543210fedcba9876543210fedcba98', version: '0.0.9' } });
  assert.equal(systemModeState().release?.signed, false);
  assert.equal(systemModeState().release?.base, '0.0.9', 'named after the signed release it derives from');
  assert.equal(systemModeState().release?.keyId, 'abcd1234abcd1234');
});

test('Phase 6 L: a release is not switched to Developer Mode (409 developer-needs-checkout), before any owner step', async () => {
  releaseLayout('0.1.0-0123456789ab-22222222');
  const res = await systemModePut({ request: new Request('http://x/api/admin/system-mode', { method: 'PUT', body: JSON.stringify({ mode: 'developer' }) }) } as never);
  assert.equal(res.status, 409);
  const body = await res.json() as Record<string, unknown>;
  assert.equal(body['error'], 'developer-needs-checkout');
  assert.match(String(body['hint']), /install\.sh --developer/);
  assert.match(String(body['hint']), /aura system patch/);
});
