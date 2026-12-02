// The Webviewer MCP (src/lib/mcp.ts): protocol and every tool, with the OS faked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleMcp, handleMessage, TOOLS } from '../src/lib/mcp.ts';
import { ContentError } from '../src/lib/content-store.ts';
import { OsCallError } from '../src/lib/os-windows.ts';

function fakes({ wins = [], live = new Set(), flightRefused = false, appResult } = {}) {
  const calls = [];
  const files = new Map();
  const d = {
    store: {
      async putContent(i) {
        const path = i.path ?? 'mcp/abc.md';
        if (path.includes('..')) throw new ContentError('invalid-path', 'bad path');
        const meta = { path, contentType: i.contentType, kind: i.contentType === 'text/markdown' ? 'markdown' : 'text', size: i.content.length, updatedAt: 1 };
        files.set(path, { meta, text: i.content });
        return meta;
      },
      async statContent(p) { return files.get(p)?.meta ?? null; },
      async readContent(p) { const f = files.get(p); if (!f) throw new ContentError('not-found', `no cached file ${p}`); return { meta: f.meta, bytes: Buffer.from(f.text) }; },
      async listContent() { return [...files.values()].map((f) => f.meta); },
      async removeContent(p) { return files.delete(p); },
    },
    windows: {
      async listWindows() { return wins; },
      async openWindow(address, opts) {
        calls.push(['openWindow', address, opts]);
        if (opts.flight && flightRefused) throw new OsCallError(403, 'http-403', 'App com.aura.webviewer may not open flights (needs the system.overlay permission)');
        return 'com.aura.webviewer#a9';
      },
      async navigateWindow(id, address) { calls.push(['navigateWindow', id, address]); },
      async unfoldFlight(id) { calls.push(['unfold', id]); },
      async openAppRef(ref) { calls.push(['openAppRef', ref.appId, ref.instanceId]); return appResult ?? { opened: true, appId: ref.appId, instanceId: ref.instanceId ?? ref.appId }; },
    },
    channel: {
      async sendOpen(id, address) { calls.push(['sendOpen', id, address]); return live.has(id); },
      lastActive: (id) => (id === 'com.aura.webviewer#a2' ? Date.parse('2026-12-01T11:00:00Z') : 0),
    },
  };
  return { d, calls, files };
}

const call = async (d, name, args) => {
  const r = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, d);
  return r.result;
};

test('initialize, tools/list, ping, unknown method', async () => {
  const init = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'webviewer');
  assert.match(init.result.instructions, /set_content/);
  const list = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name), ['open', 'set_content', 'get_content', 'list_content', 'remove_content', 'list_windows']);
  for (const t of TOOLS) assert.equal(t.inputSchema.type, 'object');
  assert.deepEqual((await handleMessage({ jsonrpc: '2.0', id: 3, method: 'ping' })).result, {});
  assert.equal((await handleMessage({ jsonrpc: '2.0', id: 4, method: 'nope' })).error.code, -32601);
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
});

test('HTTP: POST only, parse errors, batches, notifications → 202', async () => {
  const get = await handleMcp(new Request('http://x/api/mcp'));
  assert.equal(get.status, 405);
  const bad = await handleMcp(new Request('http://x/api/mcp', { method: 'POST', body: '{' }));
  assert.equal(bad.status, 400);
  const note = await handleMcp(new Request('http://x/api/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) }));
  assert.equal(note.status, 202);
  const batch = await handleMcp(new Request('http://x/api/mcp', { method: 'POST', body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'ping' }]) }));
  assert.equal((await batch.json()).length, 2);
});

test('open new / flight: a new window of the Webviewer', async () => {
  const { d, calls } = fakes();
  const r = await call(d, 'open', { target: 'https://example.com/', mode: 'new', title: 'Ex' });
  assert.equal(r.isError, false);
  assert.deepEqual(r.structuredContent, { activityId: 'com.aura.webviewer#a9', mode: 'new', address: 'https://example.com/', delivered: 'created' });
  await call(d, 'open', { target: 'example.org', mode: 'flight', flight: { mode: 'free', size: { w: 400, h: 300 }, anchor: { edge: 'right', pos: 0.5 } } });
  assert.deepEqual(calls.at(-1), ['openWindow', 'https://example.org', { flight: { mode: 'free', size: { w: 400, h: 300 }, anchor: { edge: 'right', pos: 0.5 } } }]);
});

test('open flight without system.overlay says why', async () => {
  const { d } = fakes({ flightRefused: true });
  const r = await call(d, 'open', { target: 'https://example.com/', mode: 'flight' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /system\.overlay/);
});

test('open reuse: channel to the window used last, else reload, else a new window', async () => {
  const wins = [
    { activityId: 'com.aura.webviewer#a1', address: '', presentation: 'window', lastTransitionAt: '2026-12-01T10:00:00Z' },
    { activityId: 'com.aura.webviewer#a2', address: '', presentation: 'window', lastTransitionAt: '2026-12-01T09:00:00Z' },
    { activityId: 'com.aura.webviewer#a3', address: '', presentation: 'flight' },
  ];
  let f = fakes({ wins, live: new Set(['com.aura.webviewer#a2']) });
  let r = await call(f.d, 'open', { target: 'https://example.com/' });
  assert.deepEqual([r.structuredContent.activityId, r.structuredContent.delivered], ['com.aura.webviewer#a2', 'channel'], 'last used by the page channel wins');
  f = fakes({ wins });
  r = await call(f.d, 'open', { target: 'https://example.com/', activityId: 'com.aura.webviewer#a3' });
  assert.equal(r.structuredContent.delivered, 'reload');
  assert.deepEqual(f.calls.slice(-2), [['navigateWindow', 'com.aura.webviewer#a3', 'https://example.com/'], ['unfold', 'com.aura.webviewer#a3']]);
  r = await call(f.d, 'open', { target: 'https://example.com/', activityId: 'com.aura.webviewer#a7' });
  assert.equal(r.isError, true);
  f = fakes({ wins: [] });
  r = await call(f.d, 'open', { target: 'https://example.com/' });
  assert.equal(r.structuredContent.delivered, 'created');
});

test('open app refs: their own window; refusals pass through', async () => {
  let f = fakes();
  let r = await call(f.d, 'open', { target: 'com.aura.terminal-6#a17' });
  assert.deepEqual(f.calls.at(-1), ['openAppRef', 'com.aura.terminal', 'com.aura.terminal-6']);
  assert.equal(r.structuredContent.kind, 'app');
  f = fakes({ appResult: { opened: false, appId: 'com.aura.settings', reason: 'com.aura.settings is a system app' } });
  r = await call(f.d, 'open', { target: 'com.aura.settings' });
  assert.deepEqual([r.isError, r.content[0].text], [true, 'com.aura.settings is a system app']);
});

test('open refuses what is no address, and files that are not cached', async () => {
  const { d } = fakes();
  for (const target of ['how to search', 'javascript:alert(1)', 'about:blank']) {
    assert.equal((await call(d, 'open', { target })).isError, true, target);
  }
  const r = await call(d, 'open', { target: '/notes/none.md' });
  assert.match(r.content[0].text, /no cached file notes\/none\.md/);
  assert.match((await call(d, 'open', { target: 'https://x.dev', mode: 'sideways' })).content[0].text, /mode must be/);
  assert.match((await call(d, 'open', { target: 'https://x.dev', flight: { size: { w: 5, h: 5 } } })).content[0].text, /flight\.size/);
  assert.match((await call(d, 'open', { target: 'https://x.dev', bogus: 1 })).content[0].text, /unknown argument bogus/);
  assert.match((await call(d, 'open', {})).content[0].text, /missing target/);
});

test('set_content stores, opens on request; get/list/remove; store errors', async () => {
  const f = fakes({ wins: [] });
  let r = await call(f.d, 'set_content', { content: '# Plan', contentType: 'text/markdown', path: 'notes/plan.md', open: { mode: 'new' } });
  assert.equal(r.isError, false);
  assert.equal(r.structuredContent.address, 'file:///notes/plan.md');
  assert.deepEqual(r.structuredContent.opened, { activityId: 'com.aura.webviewer#a9', mode: 'new', address: 'file:///notes/plan.md', delivered: 'created' });
  r = await call(f.d, 'get_content', { path: 'file:///notes/plan.md' });
  assert.deepEqual([r.structuredContent.content, r.structuredContent.encoding], ['# Plan', 'utf8']);
  r = await call(f.d, 'list_content', {});
  assert.deepEqual(r.structuredContent.files.map((x) => x.address), ['file:///notes/plan.md']);
  r = await call(f.d, 'remove_content', { path: '/notes/plan.md' });
  assert.deepEqual(r.structuredContent, { path: 'notes/plan.md', removed: true });
  r = await call(f.d, 'set_content', { content: 'x', contentType: 'text/plain', path: '../x' });
  assert.deepEqual([r.isError, r.content[0].text], [true, 'invalid-path: bad path']);
  r = await call(f.d, 'get_content', { path: 'gone.md' });
  assert.match(r.content[0].text, /^not-found/);
});

test('list_windows', async () => {
  const { d } = fakes({ wins: [{ activityId: 'com.aura.webviewer#a2', address: 'file:///a.md', presentation: 'window' }] });
  const r = await call(d, 'list_windows', {});
  assert.deepEqual(r.structuredContent.windows, [{ activityId: 'com.aura.webviewer#a2', address: 'file:///a.md', presentation: 'window', lastUsed: Date.parse('2026-12-01T11:00:00Z') }]);
});
