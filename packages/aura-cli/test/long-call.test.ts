// The long synchronous admin calls (nexus install/update) wait as long as the kernel may build
// (INSTALL_CEILING_MS), not fetch's 300 s header timeout (run 20261207-115516-vm6: "fetch failed"
// while the kernel still provisioned). A small loopback server with shortened ceilings stands in for
// the 30 + 15 min; every other call keeps Node's defaults.
//
//   pnpm --filter @aura/cli test
import './helpers/isolated-env.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { INSTALL_CEILING_MS } from '@aura/core';
import { shellFetch } from '../src/lib/identity.js';
import { installWithChoices } from '../src/commands/nexus.js';

let server: http.Server;
before(async () => {
  server = http.createServer((req, res) => {
    const delay = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('delay') ?? 0);
    req.resume();
    setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); }, delay);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env['AURA_SHELL_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env['AURA_INSTANCE_TOKEN'] = 'aura1.instance-token';
});
after(() => { server.closeAllConnections(); server.close(); });

test('the install ceiling is the kernel\'s own (aura-base build 30 min + provisioning 15 min), above fetch\'s 300 s', () => {
  assert.equal(INSTALL_CEILING_MS, 45 * 60_000);
  assert.ok(INSTALL_CEILING_MS > 300_000);
});

test('waitUpTo: a call whose headers come after a delay longer than the default would allow still succeeds', async () => {
  // Scaled: the server answers after 1.5 s, the call may wait 4 s (as the install waits 45 min for a 300 s+ build).
  const res = await shellFetch('/api/nexus/install?delay=1500', { method: 'POST', body: '{}', waitUpTo: 4000 });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test('the ceiling is real: past it the call fails fast with a headers timeout, it never hangs', async () => {
  const t0 = Date.now();
  await assert.rejects(
    shellFetch('/api/nexus/install?delay=3000', { method: 'POST', body: '{}', waitUpTo: 400 }),
    (e: Error & { cause?: { code?: string } }) => e.message === 'fetch failed' && e.cause?.code === 'UND_ERR_HEADERS_TIMEOUT',
  );
  assert.ok(Date.now() - t0 < 2500, `failed after ${Date.now() - t0} ms`);
});

test('only nexus install/update get the long dispatcher; every other call keeps the default', async () => {
  const seen: { url: string; dispatcher: boolean }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), dispatcher: Boolean((init as { dispatcher?: unknown } | undefined)?.dispatcher) });
    return real(input, init);
  }) as typeof fetch;
  try {
    await shellFetch('/api/apps');
    await shellFetch('/api/nexus/install', { method: 'POST', body: '{}' });
    await installWithChoices('/api/nexus/install', { ref: 'io.example.x' }, {}, 'install').catch(() => null);
  } finally {
    globalThis.fetch = real;
  }
  const calls = seen.filter((s) => !s.url.startsWith('data:'));
  assert.equal(calls[0]!.dispatcher, false, 'a plain GET: default');
  assert.equal(calls[1]!.dispatcher, false, 'shellFetch without waitUpTo: default, even on the install path');
  assert.equal(calls[2]!.dispatcher, true, 'installWithChoices: the long dispatcher');
});
