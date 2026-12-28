// `aura update` (release lines): the command, its table and its JSON over a fake shell. The rules themselves are the
// shell's (packages/shell/test/release-update.test.ts) and the resolver's (packages/core/test/release-lines.test.mjs).
//
//   pnpm --filter @aura/cli test
import './helpers/isolated-env.js';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Command } from 'commander';
import { buildProgram, completions } from '../src/program.js';
import { renderLines, type LineView, type LinesView } from '../src/commands/update.js';
import { exitCodeOf } from '../src/lib/client.js';

const ENV = ['AURA_SHELL_URL', 'OS_API_BASE', 'AURA_OS_URL', 'AURA_INSTANCE_TOKEN', 'APP_INSTANCE_ID', 'AURA_INSTANCE_ID', 'AURA_ADMIN_SESSION', 'AURA_ADMIN_CREDENTIAL', 'NO_COLOR', 'COLUMNS'];
const saved: Record<string, string | undefined> = {};
const servers: http.Server[] = [];
const originalExit = process.exit;
interface Seen { method: string; url: string; body: string; purpose?: string }

async function shell(handler: (r: Seen) => [number, unknown]): Promise<Seen[]> {
  const seen: Seen[] = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += String(c);
    const p = req.headers['x-aura-approval-purpose'];
    const rec: Seen = { method: req.method ?? '', url: req.url ?? '', body, ...(typeof p === 'string' ? { purpose: decodeURIComponent(p) } : {}) };
    seen.push(rec);
    const [status, out] = handler(rec);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  process.env['AURA_SHELL_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return seen;
}

beforeEach(() => {
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env['NO_COLOR'] = '1';
  process.exit = ((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit;
  process.env['AURA_INSTANCE_TOKEN'] = 'aura1.instance-token';
  process.env['APP_INSTANCE_ID'] = 'com.aura.terminal-1';
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  process.exit = originalExit;
  for (const s of servers.splice(0)) s.close();
});

/** stdout and stderr apart, and the error the entry point would print. */
async function run(...args: string[]): Promise<{ out: string; err: string; error: Error | null }> {
  const o: string[] = [], e: string[] = [];
  const [log, cerr, w, ew] = [console.log, console.error, process.stdout.write, process.stderr.write];
  console.log = (...a: unknown[]) => { o.push(`${a.join(' ')}\n`); };
  console.error = (...a: unknown[]) => { e.push(`${a.join(' ')}\n`); };
  process.stderr.write = ((c: string | Uint8Array) => { e.push(String(c)); return true; }) as typeof process.stderr.write;
  const program = buildProgram();
  program.exitOverride();
  let error: Error | null = null;
  try { await program.parseAsync(['node', 'aura', ...args]); } catch (x) { error = x as Error; }
  finally { console.log = log; console.error = cerr; process.stdout.write = w; process.stderr.write = ew; }
  return { out: o.join(''), err: e.join(''), error };
}

const row = (o: Partial<LineView>): LineView => ({
  line: 'rc10', type: 'release', state: 'tracking', latest: null, qualification: null, tag: null, originLine: null, successor: null, latestCandidate: null,
  latestRelease: null, notAnnounced: null, installed: false, installedVersion: null, update: null, updateVersion: null, reason: null, ...o,
});
const VIEW: LinesView = {
  source: 'https://example.invalid/auraos.git', readAt: '2026-12-28T12:00:00.000Z',
  installed: { line: 'rc10', saved: true, version: '0.1.0-alpha.rc.10.1', signed: true, releaseId: '0.1.0-alpha.rc.10.1-aaaaaaaaaaaa-11111111' },
  lines: [
    row({ line: 'main', type: 'default', state: 'maintenance', latest: '0.1.0-alpha.release', qualification: 'release', tag: 'v0.1.0-alpha.release', originLine: 'rc10', successor: 'rc11', latestRelease: '0.1.0-alpha.release', update: 'none' }),
    row({ state: 'maintenance', latest: '0.1.0-alpha.release', qualification: 'release', tag: 'v0.1.0-alpha.release', successor: 'rc11', latestCandidate: '0.1.0-alpha.rc.10.1', latestRelease: '0.1.0-alpha.release', installed: true, installedVersion: '0.1.0-alpha.rc.10.1', update: 'available', updateVersion: '0.1.0-alpha.release' }),
    row({ line: 'rc11', latest: '0.2.0-alpha.rc.11', qualification: 'candidate', tag: 'v0.2.0-alpha.rc.11', latestCandidate: '0.2.0-alpha.rc.11', update: 'switch', updateVersion: '0.2.0-alpha.rc.11' }),
    row({ line: 'rc12', state: null, reason: { code: 'manifest-unsigned', message: 'release.yaml of release/rc12 has no signed line tag' } }),
  ],
};
const LIST = '/api/admin/release/lines', UPDATE = '/api/admin/release/update';

test('--list: one row per line, the installed one marked, unknown never blank, warnings below; it only reads', async () => {
  const seen = await shell(() => [200, VIEW]);
  const r = await run('update', '--list');
  assert.equal(r.error, null);
  if (process.env['AURA_SHOW']) process.stdout.write(r.out);
  assert.deepEqual(seen.map((s) => [s.method, s.url]), [['GET', LIST]]);
  assert.match(r.out, /^Installed: 0\.1\.0-alpha\.rc\.10\.1, release line rc10/);
  assert.match(r.out, /LINE +TYPE +STATE +LATEST +QUALIFICATION +UPDATE/);
  assert.match(r.out, /^rc10 \* +release +maintenance +0\.1\.0-alpha\.release +release +0\.1\.0-alpha\.release available *$/m);
  assert.match(r.out, /^rc12 +release +unknown +unknown +unknown +unknown *$/m);
  assert.match(r.out, /rc10 has a successor: rc11 \(aura update --line rc11\)/);
  assert.match(r.out, /rc12: release\.yaml of release\/rc12 has no signed line tag/);
});

test('--list -o json | yaml: only the document on stdout, the same facts, null with a reason; name is refused', async () => {
  await shell(() => [200, VIEW]);
  for (const args of [['-o', 'json'], ['--output', 'json']]) {
    const r = await run('update', '--list', ...args);
    assert.deepEqual([JSON.parse(r.out), r.err], [VIEW, '']);
  }
  const table = renderLines(VIEW, 'table');
  for (const l of VIEW.lines) assert.ok(table.includes(l.latest ?? 'unknown') && table.includes(l.state ?? 'unknown'), l.line);
  assert.match((await run('update', '--list', '-o', 'yaml')).out, /^source: https:/);
  const wide = (await run('update', '--list', '-o', 'wide')).out;
  assert.match(wide, /ORIGIN +SUCCESSOR +NOT ANNOUNCED/);
  if (process.env['AURA_SHOW']) process.stdout.write(wide);
  for (const bad of ['name', 'xml']) {
    const r = await run('update', '--list', '-o', bad);
    assert.match(r.error!.message, /output format/);
    assert.deepEqual([r.out, exitCodeOf(r.error)], ['', 1]);
  }
});

test('an end of life and nothing published are said', () => {
  const v: LinesView = { ...VIEW, lines: [row({ state: 'eol', successor: 'rc11', installed: true, update: 'available', updateVersion: '0.1.0-alpha.release', latest: '0.1.0-alpha.release', qualification: 'release', reason: null }), row({ line: 'rc9', state: 'eol', update: 'refused', latest: '0.0.90', reason: { code: 'line-eol', message: 'rc9 has reached its end of life' } }), row({ line: 'rc11', update: 'none' })] };
  const t = renderLines(v, 'table');
  assert.match(t, /refused \(line-eol\)/);
  assert.match(t, /^rc10 \* +release +eol +0\.1\.0-alpha\.release +release +0\.1\.0-alpha\.release available *$/m);
  assert.match(t, /^rc10 has ended: 0\.1\.0-alpha\.release is its final version\. Continue with aura update --line rc11$/m);
  assert.match(t, /^rc9 has ended: 0\.0\.90 is its final version\.$/m);
  assert.match(t, /^rc11 +release +tracking +none +none +nothing published *$/m);
});

test('refused combinations: nothing is sent', async () => {
  const seen = await shell(() => [200, VIEW]);
  assert.match((await run('update', '--list', '--line', 'rc11')).error!.message, /use one of them/);
  assert.match((await run('update', '-o', 'json')).error!.message, /needs --list/);
  assert.ok((await run('update', '--json')).error, 'no --json');
  assert.equal(seen.length, 0);
});

test('an unreachable source or shell: non-zero, nothing on stdout', async () => {
  await shell(() => [503, { error: 'source-unreachable', message: 'the release source cannot be read' }]);
  const r = await run('update', '--list', '-o', 'json');
  assert.deepEqual([r.out, exitCodeOf(r.error)], ['', 1]);
  assert.match(r.error!.message, /cannot be read/);
  servers.splice(0).forEach((s) => s.close());
  process.env['AURA_SHELL_URL'] = 'http://127.0.0.1:9';
  const gone = await run('update', '--list', '-o', 'json');
  assert.deepEqual([gone.out, exitCodeOf(gone.error)], ['', 1]);
});

test('update and --line: what is sent, the note, the texts, the refusals and their exit codes', async () => {
  const answers: Array<[number, unknown]> = [];
  const seen = await shell(() => answers.shift() ?? [500, {}]);
  answers.push([202, { ok: true, upToDate: false, job: 'J1', version: '0.1.0-alpha.release', line: 'rc10', fromLine: 'rc10' }]);
  const u = await run('update', '--purpose', 'monthly update');
  assert.deepEqual([u.error, seen[0]!.method, seen[0]!.url, seen[0]!.body, seen[0]!.purpose], [null, 'POST', UPDATE, '{}', 'monthly update']);
  assert.match(u.out, /^✓ Update: 0\.1\.0-alpha\.release is being built \(job J1\)/);
  answers.push([202, { ok: true, upToDate: false, job: 'J2', version: '0.2.0-alpha.rc.11', line: 'rc11', fromLine: 'rc10' }]);
  const s = await run('update', '--line', 'rc11');
  assert.equal(seen[1]!.body, '{"line":"rc11"}');
  assert.match(s.out, /Switch to release line rc11: 0\.2\.0-alpha\.rc\.11 is being built/);
  answers.push([200, { ok: true, upToDate: true, version: '0.1.0-alpha.release', line: 'rc10', state: 'maintenance', successor: 'rc11' }]);
  const n = await run('update');
  assert.match(n.out, /Nothing newer in release line rc10: 0\.1\.0-alpha\.release stays/);
  if (process.env['AURA_SHOW']) process.stdout.write(u.out + s.out + n.out);
  for (const [status, exit] of [[409, 1], [403, 3]] as const) {
    answers.push([status, { error: 'x', message: 'no' }]);
    assert.equal(exitCodeOf((await run('update')).error), exit);
  }
});

test('completion: --line offers known lines from the stored copy only, nothing on an error', async () => {
  const seen = await shell(() => [200, VIEW]);
  assert.deepEqual(await completions(buildProgram(), ['update', '--line']), ['rc10', 'rc11']);
  assert.deepEqual(seen.map((s) => [s.method, s.url]), [['GET', `${LIST}?stored=1`]]);
  servers.splice(0).forEach((s) => s.close());
  await shell(() => [503, { error: 'source-unreachable', message: 'x' }]);
  assert.deepEqual(await completions(buildProgram(), ['update', '--line']), []);
  assert.deepEqual(await completions(buildProgram(), ['release']), ['status', 'ls', 'build', 'activate', 'rollback', 'accept', 'job'], 'unchanged');
});

test('the tree: update is top-level with these options; apps keep theirs, and there is no second way in', () => {
  const at = (p: string): Command | undefined => p.split(' ').reduce<Command | undefined>((c, n) => c?.commands.find((x) => x.name() === n), buildProgram());
  assert.deepEqual(at('update')!.options.map((o) => o.long).sort(), ['--line', '--list', '--output', '--purpose']);
  assert.match(at('update')!.description(), /aura nexus app update/);
  assert.ok(at('nexus app update'));
  assert.equal(at('install')?.options.some((o) => o.long === '--line') ?? false, false);
});

test('an ended line: at its final version it says so and names the explicit switch; the update to it says that it is the last one', async () => {
  let answer: unknown = { ok: true, upToDate: true, version: '0.1.0-alpha.release', line: 'rc10', state: 'eol', successor: 'rc11' };
  await shell(() => [200, answer]);
  const at = await run('update');
  assert.equal(at.error, null);
  assert.match(at.out, /Up to date: 0\.1\.0-alpha\.release\. Release line rc10 has ended\./);
  assert.match(at.out, /aura update --line rc11/);
  answer = { ok: true, upToDate: true, version: '0.1.0-alpha.release', line: 'rc10', state: 'eol', successor: null };
  assert.match((await run('update')).out, /aura update --line <name> \(aura update --list shows them\)/);
  assert.doesNotMatch((await run('update')).out, /not the final version/);
  answer = { ok: true, upToDate: true, version: '0.1.0-alpha.release.1', line: 'rc10', state: 'eol', successor: null, finalVersion: '0.1.0-alpha.release' };
  const above = /You run 0\.1\.0-alpha\.release\.1, not the final version 0\.1\.0-alpha\.release\. An update never goes back/;
  assert.match((await run('update')).out, above);
  const list = (installedVersion: string, update: LineView['update']) => renderLines({ ...VIEW, lines: [row({ state: 'eol', installed: true, installedVersion, latest: '0.1.0-alpha.release', update })] }, 'table');
  assert.match(list('0.1.0-alpha.release.1', 'none'), above);
  assert.doesNotMatch(list('0.1.0-alpha.release', 'none') + list('0.1.0-alpha.rc.10', 'available'), /not the final version/);
  answer = { ok: true, upToDate: false, job: 'J', version: '0.1.0-alpha.release', line: 'rc10', fromLine: 'rc10', state: 'eol', successor: 'rc11' };
  assert.match((await run('update')).out, /Update: 0\.1\.0-alpha\.release is being built[\s\S]*rc10 has ended: 0\.1\.0-alpha\.release is its final version\. Continue with aura update --line rc11/);
});

test('aura release status: an answer without a running release prints its message, not an empty release', async () => {
  const message = 'AuraOS runs from its checkout again, not from a release.';
  for (const mode of ['normal', 'developer']) {
    await shell(() => [200, { mode, message, releases: [], held: null, job: null }]);
    const r = await run('release', 'status');
    assert.equal(r.error, null);
    assert.equal(r.out, `mode:      ${mode}\n${message}\n`);
  }
  await shell(() => [200, { mode: 'normal', message, held: { abandoned: true, marker: { jobId: 'j', to: 'x', at: null } } }]);
  assert.match((await run('release', 'status')).out, /aura release accept/);
});
