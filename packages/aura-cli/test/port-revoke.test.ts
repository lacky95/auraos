// `aura app perm revoke <app> apps.port`: an exposure the shell could not close is shown.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Command } from 'commander';
import { registerApp } from '../src/commands/app.js';

const saved = process.env['AURA_SHELL_URL'];
let answer: Record<string, unknown> = {};
const server = http.createServer((req, res) => {
  req.resume();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, appId: 'com.x.notes', permission: 'apps.port', permissions: [], changed: true, reloaded: true, ...answer }));
});
after(() => { server.close(); if (saved === undefined) delete process.env['AURA_SHELL_URL']; else process.env['AURA_SHELL_URL'] = saved; });

test('app perm revoke apps.port: warns about a port that is still open, and only then', async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env['AURA_SHELL_URL'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = async () => {
    const lines: string[] = [];
    const was = { log: console.log, error: console.error, warn: console.warn };
    console.log = console.error = console.warn = (m?: unknown) => { lines.push(String(m)); };
    try {
      const p = new Command(); p.exitOverride(); registerApp(p);
      await p.parseAsync(['node', 'aura', 'app', 'perm', 'revoke', 'com.x.notes', 'apps.port']);
    } finally { Object.assign(console, was); }
    return lines.join('\n');
  };
  assert.doesNotMatch(await run(), /still be open/);
  answer = { portsStillOpen: ['still open on com.x.notes-1: into-1: docker says no'] };
  assert.match(await run(), /a port of com\.x\.notes may still be open \(still open on com\.x\.notes-1: into-1: docker says no\)/);
});
