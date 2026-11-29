// `POST /api/terminal/sessions/input` (5.16 programmatic input): forwarded to
// the Terminal for an app holding terminal.sessions.list AND
// terminal.sessions.input, audited without the text, over fake grants and a
// fake Terminal instance.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INPUTS_PER_MINUTE, INPUT_TEXT_MAX_BYTES, createInputRoute, type InputAudit } from '../src/lib/terminalInput.ts';
import { createTerminalAccess, terminalSessionInstance } from '../server/terminal-embed.mjs';
import { ROUTE_ACCESS_MANIFEST } from '../src/lib/access/routeManifest.ts';

const TERMINAL = 'com.aura.terminal';
const TX = 'io.lakner.terminalx';
const COUNTER = 'io.example.counter';
const SESSION = 'com.aura.terminal-2#a3';

function route(opts: { grants?: Record<string, string[]>; listed?: string[] | null; now?: () => number; answer?: { status: number; body: string }; owns?: boolean } = {}) {
  const grants = opts.grants ?? { [TX]: ['terminal.sessions.list', 'terminal.sessions.input'] };
  const access = createTerminalAccess({
    systemCopy: async (appId: string) => appId === TERMINAL,
    authorize: async (appId: string, permission: string) => (grants[appId] ?? []).includes(permission),
    sessionGrant: async () => null,
    sessionLife: async () => null,
  });
  const sent: Array<{ instanceId: string; sessionId: string; body: unknown }> = [];
  const audits: InputAudit[] = [];
  const handle = createInputRoute({
    caller: async (request) => {
      const who = request.headers.get('x-test-app');
      return who === 'invalid' ? 'invalid' : who ? { app: { appId: who, instanceId: `${who}-1` }, key: `app:${who}` } : { app: null, key: 'operator' };
    },
    isSystemTerminal: access.isSystemTerminal,
    maySendInput: access.maySendInput,
    sessionInstance: (id) => terminalSessionInstance(id) ?? null,
    listed: async (instanceId) => (instanceId === 'com.aura.terminal-2' ? ('listed' in opts ? opts.listed! : [SESSION]) : null),
    forward: async (instanceId, sessionId, body) => {
      sent.push({ instanceId, sessionId, body: JSON.parse(body) });
      const a = opts.answer ?? { status: 200, body: JSON.stringify({ id: sessionId, sent: { chars: 2, keys: ['Enter'] } }) };
      return { ...a, contentType: 'application/json' };
    },
    audit: async (e) => { audits.push(e); },
    owns: async () => opts.owns !== false,
    now: opts.now,
  });
  const call = async (app: string | null, body: unknown = { text: 'ls', keys: ['Enter'] }, id: string | null = SESSION) => {
    const url = `http://shell/api/terminal/sessions/input${id === null ? '' : `?id=${encodeURIComponent(id)}`}`;
    const res = await handle(new Request(url, {
      method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: app ? { 'x-test-app': app } : {},
    }));
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { call, sent, audits };
}

test('with both grants: forwarded to the session\'s own instance, the Terminal\'s answer returned as is', async () => {
  const r = route();
  const { status, body } = await r.call(TX, { text: 'ls', keys: ['Enter'], paste: true });
  assert.equal(status, 200);
  assert.deepEqual(body, { id: SESSION, sent: { chars: 2, keys: ['Enter'] } });
  assert.deepEqual(r.sent, [{ instanceId: 'com.aura.terminal-2', sessionId: SESSION, body: { text: 'ls', keys: ['Enter'], paste: true } }]);
});

test('the Terminal decides the key names: its refusal comes back unchanged', async () => {
  const r = route({ answer: { status: 400, body: JSON.stringify({ error: 'bad-key', message: 'unknown key "Hyper+X"' }) } });
  const res = await r.call(TX, { keys: ['Hyper+X'] });
  assert.deepEqual([res.status, res.body.error], [400, 'bad-key']);
  assert.equal(r.sent.length, 1, 'the shell did not judge the key name itself');
  assert.equal(r.audits.at(-1)?.outcome, 'failed');
});

test('403 without terminal.sessions.input, without the list grant, and for another app; with a grant hint', async () => {
  for (const grants of [{ [TX]: ['terminal.sessions.list'] }, { [TX]: ['terminal.sessions.input'] }, { [TX]: ['terminal.sessions.list', 'terminal.embed', 'terminal.screen.read'] }]) {
    const r = route({ grants });
    const res = await r.call(TX);
    assert.equal(res.status, 403, JSON.stringify(grants));
    assert.equal(res.body.error, 'not-granted');
    assert.match(String(res.body.hint), /aura grant notif-perms io\.lakner\.terminalx terminal\.sessions\.list terminal\.sessions\.input/);
    assert.deepEqual(r.sent, [], 'nothing reached the Terminal');
    assert.equal(r.audits[0]?.outcome, 'denied', 'the refusal is audited');
  }
  const r = route();
  assert.equal((await r.call(COUNTER)).status, 403);
  assert.equal((await r.call('invalid')).status, 401);
  assert.deepEqual(r.sent, []);
});

test('refused for an unlisted session, a stopped instance, another app\'s session id and a bad id', async () => {
  const r = route({ listed: ['com.aura.terminal-2#a1'] });
  const unlisted = await r.call(TX);
  assert.deepEqual([unlisted.status, unlisted.body.error], [404, 'unknown-session']);
  assert.deepEqual(r.sent, []);
  assert.equal((await route().call(TX, undefined, 'com.aura.terminal-7#a1')).body.error, 'instance-not-running');
  for (const bad of [null, 'io.evil.app-1#a1', 'com.aura.terminal-2', '../x#a1']) {
    assert.equal((await route().call(TX, undefined, bad)).status, 400, String(bad));
  }
});

test('the body is checked for shape and size; the text never reaches the audit', async () => {
  const r = route();
  for (const [body, code] of [
    ['not json', 400], [[1], 400], [{}, 400], [{ text: '' }, 400], [{ text: 5 }, 400], [{ keys: 'Enter' }, 400],
    [{ keys: [''] }, 400], [{ keys: [1] }, 400], [{ paste: 'yes', text: 'a' }, 400], [{ text: 'a', command: 'rm' }, 400],
    [{ text: 'x'.repeat(INPUT_TEXT_MAX_BYTES + 1) }, 413], [{ text: 'é'.repeat(INPUT_TEXT_MAX_BYTES / 2 + 1) }, 413],
    [{ keys: Array(65).fill('a') }, 413],
  ] as Array<[unknown, number]>) {
    assert.equal((await r.call(TX, body)).status, code, JSON.stringify(body).slice(0, 60));
  }
  assert.deepEqual(r.sent, []);
  assert.equal((await r.call(TX, { text: 'x'.repeat(INPUT_TEXT_MAX_BYTES) })).status, 200, 'exactly the cap is fine');
  await r.call(TX, { text: 'secret hunter2', keys: ['Enter'] });
  const last = r.audits.at(-1)!;
  assert.deepEqual(last, {
    caller: 'app:io.lakner.terminalx', app: TX, instance: `${TX}-1`, session: SESSION,
    outcome: 'ok', bytes: 14, keys: ['Enter'], paste: false, status: 200,
  });
  assert.ok(!JSON.stringify(r.audits).includes('hunter2'));
});

test('the System Terminal needs no grant; the manifest rule needs both grants in every mode', async () => {
  const r = route({ grants: {} });
  assert.equal((await r.call(TERMINAL)).status, 200);
  assert.equal((await r.call(null)).status, 200);
  const rule = ROUTE_ACCESS_MANIFEST.routes['/api/terminal/sessions/input']?.methods?.POST;
  assert.ok(rule);
  assert.deepEqual([...rule.allow], ['app-permission', 'owner']);
  assert.deepEqual([...(rule.permissions ?? [])], ['terminal.sessions.list', 'terminal.sessions.input']);
  assert.equal(rule.guard, 'rule');
});

test('rate-limited per caller, and the window resets', async () => {
  let t = 1_000;
  const r = route({ now: () => t });
  for (let i = 0; i < INPUTS_PER_MINUTE; i++) assert.equal((await r.call(TX)).status, 200);
  const over = await r.call(TX);
  assert.deepEqual([over.status, over.body.error], [429, 'rate-limited']);
  assert.equal((await r.call(null)).status, 200, 'another caller has its own bucket');
  t += 60_000;
  assert.equal((await r.call(TX)).status, 200);
});

test('fails closed while core does not hold the grant as privileged (a shell newer than its core, before the restart)', async () => {
  const access = createTerminalAccess({
    systemCopy: async () => false,
    authorize: async () => true, // core's MVP auto-grant for a permission it does not know
    privileged: async (p: string) => ['terminal.sessions.list', 'terminal.screen.read', 'terminal.embed'].includes(p),
    sessionGrant: async () => null,
    sessionLife: async () => null,
  });
  assert.equal(await access.maySendInput(TX), false);
  assert.equal(await access.mayReadTranscripts(TX), false);
  assert.equal(await access.mayReadScreens(TX), true, 'grants core knows keep working');
});

test('R1 D69: another user\'s Terminal is not the caller\'s: 404 as not running, nothing typed, the refusal audited', async () => {
  const r = route({ owns: false });
  const res = await r.call(TX);
  assert.deepEqual([res.status, res.body.error], [404, 'instance-not-running']);
  assert.equal(r.sent.length, 0, 'nothing reached that Terminal');
  assert.equal(r.audits.at(-1)?.outcome, 'denied');
});
