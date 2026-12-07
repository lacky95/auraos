// `aura nexus app update`: a failed update (the store answers ok:false, e.g. onUpdate refused it and the previous version
// is back) exits non-zero; with --all the next app is still updated. Against a fake shell on loopback.
//
//   pnpm --filter @aura/cli test
import './helpers/isolated-env.js';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Command } from 'commander';
import { registerNexus } from '../src/commands/nexus.js';

const ENV = ['AURA_SHELL_URL', 'OS_API_BASE', 'AURA_OS_URL', 'AURA_INSTANCE_TOKEN', 'APP_INSTANCE_ID', 'AURA_INSTANCE_ID', 'NO_COLOR'];
const saved: Record<string, string | undefined> = {};
const servers: http.Server[] = [];
const originalExit = process.exit;

async function fakeShell(handler: (method: string, url: string) => [number, unknown]): Promise<string[]> {
  const seen: string[] = [];
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    seen.push(`${req.method} ${req.url}`);
    const [status, body] = handler(req.method ?? '', req.url ?? '');
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  process.env['AURA_SHELL_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return seen;
}

beforeEach(() => {
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env['NO_COLOR'] = '1';
  process.env['AURA_INSTANCE_TOKEN'] = 'aura1.instance-token';
  process.env['APP_INSTANCE_ID'] = 'com.aura.terminal-1';
  process.exitCode = undefined;
  process.exit = ((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit;
});

afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  process.exit = originalExit;
  process.exitCode = undefined;
  for (const s of servers.splice(0)) s.close();
});

async function run(...args: string[]): Promise<{ out: string; code: number | string | undefined }> {
  const out: string[] = [];
  const [log, err] = [console.log, console.error];
  console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { out.push(a.join(' ')); };
  const program = new Command();
  program.exitOverride();
  registerNexus(program);
  try {
    await program.parseAsync(['node', 'aura', 'nexus', 'app', 'update', ...args]);
  } finally {
    console.log = log; console.error = err;
  }
  const code = process.exitCode;
  process.exitCode = undefined;
  return { out: out.join('\n'), code };
}

const FAILED = { ok: false, error: 'update-failed', message: 'io.e2e.a: onUpdate (0.2.0 → 0.3.0) failed (the previous version is back)' };
const UPDATED = (version: string) => ({ ok: true, record: { version } });
const installed = (id: string) => ({ isNexusInstalled: true, record: { source: 'nexus' }, manifest: { id } });

test('a failed update exits non-zero and says why', async () => {
  await fakeShell((m, u) => (m === 'POST' && u.startsWith('/api/nexus/update/io.e2e.a') ? [500, FAILED] : [404, {}]));
  const r = await run('io.e2e.a');
  assert.match(r.out, /io\.e2e\.a failed: .*onUpdate/);
  assert.equal(r.code, 1);
});

test('a successful update exits 0', async () => {
  await fakeShell((m, u) => (m === 'POST' && u.startsWith('/api/nexus/update/io.e2e.a') ? [200, UPDATED('0.2.0')] : [404, {}]));
  const r = await run('io.e2e.a');
  assert.match(r.out, /updated to 0\.2\.0/);
  assert.ok(r.code === undefined || r.code === 0, `exit code ${r.code}`);
});

test('--all: one failure still updates the others, then exits non-zero', async () => {
  const seen = await fakeShell((m, u) => {
    if (m === 'GET' && u.startsWith('/api/nexus/installed')) return [200, [installed('io.e2e.a'), installed('io.e2e.b')]];
    if (m === 'POST' && u.startsWith('/api/nexus/update/io.e2e.a')) return [500, FAILED];
    if (m === 'POST' && u.startsWith('/api/nexus/update/io.e2e.b')) return [200, UPDATED('1.1.0')];
    return [404, {}];
  });
  const r = await run('--all');
  assert.ok(seen.some((s) => s.startsWith('POST /api/nexus/update/io.e2e.b')), 'the second app is still updated');
  assert.match(r.out, /io\.e2e\.b updated to 1\.1\.0/);
  assert.equal(r.code, 1);
});
