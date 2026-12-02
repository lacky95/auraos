// D116 §2.3/§2.4/§3: the root jump approval (lib/rootSessions.ts) with its dependencies faked: the kernel's plan
// refuses before anything is asked; a fresh approval names target, identity, HOME, runtime and restrictions; the
// grant is bound to the plan; audited.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RootGrants } from '@aura/core';
import { postRootSession, rootApprovalDetails, type RootSessionDeps } from '../src/lib/rootSessions.ts';

const ctx = (body: unknown) => ({ request: new Request('http://x/api/sessions/root', { method: 'POST', body: JSON.stringify(body) }) }) as never;
const plan = (target: string, home: 'private' | 'root') => ({ target, home, runtime: 'container', config: 'cfg-1', privateHome: home === 'private', master: target === 'master' });

function deps(o: { refuse?: Error; approve?: boolean } = {}) {
  const asked: Array<Record<string, unknown>> = [];
  const audits: Array<{ action: string; opts: Record<string, unknown> }> = [];
  const grants = new RootGrants();
  const d: RootSessionDeps = {
    ownerAction: async (_c, req) => { asked.push(req as never); return o.approve === false ? new Response('{}', { status: 202 }) : { by: { kind: 'operator' }, detail: {} } as never; },
    audit: async (_a, action, opts) => { audits.push({ action, opts: opts as never }); },
    plan: async (target, home) => { if (o.refuse) throw o.refuse; return plan(target, home); },
    grants,
    ownerId: () => 'default',
  };
  return { d, asked, audits, grants };
}

test('a fresh approval naming the binding; the grant is bound to target, HOME, runtime configuration and its session', async () => {
  const t = deps();
  const res = await postRootSession(ctx({ target: 'master', home: 'root' }), t.d);
  assert.equal(res.status, 200);
  const body = await res.json() as { grant: string; sessionId: string };
  assert.equal(t.asked[0]!['level'], 'fresh');
  assert.deepEqual((t.asked[0]!['payload'] as Record<string, unknown>)['rootSession'], { target: 'master', home: 'root', runtime: 'container', config: 'cfg-1' });
  const details = (t.asked[0]!['details'] as string[]).join('\n');
  for (const want of [/Target: the master/, /Linux root \(uid 0\)/, /HOME: the independent root home \/root\. Your Private Home is NOT mounted/, /Runtime: container/, /no Docker socket/, /one session only/]) assert.match(details, want);
  assert.equal(t.audits[0]!.action, 'root.granted');
  assert.equal(t.grants.consume(body.grant, 'default', 'master', 'private'), null, 'not for another HOME');
  const again = await (await postRootSession(ctx({ target: 'master', home: 'root' }), t.d)).json() as { grant: string; sessionId: string };
  assert.deepEqual(t.grants.consume(again.grant, 'default', 'master', 'root'), { target: 'master', home: 'root', runtime: 'container', config: 'cfg-1', sessionId: again.sessionId });
});

test('the approval says when Private Home data becomes accessible (§3)', () => {
  assert.match(rootApprovalDetails(plan('io.x-1', 'private')).join('\n'), /Your Private Home data IS accessible/);
  assert.match(rootApprovalDetails(plan('io.x-1', 'private')).join('\n'), /the instance io\.x-1/);
});

test('R-A (owner 2026-12-01 §2): a root session in an instance says before approval that it can read the app\'s credentials; the master does not', () => {
  assert.match(rootApprovalDetails(plan('io.x-1', 'root')).join('\n'), /can read the app's credentials and act as the app/);
  assert.match(rootApprovalDetails(plan('io.x-1', 'private')).join('\n'), /can read the app's credentials and act as the app/);
  assert.doesNotMatch(rootApprovalDetails({ ...plan('master', 'root'), master: true }).join('\n'), /app's credentials/);
});

test('refused before anything is asked: bad body, an unsupported or unconfigured runtime, an unknown instance; not approved = no grant', async () => {
  for (const body of [{}, { target: 'master' }, { target: 'master', home: 'master' }, { target: 'master', home: 'app' }, { target: '../x', home: 'root' }]) {
    const t = deps();
    assert.equal((await postRootSession(ctx(body), t.d)).status, 400, JSON.stringify(body));
    assert.equal(t.asked.length, 0);
  }
  const unsupported = deps({ refuse: Object.assign(new Error('Cannot create root session.\n\nTarget: io.x-1\nRuntime: proot'), { code: 'feature-unsupported' }) });
  const r = await postRootSession(ctx({ target: 'io.x-1', home: 'root' }), unsupported.d);
  assert.equal(r.status, 409);
  const body = await r.json() as { error: string; message: string };
  assert.equal(body.error, 'feature-unsupported');
  assert.match(body.message, /Cannot create root session/);
  assert.equal(unsupported.asked.length, 0, 'never asked for a session that cannot be created');
  const missing = deps({ refuse: Object.assign(new Error('Instance not found: io.y-1'), { reason: 'installation-unresolved' }) });
  assert.equal((await postRootSession(ctx({ target: 'io.y-1', home: 'root' }), missing.d)).status, 404);
  const t = deps({ approve: false });
  assert.equal((await postRootSession(ctx({ target: 'master', home: 'root' }), t.d)).status, 202);
  assert.deepEqual(t.audits, []);
});
