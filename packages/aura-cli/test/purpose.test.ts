// `--purpose` (owner, 2026-12-23): every command that can raise an approval
// dialog takes it, with one definition, and every call it makes carries the
// note in X-Aura-Approval-Purpose, which the shell shows only as the
// request's labelled reason.
//
//   pnpm --filter @aura/cli test
import './helpers/isolated-env.js';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Command } from 'commander';
import { buildProgram } from '../src/program.js';
import { PURPOSE_COMMANDS, PURPOSE_FLAGS, PURPOSE_HELP, purposeHeaders, setApprovalPurpose } from '../src/lib/approval.js';

const ENV = ['AURA_SHELL_URL', 'OS_API_BASE', 'AURA_OS_URL', 'AURA_INSTANCE_TOKEN', 'APP_INSTANCE_ID', 'AURA_INSTANCE_ID', 'AURA_ADMIN_SESSION', 'AURA_ADMIN_CREDENTIAL', 'NO_COLOR', 'COLUMNS'];
const ID = 'apr_AAAAAAAAAAAAAAAAAAAAAA';

interface Seen { method: string; url: string; purpose?: string; approval?: string }
const servers: http.Server[] = [];
const saved: Record<string, string | undefined> = {};
const originalExit = process.exit;

async function fakeShell(handler: (r: Seen) => [number, unknown]): Promise<Seen[]> {
  const seen: Seen[] = [];
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const p = req.headers['x-aura-approval-purpose'];
    const a = req.headers['x-aura-approval'];
    const rec: Seen = {
      method: req.method ?? '', url: req.url ?? '',
      ...(typeof p === 'string' ? { purpose: decodeURIComponent(p) } : {}),
      ...(typeof a === 'string' ? { approval: a } : {}),
    };
    seen.push(rec);
    const [status, body] = handler(rec);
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
  process.exit = ((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit;
  setApprovalPurpose(null);
});

afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  process.exit = originalExit;
  for (const s of servers.splice(0)) s.close();
  setApprovalPurpose(null);
});

async function run(...args: string[]): Promise<string> {
  const out: string[] = [];
  const [log, err, write, ewrite] = [console.log, console.error, process.stdout.write, process.stderr.write];
  console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { out.push(a.join(' ')); };
  process.stdout.write = ((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; }) as typeof process.stderr.write;
  const program = buildProgram();
  program.exitOverride();
  try {
    await program.parseAsync(['node', 'aura', ...args]);
  } finally {
    console.log = log; console.error = err; process.stdout.write = write; process.stderr.write = ewrite;
  }
  return out.join('\n');
}

const find = (program: Command, path: string): Command | undefined => {
  let cmd: Command | undefined = program;
  for (const name of path.split(' ')) cmd = cmd?.commands.find((c) => c.name() === name);
  return cmd;
};

test('every command that can raise an approval dialog takes the one --purpose option', () => {
  const program = buildProgram();
  for (const path of PURPOSE_COMMANDS) {
    const cmd = find(program, path);
    assert.ok(cmd, `aura ${path} exists`);
    const opt = cmd.options.find((o) => o.long === '--purpose');
    assert.equal(opt?.flags, PURPOSE_FLAGS, `aura ${path} --purpose`);
    assert.equal(opt?.description, PURPOSE_HELP, `aura ${path}: the shared help`);
    // Help wraps at the terminal's width: compare the words, not the line breaks.
    assert.match(cmd.helpInformation().replace(/\s+/g, ' '), /--purpose <text> why you need this, shown in the approval dialog as your note/);
  }
  assert.equal(find(program, 'ps')?.options.some((o) => o.long === '--purpose'), false, 'not on a command that never asks');
});

test('the note: one line, bounded, percent-encoded; a re-dispatch without it keeps it; null clears it', () => {
  assert.deepEqual(purposeHeaders(), {});
  setApprovalPurpose(`Grant jq\n\u0007to parse ${'x'.repeat(400)} “logs”`);
  const sent = decodeURIComponent(purposeHeaders()['X-Aura-Approval-Purpose']!);
  assert.ok(sent.startsWith('Grant jq to parse '));
  assert.equal(sent.length, 300);
  setApprovalPurpose(undefined);
  assert.ok(purposeHeaders()['X-Aura-Approval-Purpose'], 'kept');
  setApprovalPurpose('   ');
  assert.ok(purposeHeaders()['X-Aura-Approval-Purpose'], 'blank is no new note');
  setApprovalPurpose(null);
  assert.deepEqual(purposeHeaders(), {});
});

test('aura root ls --purpose: the note rides on the call that asks and on the retry; the CLI prints it labelled', async () => {
  const note = 'Check whether my root tab is still open before I end it (ü, “quotes”)';
  const seen = await fakeShell((r) => {
    if (r.method === 'GET' && r.url === '/api/admin/root' && !r.approval) {
      return [202, {
        needsApproval: true, approvalId: ID, level: 'session', state: 'pending',
        display: { title: 'Show the open root tabs', details: [], requestedBy: 'Terminal (com.aura.terminal-1)', reason: r.purpose },
      }];
    }
    if (r.method === 'GET' && r.url === `/api/approvals/${ID}`) return [200, { id: ID, state: 'approved' }];
    if (r.method === 'GET' && r.url === '/api/admin/root') return [200, { enabled: true, tabs: [] }];
    return [404, {}];
  });
  const out = await run('root', 'ls', '--purpose', note);
  const calls = seen.filter((s) => s.url === '/api/admin/root');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.purpose), [note, note]);
  assert.equal(calls[1]!.approval, ID);
  assert.match(out, /In the requester's own words \(not verified\): Check whether my root tab/);
  assert.match(out, /no master session is open/);
});

test('without --purpose no note is sent', async () => {
  const seen = await fakeShell(() => [200, { enabled: true, tabs: [] }]);
  await run('root', 'ls');
  assert.equal(seen[0]!.purpose, undefined);
});
