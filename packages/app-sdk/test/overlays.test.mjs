// os.shell.overlays (owner, 2026-12-23: the Shell Overlay API) against a fake
// OS: routes, bodies, the Bearer, errors, waitForInteraction, the anchor ids,
// and current() inside an overlay frame (messages to the shell only).
//
//   pnpm --filter @aura/app-sdk test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { OverlaysApi, ShellApi, OverlaysError, OVERLAY_FRAME_NAME_PREFIX } from '../dist/overlays.js';
import { OsClient } from '../dist/OsClient.js';
import { SHELL_ANCHORS } from '../dist/anchors.js';
import { isAuraChannelRouteAllowed } from '../dist/auraChannel.js';

async function fakeOs(t, reply) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : undefined });
    const [status, data, headers = {}] = reply(seen.at(-1));
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(data));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return { base: `http://127.0.0.1:${server.address().port}`, seen };
}

const ov = (over = {}) => ({ id: 'ovl_1', appId: 'a.b', instanceId: 'a.b-1', state: 'active', spec: { type: 'popover' }, createdAt: 1, updatedAt: 1, ...over });

test('calls: routes, bodies and the Bearer; 404 reads as null; errors carry the code', async (t) => {
  const os = await fakeOs(t, ({ method, url }) => {
    if (method === 'POST') return [201, { overlay: ov() }];
    if (method === 'PATCH') return [200, { overlay: ov() }];
    if (method === 'DELETE' && url.startsWith('/api/overlays?')) return [200, { removed: 2 }];
    if (method === 'DELETE') return [200, { overlay: ov({ state: 'removed', removedReason: 'removed' }) }];
    if (url === '/api/overlays') return [200, { items: [ov()] }];
    if (url === '/api/overlays/ovl_gone') return [404, { error: 'not-found', message: 'No such overlay' }];
    if (url === '/api/overlays/ovl_bad') return [400, { error: 'unknown-anchor', message: 'x' }];
    return [200, ov()];
  });
  const api = new OverlaysApi({ base: os.base, token: 'tok' });
  const spec = { type: 'popover', position: { anchor: 'shell.launcher', placement: 'top' }, content: { mode: 'native', body: 'Hi' } };
  assert.equal((await api.create(spec)).overlay.id, 'ovl_1');
  await api.update('ovl_1', { group: null });
  assert.equal((await api.list()).length, 1);
  assert.equal((await api.get('ovl_1')).id, 'ovl_1');
  assert.equal(await api.get('ovl_gone'), null);
  await assert.rejects(api.get('ovl_bad'), (e) => e instanceof OverlaysError && e.status === 400 && e.code === 'unknown-anchor');
  assert.equal((await api.remove('ovl_1')).removedReason, 'removed');
  assert.equal(await api.removeAll({ group: 'tour' }), 2);
  assert.ok(os.seen.every((r) => r.auth === 'Bearer tok'));
  assert.deepEqual(os.seen.map((r) => `${r.method} ${r.url}`), [
    'POST /api/overlays', 'PATCH /api/overlays/ovl_1', 'GET /api/overlays', 'GET /api/overlays/ovl_1',
    'GET /api/overlays/ovl_gone', 'GET /api/overlays/ovl_bad', 'DELETE /api/overlays/ovl_1', 'DELETE /api/overlays?group=tour',
  ]);
  assert.deepEqual(os.seen[0].body, spec);
  assert.deepEqual(os.seen[1].body, { group: null });
});

test('waitForInteraction: an interaction, a removal', async (t) => {
  let n = 0;
  const os = await fakeOs(t, () => {
    n++;
    if (n === 1) return [200, ov({ lastInteraction: { kind: 'button', id: 'next', at: 5 } }), { 'X-Aura-Wait-Reason': 'interaction' }];
    return [200, ov({ state: 'removed', removedReason: 'dismissed' }), { 'X-Aura-Wait-Reason': 'removed' }];
  });
  const api = new OverlaysApi({ base: os.base, token: 'tok' });
  const a = await api.waitForInteraction('ovl_1', { after: 0, timeoutMs: 1000 });
  assert.equal(a.status, 'interaction');
  assert.equal(a.interaction.id, 'next');
  assert.match(os.seen[0].url, /waitFor=interaction&timeout=1&after=0$/);
  const b = await api.waitForInteraction('ovl_1', { after: 5, timeoutMs: 1000 });
  assert.equal(b.status, 'removed');
});

test('osClient.shell: overlays and the public anchor ids', () => {
  const c = new OsClient();
  assert.ok(c.shell instanceof ShellApi);
  assert.ok(c.shell.overlays instanceof OverlaysApi);
  assert.deepEqual([...c.shell.anchors.ids], SHELL_ANCHORS.map((a) => a.id));
  assert.ok(Object.isFrozen(c.shell.anchors.ids));
});

test('current(): null outside an overlay frame; inside, only aura.overlay.* to the shell', () => {
  const api = new OverlaysApi();
  assert.equal(api.current(), null, 'no window (Node)');
  const posted = [];
  const top = { postMessage: (m, origin) => posted.push({ m, origin }) };
  globalThis.window = { name: 'something', top };
  globalThis.document = {};
  globalThis.__AURA_RUNTIME__ = undefined;
  try {
    assert.equal(api.current(), null, 'an ordinary frame');
    window.name = `${OVERLAY_FRAME_NAME_PREFIX}ovl_7`;
    const h = api.current();
    assert.equal(h.id, 'ovl_7');
    // Without the runtime bootstrap there is no verified shell to talk to: nothing is sent.
    h.resize(300, 200);
    h.action('done', { ok: true });
    h.close();
    for (const p of posted) assert.ok(p.m.type.startsWith('aura.overlay.'));
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
  for (const t of ['aura.overlay.resize', 'aura.overlay.close', 'aura.overlay.action']) {
    assert.equal(isAuraChannelRouteAllowed(t, 'app', 'shell'), true, t);
    assert.equal(isAuraChannelRouteAllowed(t, 'shell', 'app'), false, t);
    assert.equal(isAuraChannelRouteAllowed(t, 'embedded-app', 'shell'), false, t);
  }
});
