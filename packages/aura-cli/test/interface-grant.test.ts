// D112: `aura grant iface`, `aura revoke iface`, `aura get grants` against a
// fake shell on loopback. The CLI asks and waits; the owner picks the tools
// and the expiry in the desktop; nothing here grants by itself or prints a token.
//
//   pnpm --filter @aura/cli test
import './helpers/isolated-env.js';
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildProgram } from '../src/program.js';
import { expiryText, parseInterfaceRef } from '../src/commands/interface-grant.js';
import { findResource } from '../src/lib/resources.js';

const ENV = ['AURA_SHELL_URL', 'OS_API_BASE', 'AURA_OS_URL', 'AURA_INSTANCE_TOKEN', 'APP_INSTANCE_ID', 'AURA_INSTANCE_ID', 'AURA_ADMIN_SESSION', 'AURA_ADMIN_CREDENTIAL', 'NO_COLOR', 'COLUMNS'];
const ID = 'apr_AAAAAAAAAAAAAAAAAAAAAA';
const PERM = 'interface.use:com.aura.aurashelld/shell';

interface Seen { method: string; url: string; body: Record<string, unknown>; approval?: string }
type Handler = (r: Seen) => [number, unknown];
const servers: http.Server[] = [];
const saved: Record<string, string | undefined> = {};
const originalExit = process.exit;

async function fakeShell(handler: Handler): Promise<Seen[]> {
  const seen: Seen[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const rec: Seen = {
      method: req.method ?? '', url: req.url ?? '', body: raw ? JSON.parse(raw) : {},
      ...(typeof req.headers['x-aura-approval'] === 'string' ? { approval: req.headers['x-aura-approval'] } : {}),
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
  process.env['COLUMNS'] = '200';
  process.env['AURA_INSTANCE_TOKEN'] = 'aura1.instance-token';
  process.env['APP_INSTANCE_ID'] = 'com.aura.terminal-1';
  process.exit = ((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit;
});

afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  process.exit = originalExit;
  for (const s of servers.splice(0)) s.close();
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
  for (const c of program.commands) c.exitOverride();
  try {
    await program.parseAsync(['node', 'aura', ...args]);
  } catch (e) {
    throw Object.assign(e as Error, { output: out.join('\n') });
  } finally {
    console.log = log; console.error = err; process.stdout.write = write; process.stderr.write = ewrite;
  }
  return out.join('\n');
}

const ASKED = {
  id: ID, action: 'interface.grant', level: 'fresh', state: 'pending', expiresAt: Date.now() + 60_000,
  display: { title: 'Allow Chat to use Aura Shell', details: ['Interface: com.aura.aurashelld/shell'], requestedBy: 'Terminal (com.aura.terminal-1)' },
};

test('grant iface: asks for the app, waits for the owner, prints what was approved', async () => {
  const seen = await fakeShell((r) => {
    if (r.method === 'POST' && r.url === '/api/interfaces/grants/requests') return [201, ASKED];
    if (r.method === 'GET' && r.url === `/api/approvals/${ID}`) return [200, { id: ID, state: 'approved' }];
    if (r.method === 'POST' && r.url === `/api/interfaces/grants/requests/${ID}`) return [200, { ok: true, tools: ['focus_window', 'start_app'], expiresAt: null }];
    return [404, {}];
  });
  const out = await run('grant', 'iface', 'io.example.chat', 'com.aura.aurashelld/shell', '--tools', 'start_app,focus_window,start_app', '--purpose', 'Drive the desktop');
  assert.deepEqual(seen[0]!.body, { for: 'io.example.chat', appId: 'com.aura.aurashelld', name: 'shell', tools: ['start_app', 'focus_window'], purpose: 'Drive the desktop' });
  assert.deepEqual(seen.at(-1)!.body, { for: 'io.example.chat', appId: 'com.aura.aurashelld', name: 'shell' });
  assert.match(out, /Allow Chat to use Aura Shell/);
  assert.match(out, /tick the tools and choose the expiry/);
  assert.match(out, /io\.example\.chat may use com\.aura\.aurashelld\/shell: focus_window, start_app/);
  assert.match(out, /expires: never/);
  assert.doesNotMatch(out, /aura1\.|agr1\.|aura-sess1\./, 'no credential is printed');
});

test('grant iface: no --tools asks for all; a refusal names the kernel\'s reason; a denial collects nothing', async () => {
  let seen = await fakeShell((r) => (r.url === '/api/interfaces/grants/requests'
    ? [403, { error: 'interface-undeclared', message: 'io.example.chat does not declare com.aura.aurashelld/shell in consumes[]' }]
    : [404, {}]));
  await assert.rejects(run('grant', 'iface', 'io.example.chat', 'com.aura.aurashelld/shell'),
    (e: Error & { output?: string }) => /exit 1/.test(e.message) && /consumes\[\]/.test(e.output ?? ''));
  assert.deepEqual(seen[0]!.body, { for: 'io.example.chat', appId: 'com.aura.aurashelld', name: 'shell' });

  seen = await fakeShell((r) => (r.method === 'POST' ? [201, ASKED] : [200, { id: ID, state: 'denied', feedback: 'no' }]));
  await assert.rejects(run('grant', 'iface', 'io.example.chat', 'com.aura.aurashelld/shell'),
    (e: Error & { output?: string }) => /not granted: denied by the owner: no/.test(e.output ?? ''));
  assert.equal(seen.filter((r) => r.url === `/api/interfaces/grants/requests/${ID}`).length, 0);
});

test('grant iface: usage errors never reach the shell', async () => {
  const seen = await fakeShell(() => [500, {}]);
  for (const args of [
    ['io.example.chat'],
    ['io.example.chat', 'shell'],
    ['io.example.chat', 'com.aura.aurashelld/Shell'],
    ['Bad', 'com.aura.aurashelld/shell'],
    ['com.aura.aurashelld', 'com.aura.aurashelld/shell'],
    ['io.example.chat', 'com.aura.aurashelld/shell', 'extra/x'],
  ]) {
    await assert.rejects(run('grant', 'iface', ...args), /exit 1/, args.join(' '));
  }
  await assert.rejects(run('grant', 'iface', 'io.example.chat', 'com.aura.aurashelld/shell', '--tools', 'a b'), /exit 1/);
  await assert.rejects(run('grant', 'perms', 'io.example.chat', 'apps.mount', '--tools', 'x'), /exit 1/, '--tools is iface only');
  assert.equal(seen.length, 0);
});

test('revoke iface: the owner\'s DELETE of that one permission, through the approval', async () => {
  const seen = await fakeShell((r) => {
    if (r.method === 'DELETE' && r.url.startsWith('/api/admin/grants?')) {
      return r.approval === ID
        ? [200, { ok: true, changed: true }]
        : [202, { needsApproval: true, approvalId: ID, level: 'session', state: 'pending', display: { title: `Revoke ${PERM} from io.example.chat`, details: [], requestedBy: 'Terminal' } }];
    }
    if (r.method === 'GET' && r.url === `/api/approvals/${ID}`) return [200, { id: ID, state: 'approved' }];
    return [404, {}];
  });
  const out = await run('revoke', 'iface', 'io.example.chat', 'com.aura.aurashelld/shell');
  const del = seen.filter((r) => r.method === 'DELETE');
  assert.equal(del.length, 2);
  const q = new URL(`http://x${del[0]!.url}`).searchParams;
  assert.deepEqual(Object.fromEntries(q), { subjectKind: 'app', subjectId: 'io.example.chat', permission: PERM });
  assert.match(out, /revoked com\.aura\.aurashelld\/shell from io\.example\.chat/);
});

test('get grants: privileged and interface grants, with status, tools and expiry', async () => {
  const at = Date.UTC(2026, 10, 29, 12, 0, 0);
  await fakeShell((r) => (r.url === '/api/admin/grants'
    ? [200, {
      grants: [
        { subject: { kind: 'app', id: 'com.example.dash' }, permission: 'notifications.popup', scope: { kind: 'os' }, grantedAt: at },
        { subject: { kind: 'app', id: 'io.example.chat' }, permission: PERM, scope: { kind: 'user', id: 'default' }, grantedAt: at },
      ],
      interfaceGrants: [
        { appId: 'io.example.chat', permission: PERM, userId: 'default', status: 'active', tools: ['focus_window', 'stop_process'], effectiveTools: ['focus_window'], expiresAt: at + 3_600_000, grantedAt: at },
        { appId: 'io.example.old', permission: PERM, userId: 'default', status: 'expired', tools: ['snapshot'], effectiveTools: [], expiresAt: at - 1, grantedAt: at },
      ],
    }]
    : [404, {}]));
  const out = await run('get', 'grants');
  assert.match(out, /SUBJECT\s+PERMISSION\s+STATUS\s+EXPIRES\s+TOOLS/);
  assert.match(out, /app:com\.example\.dash\s+notifications\.popup\s+active\s+-\s+-/);
  assert.match(out, /app:io\.example\.chat\s+interface\.use:com\.aura\.aurashelld\/shell\s+active\s+2026-11-29 13:00:00Z\s+focus_window/);
  assert.match(out, /app:io\.example\.old\s+interface\.use:com\.aura\.aurashelld\/shell\s+expired\s+2026-11-29 11:59:59Z\s+snapshot/);
  assert.equal(out.match(/io\.example\.chat/g)?.length, 1, 'the interface grant is listed once, from interfaceGrants');
  const one = await run('get', 'grants', '-a', 'io.example.old');
  assert.doesNotMatch(one, /com\.example\.dash/);
});

test('the Interface Registry keeps iface for get; grants is its own resource', () => {
  assert.equal(findResource('iface')?.name, 'interfaces');
  assert.deepEqual(findResource('iface')?.verbs, ['get', 'grant', 'revoke']);
  assert.deepEqual(findResource('grants')?.verbs, ['get']);
  assert.deepEqual(parseInterfaceRef('com.aura.aurashelld/shell'), { provider: 'com.aura.aurashelld', name: 'shell' });
  assert.equal(parseInterfaceRef('com.aura.aurashelld'), null);
  assert.equal(expiryText(null), 'never');
  assert.match(expiryText(1_000, 2_000), /expired/);
  assert.match(expiryText(2_000 + 90 * 60_000, 2_000), /in 2 h/);
});

// D112 9 A: `aura admin audit` reads both streams, filters interface calls, shows retention, pages back.
test('admin audit --stream interface: filters by consumer, provider and tool; retention and trim; never arguments', async () => {
  const at = Date.UTC(2026, 10, 29, 12, 0, 0);
  const call = (id: string, consumer: string, tool: string, result = 'allowed') => ({
    id, at, actor: 'app:x', action: 'interface.call', outcome: 'ok',
    detail: { consumer, consumerInstance: `${consumer}-1`, provider: 'com.aura.aurashelld', interface: 'shell', user: 'default', tool, result },
  });
  const seen = await fakeShell((r) => (r.url.startsWith('/api/admin/audit')
    ? [200, {
      stream: 'interface',
      entries: [
        call('1700-0', 'io.example.chat', 'focus_window'),
        call('1699-0', 'io.example.chat', 'start_app', 'rpc-error'),
        call('1698-0', 'io.example.other', 'focus_window'),
        { id: '1697-0', at, actor: 'app:x', action: 'interface.refused', outcome: 'denied', detail: { consumer: 'io.example.chat', provider: 'com.aura.aurashelld', interface: 'shell', tool: 'stop_process', reason: 'tool-not-granted' } },
      ],
      retention: { key: 'audit:interface', cap: 50000, written: 50010, retained: 50000, trimmed: 10, oldest: '1600-0' },
      unwritten: 2,
    }]
    : [404, {}]));
  const out = await run('admin', 'audit', '--stream', 'interface', '--consumer', 'io.example.chat', '--provider', 'com.aura.aurashelld/shell', '-n', '4');
  const q = new URL(`http://x${seen[0]!.url}`).searchParams;
  assert.deepEqual(Object.fromEntries(q), { limit: '4', stream: 'interface' });
  assert.match(out, /TIME\s+ACTION\s+CONSUMER\s+INTERFACE\s+TOOL\s+USER\s+RESULT/);
  assert.match(out, /interface\.call\s+io\.example\.chat\s+com\.aura\.aurashelld\/shell\s+focus_window\s+default\s+allowed/);
  assert.match(out, /start_app\s+default\s+rpc-error/);
  assert.match(out, /interface\.refused\s+io\.example\.chat .*stop_process .*refused: tool-not-granted/);
  assert.doesNotMatch(out, /io\.example\.other/, 'filtered by consumer');
  assert.match(out, /kept 50000 of at most 50000 · written 50010 · trimmed 10 · 2 not written since the last start/);
  assert.match(out, /older: aura admin audit --stream interface -n 4 --before 1697-0/);
  const byTool = await run('admin', 'audit', '--stream', 'interface', '--tool', 'focus_window');
  assert.match(byTool, /io\.example\.other/);
  assert.doesNotMatch(byTool, /start_app|stop_process/);
});

test('admin audit: the admin stream by default, --before pages back; filters need --stream interface', async () => {
  const seen = await fakeShell((r) => (r.url.startsWith('/api/admin/audit')
    ? [200, { entries: [{ id: '5-0', at: Date.UTC(2026, 10, 29), actor: 'user:default', action: 'interface.grant.revoked', target: 'app:io.example.chat', outcome: 'ok' }] }]
    : [404, {}]));
  const out = await run('admin', 'audit', '--before', '9-0');
  assert.deepEqual(Object.fromEntries(new URL(`http://x${seen[0]!.url}`).searchParams), { limit: '30', before: '9-0' });
  assert.match(out, /user:default\s+interface\.grant\.revoked\s+app:io\.example\.chat\s+ok/);
  assert.match(out, /keeps about the newest 10000 changes/);
  const before = seen.length;
  await assert.rejects(run('admin', 'audit', '--tool', 'x'), /exit 1/);
  await assert.rejects(run('admin', 'audit', '--stream', 'calls'), /exit 1/);
  assert.equal(seen.length, before, 'usage errors never reach the shell');
});
