// server/ari-remote.mjs: the remote ARI provider socket. Transport only: the
// subprotocol, no browser Origin, text frames both ways, close reported, and the
// operator-code check handed to the kernel's hub (core runtimes/remote, whose
// handshake is tested in core remote-runtime.test.mjs). A real WebSocket on an
// ephemeral loopback port against a stand-in hub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { generateKeyPairSync, sign } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage, ClientRequest } from 'node:http';
import { WebSocket } from 'ws';
import { attachAriRemote, ARI_REMOTE_SUBPROTOCOL } from '../server/ari-remote.mjs';

interface Conn { send(t: string): void; close(c: number, r: string): void; onMessage(cb: (t: string) => void): void; onClose(cb: () => void): void }
type Claim = (code: string, subject: string) => Promise<boolean>;

/** A stand-in for the kernel hub: the handshake's shape, enrollment through the handed-in claim, then `state` recorded. */
function standInHub() {
  const enrolled = new Set<string>();
  const states: string[] = [];
  let open = 0;
  return {
    enrolled, states, get open() { return open; },
    accept(conn: Conn, opts: { claimOperatorCode: Claim }) {
      open++;
      conn.onClose(() => { open--; });
      let key = '';
      conn.onMessage((text) => {
        const m = JSON.parse(text);
        if (m.op === 'hello') { key = m.key; conn.send(JSON.stringify({ op: 'challenge', nonce: 'bm9uY2U=', enrolled: enrolled.has(key) })); }
        else if (m.op === 'auth') {
          if (enrolled.has(key)) { conn.send(JSON.stringify({ op: 'ready', runtime: 'native' })); return; }
          void opts.claimOperatorCode(m.enrollCode ?? '', 'runtime.enroll:native').then((ok) => {
            if (!ok) { conn.send(JSON.stringify({ op: 'error', code: 'enrollment-refused', message: 'no' })); conn.close(4001, 'enrollment-refused'); return; }
            enrolled.add(key);
            conn.send(JSON.stringify({ op: 'ready', runtime: 'native' }));
          });
        } else if (m.op === 'state') states.push(text);
      });
    },
  };
}

async function harness(validCode: string) {
  const claims: Array<[string, string]> = [];
  const hub = standInHub();
  const server = createServer((_q, r) => { r.statusCode = 404; r.end(); });
  attachAriRemote(server, {
    hub: async () => hub as never,
    claimOperatorCode: async (code: string, subject: string) => { claims.push([code, subject]); return code === validCode && subject === 'runtime.enroll:native'; },
    report: () => {},
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/os/runtimes/remote`;
  return { hub, server, url, claims };
}

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from((publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url').toString('base64');
  return { raw, sign: (m: string) => sign(null, Buffer.from(m), privateKey).toString('base64') };
}

/** Runs the provider side of the handshake; resolves with the frames the kernel sent. */
function provider(url: string, key: ReturnType<typeof keyPair>, enrollCode?: string, headers: Record<string, string> = {}) {
  return new Promise<{ frames: Array<Record<string, unknown>>; ws: WebSocket; status?: number }>((resolve) => {
    const ws = new WebSocket(url, ARI_REMOTE_SUBPROTOCOL, { headers });
    const frames: Array<Record<string, unknown>> = [];
    ws.on('unexpected-response', (_req: ClientRequest, res: IncomingMessage) => resolve({ frames, ws, status: res.statusCode }));
    ws.on('open', () => ws.send(JSON.stringify({
      op: 'hello', v: 1, runtime: 'native', namespace: 'native', key: key.raw,
      descriptor: { title: 'Native', description: 'test provider', version: '0.1.0' },
      capabilities: { isolation: 'none', identity: 'none', readOnlyBinds: false },
    })));
    ws.on('message', (data: Buffer) => {
      const m = JSON.parse(String(data));
      frames.push(m);
      if (m.op === 'challenge') ws.send(JSON.stringify({ op: 'auth', sig: key.sign(`aura-ari-remote-v1\nnative\n${m.nonce}`), ...(!m.enrolled && enrollCode ? { enrollCode } : {}) }));
      if (m.op === 'ready') { ws.send(JSON.stringify({ op: 'state', instances: [], health: { status: 'ok', checks: [] } })); resolve({ frames, ws }); }
      if (m.op === 'error') resolve({ frames, ws });
    });
    ws.on('close', () => resolve({ frames, ws }));
  });
}

test('ari-remote: frames reach the hub and back; the operator code goes to the claim; a close reaches the hub', async () => {
  const h = await harness('CODE-1');
  const key = keyPair();
  const first = await provider(h.url, key, 'CODE-1');
  assert.deepEqual(first.frames.map((f) => f['op']), ['challenge', 'ready']);
  assert.equal(first.frames[0]!['enrolled'], false);
  assert.deepEqual(h.claims, [['CODE-1', 'runtime.enroll:native']]);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.hub.states.length, 1, 'the provider\'s state frame reached the hub');
  assert.equal(h.hub.open, 1);
  first.ws.close();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.hub.open, 0, 'the close reached the hub');
  const again = await provider(h.url, key);
  assert.deepEqual(again.frames.map((f) => f['op']), ['challenge', 'ready']);
  assert.equal(again.frames[0]!['enrolled'], true);
  assert.equal(h.claims.length, 1);
  again.ws.close();
  h.server.close();
});

test('ari-remote: a refused code ends the socket; an upgrade with an Origin or without the subprotocol is refused before the kernel', async () => {
  const h = await harness('CODE-1');
  const key = keyPair();
  const bad = await provider(h.url, key, 'WRONG');
  assert.deepEqual(bad.frames.map((f) => [f['op'], f['code']]), [['challenge', undefined], ['error', 'enrollment-refused']]);
  const browser = await provider(h.url, key, 'CODE-1', { Origin: 'http://os.aura.localhost:3000' });
  assert.equal(browser.status, 400);
  const plain = await new Promise<number>((resolve) => {
    const ws = new WebSocket(h.url);
    ws.on('unexpected-response', (_q: ClientRequest, res: IncomingMessage) => resolve(res.statusCode ?? 0));
    ws.on('open', () => resolve(101));
  });
  assert.equal(plain, 400);
  assert.equal(h.hub.enrolled.size, 0, 'nothing enrolled');
  h.server.close();
});
