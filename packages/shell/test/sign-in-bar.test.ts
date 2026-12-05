// The setup bar on the sign-in page (owner, 2026-12-03): Limited IP mode's
// notice and switch to the App Hosts address before the sign-in, not after it.
// lib/desktop/signInBar.ts, components/shell/LoginSetupBar.astro, login.astro.
// DOM assertions compare strings only, never elements.
import { dom, resetDom } from './dom.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { escapeJsonForScript } from '@aura/ui/lib/utils';
import type { AuthContext } from '../src/lib/authSurface.ts';

const { authPageHeaders, loginLocation, loginPath, loginReturnPath } = await import('../src/lib/authSurface.ts');
const { signInBar } = await import('../src/lib/desktop/signInBar.ts');
const { AUTO_SWITCH_SECONDS, IP_MODE_TEXT, SETUP_BAR_STAY_KEY } = await import('../src/lib/desktop/setupBar.ts');
const { signInUrl } = await import('../src/lib/desktop/signedOut.ts');
const { classifyHost, hostListed } = await import('../server/host-policy.mjs');

const CHROMIUM = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0';
const WEBKIT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

const page = (host: string, opts: { ua?: string; peer?: string; headers?: Record<string, string> } = {}): AuthContext => ({
  clientAddress: opts.peer ?? '192.168.1.50',
  request: new Request('http://localhost/login', { headers: { host, 'user-agent': opts.ua ?? CHROMIUM, ...(opts.headers ?? {}) } }),
});
const linkOf = (bar: ReturnType<typeof signInBar>) => {
  assert.ok(bar.plan.show && bar.plan.kind === 'link', JSON.stringify(bar.plan));
  return bar.plan;
};

// ── the destination: a same-origin relative path only ────────────────────────

test('next: open-redirect vectors never leave this origin', () => {
  const vectors = [
    'https://evil.example/', 'http:evil.example', '//evil.example', '///evil.example', '/\\evil.example', '\\\\evil.example',
    '/\t/evil.example', '/\n/evil.example', '/\r//evil.example', ' /x', 'javascript:alert(1)', 'data:text/html,x',
    '%2F%2Fevil.example', '%2f%2fevil.example', '/%2F%2Fevil.example', '/%5Cevil.example', '/%5c%5cevil.example',
    '/..//evil.example', '/./\\evil.example', '/x/../\\evil.example', '/%0d%0aLocation:%20//evil.example',
    '/ //evil.example', '/@evil.example', '/x?u=https://evil.example', '/#//evil.example',
    '/login', '/login?next=//evil.example', '/LOGIN/../login', '/setup', '/api/auth/login', '/api/../api/auth/session',
    '', null, undefined, 42, ['/'], { toString: () => '/' }, `/${'a'.repeat(2100)}`,
  ];
  for (const raw of vectors) {
    const ok = loginReturnPath(raw);
    if (ok === null) continue;
    // What survives is a path: it resolves on this origin and on any other one alike.
    assert.equal(new URL(ok, 'http://aura.test').origin, 'http://aura.test', String(raw));
    assert.equal(new URL(ok, 'http://10.0.0.5:3000').origin, 'http://10.0.0.5:3000', String(raw));
    assert.ok(ok.startsWith('/') && !ok.startsWith('//') && !ok.includes('\\'), String(raw));
  }
  // Regression: dot segments that resolve to a protocol-relative `//host` (open redirect before this fix).
  for (const bad of ['/..//evil.example', '/.//evil.example', '/%2e%2e//evil.example', '/%2e//evil.example', '/x/..//evil.example']) {
    assert.equal(loginReturnPath(bad), null, bad);
  }
  for (const bad of ['https://evil.example/', '//evil.example', '/\\evil.example', '%2F%2Fevil.example', '/login', '/setup',
    '/api/auth/login', '/\t/evil.example', 'javascript:alert(1)', null]) {
    assert.equal(loginReturnPath(bad), null, String(bad));
  }
});

test('next round-trips through the switch: built once, read back and checked again at the App Hosts address', () => {
  for (const next of ['/', '/launcher?ws=2&q=a%20b', '/?open=com.aura.docs', '/x/y%2Fz']) {
    const there = new URL(loginPath(next), 'http://10-0-0-5.nip.io:3000');
    assert.equal(there.pathname, '/login');
    assert.equal(loginReturnPath(there.searchParams.get('next')) ?? '/', next, next);
  }
  assert.equal(loginPath(null), '/login');
  assert.equal(loginPath('/'), '/login');
  // The same sign-in URL from every way there: the server's redirect, the desktop's 401 and the switch.
  assert.equal(loginLocation(new Request('http://10.0.0.5:3000/launcher?ws=2')), loginPath('/launcher?ws=2'));
  assert.equal(signInUrl({ pathname: '/launcher', search: '?ws=2', hash: '' }), loginPath('/launcher?ws=2'));
});

// ── the host decision ────────────────────────────────────────────────────────

test('a LAN IP: the sign-in moves to its nip.io address, keeping next', () => {
  for (const ua of [CHROMIUM, FIREFOX, WEBKIT]) {
    const bar = signInBar(page('192.168.1.20:3000', { ua }), '/launcher?ws=2');
    const plan = linkOf(bar);
    assert.equal(plan.reason, 'address');
    assert.equal(plan.href, `http://192-168-1-20.nip.io:3000/login?next=${encodeURIComponent('/launcher?ws=2')}`);
    assert.equal(plan.address, 'http://192-168-1-20.nip.io:3000');
    assert.equal(bar.probeOrigin, 'http://192-168-1-20.nip.io:3000');
    assert.equal(bar.host, '192.168.1.20:3000');
    assert.equal(bar.protocol, 'http:');
  }
  assert.equal(linkOf(signInBar(page('10.0.0.5'), '/')).href, 'http://10-0-0-5.nip.io/login');
});

test('loopback: 127.0.0.1 and ::1 move to os.aura.localhost, WebKit to 127-0-0-1.nip.io (D44)', () => {
  for (const host of ['127.0.0.1:3000', '[::1]:3000', 'localhost:3000', 'aura.localhost:3000']) {
    assert.equal(linkOf(signInBar(page(host, { ua: CHROMIUM }), '/')).href, 'http://os.aura.localhost:3000/login', host);
    assert.equal(linkOf(signInBar(page(host, { ua: FIREFOX }), '/')).href, 'http://os.aura.localhost:3000/login', host);
    const webkit = signInBar(page(host, { ua: WEBKIT }), '/');
    assert.equal(linkOf(webkit).href, 'http://127-0-0-1.nip.io:3000/login', host);
    assert.equal(webkit.probeOrigin, 'http://127-0-0-1.nip.io:3000');
  }
});

test('an address that already carries App Hosts gets no bar: nip.io, os.aura.localhost, a custom domain', () => {
  for (const host of ['192-168-1-20.nip.io:3000', '127-0-0-1.nip.io:3000', 'os.aura.localhost:3000', 'box.aura.example.com', 'aura.example.com:8443']) {
    for (const ua of [CHROMIUM, WEBKIT]) {
      const bar = signInBar(page(host, { ua }), '/launcher');
      assert.deepEqual(bar.plan, { show: false }, host);
      assert.equal(bar.probeOrigin, null, host);
    }
  }
});

test('no loop: every switch target is an address that gets no bar itself', () => {
  for (const host of ['192.168.1.20:3000', '10.0.0.5', '172.16.0.1:3000', '100.64.0.7:3000', '127.0.0.1:3000', '[::1]:3000', 'localhost:3000']) {
    for (const ua of [CHROMIUM, FIREFOX, WEBKIT]) {
      const target = new URL(linkOf(signInBar(page(host, { ua }), '/x')).href);
      assert.notEqual(target.host, host);
      assert.deepEqual(signInBar(page(target.host, { ua }), '/x').plan, { show: false }, `${host} -> ${target.host}`);
    }
  }
});

test('no derivable App Hosts address: the guide, no switch and no extra CSP origin', () => {
  for (const host of ['8.8.8.8:3000', '[2001:db8::1]:3000', '[fe80::1]', 'aura-shell:3000']) {
    const bar = signInBar(page(host), '/');
    assert.deepEqual(bar.plan, { show: true, kind: 'guide', reason: 'address' }, host);
    assert.equal(bar.probeOrigin, null, host);
  }
});

test('an unknown or unlisted Host never reaches the page, so it never steers a switch', () => {
  const env = { AURA_DESKTOP_HOSTS: 'box.aura.example.com' };
  assert.equal(hostListed(classifyHost('box.aura.example.com', null), env), true);
  for (const host of ['evil.example', 'x--192.168.1.20', 'a@b', '192.168.1.20.evil.example']) {
    assert.equal(hostListed(classifyHost(host, null), env), false, host);
  }
  // And a custom name that is served never switches anywhere.
  assert.deepEqual(signInBar(page('192.168.1.20.evil.example'), '/').plan, { show: false });
});

test('forwarded headers steer the plan only from a trusted proxy', () => {
  const spoofed = page('192.168.1.20:3000', { peer: '192.168.1.66', headers: { 'x-forwarded-host': '10.9.9.9', 'x-forwarded-proto': 'https' } });
  const bar = signInBar(spoofed, '/', { AURA_TRUSTED_PROXIES: '' });
  assert.equal(bar.host, '192.168.1.20:3000');
  assert.equal(linkOf(bar).href, 'http://192-168-1-20.nip.io:3000/login');
  const proxied = signInBar(page('aura-shell:3000', { peer: '172.18.0.2', headers: { 'x-forwarded-host': '192.168.1.20', 'x-forwarded-proto': 'https' } }), '/',
    { AURA_TRUSTED_PROXIES: '172.18.0.2' });
  assert.equal(proxied.host, '192.168.1.20');
  assert.equal(proxied.protocol, 'https:');
  assert.equal(linkOf(proxied).href, 'https://192-168-1-20.nip.io/login');
});

// ── the page headers ─────────────────────────────────────────────────────────

const connectSrc = (csp: string) => /connect-src ([^;]*)/.exec(csp)?.[1];

test('CSP: connect-src adds exactly the probe origin, and nothing else ever', () => {
  assert.equal(connectSrc(authPageHeaders().headers['Content-Security-Policy']!), "'self'");
  const bar = signInBar(page('192.168.1.20:3000'), '/');
  const csp = authPageHeaders({ probeOrigin: bar.probeOrigin }).headers['Content-Security-Policy']!;
  assert.equal(connectSrc(csp), "'self' http://192-168-1-20.nip.io:3000");
  assert.ok(csp.includes("form-action 'none'") && csp.includes("frame-ancestors 'none'") && !csp.includes('unsafe-inline'));
  for (const bad of ['*', "'unsafe-inline'", 'http://*.nip.io', 'http://a b', 'https://x.example/path', 'data:', 'http://x.example;script-src *', 'ws://x.example', '']) {
    assert.equal(connectSrc(authPageHeaders({ probeOrigin: bad }).headers['Content-Security-Policy']!), "'self'", bad);
  }
});

test('the sign-in page: plan before headers, the bar before the form, the setup page unchanged', () => {
  const login = readFileSync(new URL('../src/desktop-pages/login.astro', import.meta.url), 'utf-8');
  const front = login.split('---')[1]!;
  assert.ok(front.indexOf('signInBar(Astro, next)') > front.indexOf('loginReturnPath('));
  assert.ok(front.includes('authPageHeaders({ probeOrigin: bar.probeOrigin })'));
  assert.ok(login.indexOf('<LoginSetupBar') < login.indexOf('<form id="login"'));
  // A sign-in during the probe or the countdown happens at the App Hosts address: no password posted here.
  const script = login.slice(login.indexOf('<script is:inline'));
  assert.ok(script.indexOf('await switchSettled()') < script.indexOf("fetch('/api/auth/login'"));
  assert.match(script, /bar\.dataset\.switch === 'countdown' && bar\.dataset\.target\) \{\s*location\.replace\(bar\.dataset\.target\);\s*return;/);
  const setup = readFileSync(new URL('../src/desktop-pages/setup.astro', import.meta.url), 'utf-8');
  assert.ok(setup.includes('authPageHeaders()') && !setup.includes('SetupBar'));
});

// ── the bar's script (LoginSetupBar.astro) in a DOM ──────────────────────────

const SRC = readFileSync(new URL('../src/components/shell/LoginSetupBar.astro', import.meta.url), 'utf-8');
const SCRIPT = (() => {
  const at = SRC.indexOf('<script is:inline nonce={nonce}>');
  return SRC.slice(SRC.indexOf('>', at) + 1, SRC.indexOf('</script>', at));
})();

interface Run {
  replaced: string[];
  fetched: Array<{ url: string; init: RequestInit }>;
  tick: () => void;
  state: () => string | undefined;
  target: () => string | undefined;
  text: () => string;
  link: () => string | null;
  hidden: () => boolean;
  stay: () => void;
}

async function runBar(bar: ReturnType<typeof signInBar>, loc: { host: string; protocol: string; hash?: string }, probe: 'ok' | 'fail', stay = false): Promise<Run> {
  const cfg = bar.plan.show
    ? { host: bar.host, protocol: bar.protocol, plan: bar.plan, seconds: AUTO_SWITCH_SECONDS, stayKey: SETUP_BAR_STAY_KEY, text: IP_MODE_TEXT }
    : null;
  resetDom(`<div id="aura-setup-bar" data-switch="none" hidden><strong id="aura-setup-bar-title"></strong><span id="aura-setup-bar-text"></span>`
    + `<a id="aura-setup-bar-link" hidden></a><button id="aura-setup-bar-stay" hidden></button></div>`
    + `<script type="application/json" id="aura-setup-bar-plan">${escapeJsonForScript(cfg)}</script>`);
  dom.sessionStorage.clear();
  if (stay) dom.sessionStorage.setItem(SETUP_BAR_STAY_KEY, '1');
  const replaced: string[] = [];
  const fetched: Run['fetched'] = [];
  let interval: (() => void) | null = null;
  const location = { host: loc.host, protocol: loc.protocol, hash: loc.hash ?? '', replace: (u: string) => { replaced.push(u); } };
  const fetchFake = (url: string, init: RequestInit) => {
    fetched.push({ url, init });
    return probe === 'ok' ? Promise.resolve(new Response(null, { status: 404 })) : Promise.reject(new TypeError('dns'));
  };
  const timers = {
    setTimeout: () => 0, clearTimeout: () => {},
    setInterval: (fn: () => void) => { interval = fn; return 1; }, clearInterval: () => { interval = null; },
  };
  // eslint-disable-next-line no-new-func
  new Function('location', 'fetch', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'sessionStorage', SCRIPT)(
    location, fetchFake, timers.setTimeout, timers.clearTimeout, timers.setInterval, timers.clearInterval, dom.sessionStorage,
  );
  await new Promise((r) => setImmediate(r));
  const el = (id: string) => dom.document.getElementById(id)!;
  return {
    replaced, fetched,
    tick: () => interval?.(),
    state: () => el('aura-setup-bar').getAttribute('data-switch') ?? undefined,
    target: () => el('aura-setup-bar').getAttribute('data-target') ?? undefined,
    text: () => `${el('aura-setup-bar-title').textContent} ${el('aura-setup-bar-text').textContent}`,
    link: () => el('aura-setup-bar-link').getAttribute('href'),
    hidden: () => el('aura-setup-bar').hasAttribute('hidden'),
    stay: () => (el('aura-setup-bar-stay') as unknown as { click(): void }).click(),
  };
}

test('DOM: a LAN IP shows the notice at once and moves to the sign-in there after the countdown, with the fragment', async () => {
  const bar = signInBar(page('192.168.1.20:3000'), '/launcher?ws=2');
  const run = await runBar(bar, { host: '192.168.1.20:3000', protocol: 'http:', hash: '#w1' }, 'ok');
  const target = `http://192-168-1-20.nip.io:3000/login?next=${encodeURIComponent('/launcher?ws=2')}#w1`;
  assert.equal(run.hidden(), false);
  assert.match(run.text(), /^Limited IP mode\. .*Switching in 3 s/);
  assert.equal(run.link(), target);
  assert.equal(run.state(), 'countdown');
  assert.equal(run.target(), target);
  assert.equal(run.fetched.length, 1);
  assert.equal(run.fetched[0]!.url, 'http://192-168-1-20.nip.io:3000/_aura/host-probe');
  assert.equal(run.fetched[0]!.init.mode, 'no-cors');
  assert.equal(run.fetched[0]!.init.credentials, 'omit');
  for (let i = 0; i < AUTO_SWITCH_SECONDS; i += 1) run.tick();
  assert.deepEqual(run.replaced, [target]);
});

test('DOM: "Stay on this address" stops the move for this tab, and a stayed tab is never moved', async () => {
  const bar = signInBar(page('192.168.1.20:3000'), '/');
  const run = await runBar(bar, { host: '192.168.1.20:3000', protocol: 'http:' }, 'ok');
  run.stay();
  for (let i = 0; i < 5; i += 1) run.tick();
  assert.deepEqual(run.replaced, []);
  assert.equal(run.state(), 'none');
  assert.equal(dom.sessionStorage.getItem(SETUP_BAR_STAY_KEY), '1');
  const again = await runBar(bar, { host: '192.168.1.20:3000', protocol: 'http:' }, 'ok', true);
  for (let i = 0; i < 5; i += 1) again.tick();
  assert.deepEqual(again.replaced, []);
  assert.equal(again.state(), 'none');
  assert.equal(again.link(), 'http://192-168-1-20.nip.io:3000/login', 'the link stays offered');
});

test('DOM: an unreachable App Hosts address shows the guide and leaves the sign-in here', async () => {
  const run = await runBar(signInBar(page('192.168.1.20:3000'), '/'), { host: '192.168.1.20:3000', protocol: 'http:' }, 'fail');
  for (let i = 0; i < 5; i += 1) run.tick();
  assert.deepEqual(run.replaced, []);
  assert.equal(run.state(), 'none');
  assert.equal(run.link(), null);
  assert.match(run.text(), /no app address could be reached/);
});

test('DOM: the plan applies only on the exact address it was made for (5.7: the browser\'s own location)', async () => {
  const bar = signInBar(page('192.168.1.20:3000'), '/');
  for (const loc of [{ host: '192-168-1-20.nip.io:3000', protocol: 'http:' }, { host: '192.168.1.20:3000', protocol: 'https:' }, { host: '192.168.1.20', protocol: 'http:' }]) {
    const run = await runBar(bar, loc, 'ok');
    assert.equal(run.hidden(), true, JSON.stringify(loc));
    assert.equal(run.fetched.length, 0);
    assert.equal(run.state(), 'none');
    assert.deepEqual(run.replaced, []);
  }
});

test('DOM: the guide on a public IP probes nothing and moves nowhere', async () => {
  const run = await runBar(signInBar(page('8.8.8.8:3000'), '/'), { host: '8.8.8.8:3000', protocol: 'http:' }, 'ok');
  assert.equal(run.hidden(), false);
  assert.equal(run.fetched.length, 0);
  assert.deepEqual(run.replaced, []);
  assert.match(run.text(), /^Limited IP mode\. Apps can't open from this address/);
});
