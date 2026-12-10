// /api/os/about identifies the running build: git in a checkout (Developer), the
// release's release.json in the Normal layout (no .git) — the shipped smoke check
// needs version + git.commit on both.
//
//   node tools/run-tests.mjs --only=shell
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GET } from '../src/pages/api/os/about.ts';

let root: string;
const KEYS = ['AURA_WORKSPACE_DIR', 'AURA_APPS_DIR', 'AURA_DATA_DIR'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const FULL = 'abcdef0123456789abcdef0123456789abcdef01';

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'aura-about-')); process.env['AURA_DATA_DIR'] = join(root, 'data'); });
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

async function about(ws: string): Promise<{ version: string; git: Record<string, unknown> }> {
  process.env['AURA_WORKSPACE_DIR'] = ws;
  process.env['AURA_APPS_DIR'] = join(ws, 'apps');
  return (await (GET as any)({}).json());
}

test('Developer: git checkout reports git commit and package version', async () => {
  const ws = join(root, 'ws'); mkdirSync(ws);
  writeFileSync(join(ws, 'package.json'), '{"version":"1.2.3"}');
  const g = (...a: string[]) => execFileSync('git', ['-C', ws, '-c', 'user.name=T', '-c', 'user.email=t@t', ...a], { encoding: 'utf-8' }).trim();
  g('init', '-q', '-b', 'main'); g('add', '-A'); g('commit', '-q', '-m', 'subj');
  const b = await about(ws);
  assert.equal(b.version, '1.2.3');
  assert.equal(b.git['commit'], g('rev-parse', '--short', 'HEAD'));
  assert.equal(b.git['subject'], 'subj');
  assert.equal(b.git['branch'], 'main');
});

test('Normal: no git, release.json supplies version and commit', async () => {
  const rel = join(root, 'data', 'releases', 'r-1'); mkdirSync(rel, { recursive: true });
  writeFileSync(join(rel, '.complete'), 'j\n');
  writeFileSync(join(rel, 'release.json'), JSON.stringify({ id: 'r-1', version: '9.8.7', commit: FULL, secret: 'x' }));
  const ws = join(root, 'workspace'); symlinkSync(rel, ws);
  const b = await about(ws);
  assert.equal(b.version, '9.8.7');
  assert.equal(b.git['commit'], FULL.slice(0, 7));
  assert.equal(b.git['commitFull'], FULL);
  assert.equal(b.git['branch'], null);
  assert.ok(!JSON.stringify(b).includes(root));
});

test('neither git nor release: same shape as before', async () => {
  const ws = join(root, 'plain'); mkdirSync(ws);
  const b = await about(ws);
  assert.equal(b.version, '0.0.0');
  assert.deepEqual(b.git, { commit: null, commitFull: null, branch: null, subject: null, committedAt: null });
});
