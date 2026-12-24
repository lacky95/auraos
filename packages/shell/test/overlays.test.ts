/**
 * App overlays (owner, 2026-12-23: the Shell Overlay API): the server service
 * (lib/overlays/service.ts) with core's contract, the HTML sanitizer, the
 * placement maths, the AuraChannel rules for overlay frames, the route access
 * rules and the desktop layer (lib/presentation/overlays/layer.ts) under the
 * presentation arbiter. Positive and negative.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dom, resetDom } from './dom.ts';
import * as core from '@aura/core';

const { OverlayService, OverlayError } = await import('../src/lib/overlays/service.ts');
const { sanitizeOverlayHtml, sanitizeStyle, safeOverlayUrl } = await import('../src/lib/presentation/overlays/sanitize.ts');
const { placeBox, placeBanner, spotlightPath } = await import('../src/lib/presentation/overlays/place.ts');
const { authorizeShellMessage, OVERLAY_FRAME_ONLY } = await import('../src/lib/auraChannelShell.ts');
const { OVERLAY_FRAME_SANDBOX, APP_FRAME_SELECTOR, isOverlayFrame } = await import('../src/lib/appFrame.ts');
const { ROUTE_ACCESS_MANIFEST } = await import('../src/lib/access/routeManifest.ts');
const { effectiveRule } = await import('../src/lib/access/resolve.ts');
const { OverlayLayer, appGlyph } = await import('../src/lib/presentation/overlays/layer.ts');
const { registerAnchor } = await import('../src/lib/presentation/anchors.ts');
const { resetPresentationForTests, activeSurfaces } = await import('../src/lib/presentation/arbiter.ts');

// ── a service with a fake bus and clock ─────────────────────────────────────

function fakeBus() {
  const handlers = new Map<string, Set<(p: any) => void>>();
  const emitted: Array<{ ev: string; p: any }> = [];
  return {
    emitted,
    on(ev: string, fn: (p: any) => void) { (handlers.get(ev) ?? handlers.set(ev, new Set()).get(ev)!).add(fn); },
    off(ev: string, fn: (p: any) => void) { handlers.get(ev)?.delete(fn); },
    emit(ev: string, p: unknown) { emitted.push({ ev, p }); for (const fn of [...(handlers.get(ev) ?? [])]) fn(p); },
  };
}

function setup(opts: { alive?: (id: string) => boolean; contract?: boolean } = {}) {
  const bus = fakeBus();
  let t = 1_000_000;
  let n = 0;
  const timers: Array<{ at: number; fn: () => void; dead?: boolean }> = [];
  const svc = new OverlayService({
    bus,
    contract: () => (opts.contract === false ? null : core as never),
    now: () => t,
    newId: () => `ovl_${++n}`,
    instanceAlive: opts.alive,
    setTimer: (fn, ms) => { const x = { at: t + ms, fn }; timers.push(x); return x; },
    clearTimer: (x) => { (x as { dead?: boolean }).dead = true; },
  });
  svc.start();
  const advance = (ms: number) => {
    t += ms;
    for (const x of timers) if (!x.dead && x.at <= t) { x.dead = true; x.fn(); }
  };
  return { svc, bus, advance, now: () => t };
}

const A = { appId: 'com.acme.tour', instanceId: 'com.acme.tour-1', userId: 'default' };
const A2 = { appId: 'com.acme.tour', instanceId: 'com.acme.tour-2', userId: 'default' };
const B = { appId: 'com.other.app', instanceId: 'com.other.app-1', userId: 'default' };
const VIEWER = { userId: 'default', role: 'owner' };
const pop = (extra: Record<string, unknown> = {}) => ({
  type: 'popover', position: { anchor: 'shell.launcher', placement: 'top' },
  content: { mode: 'native', title: 'Start here', body: 'Open the **launcher**.', buttons: [{ id: 'next', label: 'Next', primary: true }] },
  ...extra,
});

const code = (fn: () => unknown): string => {
  try { fn(); } catch (err) { if (err instanceof OverlayError) return `${err.status} ${err.code}`; throw err; }
  return 'ok';
};

test('contract: shell.overlays is built in, enforced and privileged; reserved names are not permissions', () => {
  assert.equal(core.OVERLAYS_PERMISSION, 'shell.overlays');
  assert.ok(core.BUILTIN_PERMISSIONS.includes('shell.overlays' as never));
  assert.ok(core.ENFORCED_PERMISSIONS.includes('shell.overlays'));
  assert.ok(core.isPrivilegedPermission('shell.overlays'), 'declaring it is not enough');
  for (const p of core.RESERVED_OVERLAY_PERMISSIONS) {
    assert.ok(!core.BUILTIN_PERMISSIONS.includes(p as never), p);
    assert.ok(!core.isPrivilegedPermission(p), p);
  }
});

test('create: the owner is the verified instance; the spec is validated and normalized', () => {
  const { svc, bus } = setup();
  const o = svc.create(A, pop());
  assert.equal(o.appId, A.appId);
  assert.equal(o.instanceId, A.instanceId);
  assert.equal(o.spec.dismissible, true);
  assert.equal(o.spec.blockOutside, false);
  assert.deepEqual(bus.emitted.at(-1), { ev: 'overlay:changed', p: { id: o.id, appId: A.appId, instanceId: A.instanceId, change: 'created' } });
  // A body field naming another app changes nothing: strict schema refuses unknown fields.
  assert.equal(code(() => svc.create(A, { ...pop(), appId: 'com.other.app' })), '400 invalid-overlay');
});

test('create: invalid specs are refused', () => {
  const { svc } = setup();
  const bad: Array<[string, unknown]> = [
    ['unknown type', pop({ type: 'modal' })],
    ['unknown anchor', pop({ position: { anchor: 'shell.nope' } })],
    ['internal alias', pop({ position: { anchor: 'notifications' } })],
    ['a highlight needs a target', { type: 'highlight', position: { viewport: 'center' } }],
    ['a popover needs content', { type: 'popover', position: { viewport: 'center' } }],
    ['banner only top or bottom', { type: 'banner', position: { viewport: 'left' }, content: { mode: 'native', body: 'x' } }],
    ['blockOutside only on a spotlight', pop({ blockOutside: true })],
    ['title claims AuraOS', pop({ content: { mode: 'native', title: 'AuraOS Security', body: '' } })],
    ['title claims System', pop({ content: { mode: 'native', title: 'System update required', body: '' } })],
    ['zero-width trick', pop({ content: { mode: 'native', title: 'Aura​OS', body: '' } })],
    ['native text over 4 KB', pop({ content: { mode: 'native', body: 'é'.repeat(2100) } })],
    ['html over 32 KB', pop({ content: { mode: 'html', html: 'x'.repeat(33 * 1024) } })],
    ['frame too small', pop({ content: { mode: 'frame', path: '/tour', width: 50, height: 200 } })],
    ['frame too large', pop({ content: { mode: 'frame', path: '/tour', width: 200, height: 900 } })],
    ['frame address', pop({ content: { mode: 'frame', path: 'https://evil.example/', width: 200, height: 200 } })],
    ['frame protocol-relative', pop({ content: { mode: 'frame', path: '//evil.example/', width: 200, height: 200 } })],
    ['frame reserved path', pop({ content: { mode: 'frame', path: '/_aura/handoff', width: 200, height: 200 } })],
    ['ttl too long', pop({ ttlMs: 10 * 60 * 60 * 1000 })],
  ];
  for (const [why, spec] of bad) {
    const c = code(() => svc.create(A, spec));
    assert.ok(c === '400 invalid-overlay' || c === '400 unknown-anchor', `${why}: ${c}`);
  }
  assert.equal(svc.list(A).length, 0);
});

test('html content is sanitized before it is stored', () => {
  const { svc } = setup();
  const o = svc.create(A, pop({ content: { mode: 'html', html: '<p onclick="x()">Hi<script>alert(1)</script><a href="javascript:alert(1)">l</a></p>' } }));
  assert.equal((o.spec.content as { html: string }).html, '<p>Hi<a>l</a></p>');
});

test('ownership: another app or instance gets 404 for reading, changing and removing', () => {
  const { svc } = setup();
  const o = svc.create(A, pop());
  for (const who of [B, A2]) {
    assert.equal(code(() => svc.get(who, o.id)), '404 not-found');
    assert.equal(code(() => svc.update(who, o.id, { dismissible: false })), '404 not-found');
    assert.equal(code(() => svc.remove(who, o.id)), '404 not-found');
    assert.equal(svc.list(who).length, 0);
    assert.equal(svc.removeAll(who), 0);
  }
  assert.equal(svc.get(A, o.id).state, 'active', 'untouched');
});

test('update: the merged spec is validated again; type stays; null clears', () => {
  const { svc } = setup();
  const o = svc.create(A, pop({ group: 'tour' }));
  assert.equal(code(() => svc.update(A, o.id, { type: 'banner' })), '400 invalid-overlay');
  assert.equal(code(() => svc.update(A, o.id, { content: null })), '400 invalid-overlay', 'a popover keeps content');
  const u = svc.update(A, o.id, { position: { anchor: 'shell.dock', placement: 'top-start' }, group: null });
  assert.equal((u.spec.position as { anchor: string }).anchor, 'shell.dock');
  assert.equal(u.spec.group, undefined);
});

test('limits: 8 live per instance, then 429; the rate limit counts writes', () => {
  const { svc, advance } = setup();
  for (let i = 0; i < 8; i++) svc.create(A, pop());
  assert.equal(code(() => svc.create(A, pop())), '429 too-many-overlays');
  assert.equal(svc.create(A2, pop()).instanceId, A2.instanceId, 'per instance');
  advance(20_000);
  const r = setup();
  for (let i = 0; i < 30; i++) { const o = r.svc.create(B, pop()); r.svc.remove(B, o.id); i++; }
  assert.equal(code(() => r.svc.create(B, pop())), '429 rate-limited');
  r.advance(10_001);
  assert.equal(code(() => r.svc.create(B, pop())), 'ok');
});

test('cleanup: ttl, instance stop, app removed or disabled, revoke; a removed overlay stays readable a minute', () => {
  const { svc, bus, advance } = setup();
  const reasonOf = (id: string) => svc.get(A, id).removedReason;
  const t1 = svc.create(A, pop({ ttlMs: 5_000 }));
  advance(5_000);
  assert.equal(reasonOf(t1.id), 'expired');
  const s1 = svc.create(A, pop());
  bus.emit('app:stateChanged', { instanceId: A.instanceId, appId: A.appId, state: 'stopped', port: null });
  assert.equal(reasonOf(s1.id), 'instance-stopped');
  const r1 = svc.create(A, pop());
  bus.emit('app:removed', { appId: A.appId });
  assert.equal(reasonOf(r1.id), 'app-removed');
  const d1 = svc.create(A, pop());
  bus.emit('app:enabledChanged', { appId: A.appId, enabled: true });
  assert.equal(svc.get(A, d1.id).state, 'active', 'enabling removes nothing');
  bus.emit('app:enabledChanged', { appId: A.appId, enabled: false });
  assert.equal(reasonOf(d1.id), 'app-disabled');
  const p1 = svc.create(A, pop());
  const other = svc.create(B, pop());
  bus.emit('permissions:changed', { subjectKind: 'app', subjectId: A.appId, permission: 'shell.flight', change: 'revoked' });
  assert.equal(svc.get(A, p1.id).state, 'active', 'another permission');
  bus.emit('permissions:changed', { subjectKind: 'app', subjectId: A.appId, permission: 'shell.overlays', change: 'revoked' });
  assert.equal(reasonOf(p1.id), 'permission-revoked');
  assert.equal(svc.get(B, other.id).state, 'active', 'only that app');
  advance(61_000);
  assert.equal(code(() => svc.get(A, p1.id)), '404 not-found', 'forgotten after a minute');
});

test('cleanup: an instance gone without an event is pruned', () => {
  let alive = true;
  const { svc } = setup({ alive: () => alive });
  const o = svc.create(A, pop());
  alive = false;
  assert.deepEqual(svc.listForViewer(VIEWER), []);
  assert.equal(svc.get(A, o.id).removedReason, 'instance-stopped');
});

test('the desktop: lists its user\'s overlays, dismisses any, force-hides all; reports interactions', async () => {
  const { svc, bus } = setup();
  const a = svc.create(A, pop());
  const b = svc.create(B, pop());
  svc.create({ ...B, instanceId: 'com.other.app-9', userId: 'u2' }, pop());
  assert.deepEqual(svc.listForViewer(VIEWER).map((o) => o.id), [a.id, b.id], 'only its user\'s');
  assert.deepEqual(svc.listForViewer({ userId: 'u2', role: 'member' }).length, 1);
  // Interactions: a native button of that overlay only.
  assert.equal(code(() => svc.interact(VIEWER, a.id, { kind: 'button', id: 'nope' })), '400 unknown-button');
  assert.equal(code(() => svc.interact(VIEWER, a.id, { kind: 'action', id: 'x' })), '400 not-a-frame');
  const wait = svc.waitFor(A, a.id, { timeoutMs: 10_000 });
  svc.interact(VIEWER, a.id, { kind: 'button', id: 'next' });
  const r = await wait;
  assert.equal(r.reason, 'interaction');
  assert.equal(r.overlay.lastInteraction?.kind, 'button');
  assert.equal(bus.emitted.at(-1)?.ev, 'overlay:interacted');
  assert.equal(svc.dismiss(VIEWER, a.id).removedReason, 'dismissed');
  assert.equal(code(() => svc.dismiss({ userId: 'u2', role: 'member' }, b.id)), '404 not-found', 'another user\'s desktop');
  assert.equal(svc.dismiss(VIEWER, b.id, 'force-hidden').removedReason, 'force-hidden');
});

test('waitFor: another app 404; removal ends the wait', async () => {
  const { svc } = setup();
  const o = svc.create(A, pop());
  await assert.rejects(svc.waitFor(B, o.id, { timeoutMs: 10 }), (e: unknown) => e instanceof OverlayError && e.status === 404);
  const w = svc.waitFor(A, o.id, { timeoutMs: 10_000 });
  svc.remove(A, o.id);
  assert.equal((await w).reason, 'removed');
});

test('a core without the contract: 503, nothing drawn (restart pending)', () => {
  const { svc } = setup({ contract: false });
  assert.equal(code(() => svc.create(A, pop())), '503 overlays-unavailable');
  assert.equal(code(() => svc.listForViewer(VIEWER)), '503 overlays-unavailable');
});

// ── the sanitizer ───────────────────────────────────────────────────────────

test('sanitizer: drops scripts, handlers, dangerous URLs, forms, frames, svg and style escapes', () => {
  const cases: Array<[string, string]> = [
    ['<script>alert(1)</script>ok', 'ok'],
    ['<SCRIPT src=//x></SCRIPT>ok', 'ok'],
    ['<img src=x onerror=alert(1)>', ''],
    ['<img src="https://cdn.example/a.png" onerror="alert(1)" alt="a">', '<img src="https://cdn.example/a.png" alt="a" referrerpolicy="no-referrer" loading="lazy" decoding="async">'],
    ['<a href="javascript:alert(1)">x</a>', '<a>x</a>'],
    ['<a href="jav&#x09;ascript:alert(1)">x</a>', '<a>x</a>'],
    ['<a href="&#106;avascript:alert(1)">x</a>', '<a>x</a>'],
    ['<a href=" data:text/html,<script>">x</a>', '<a>x</a>'],
    ['<a href="http://plain.example/">x</a>', '<a>x</a>'],
    ['<a href="https://ok.example/p" target="_top">x</a>', '<a href="https://ok.example/p" rel="noopener noreferrer">x</a>'],
    ['<form action="https://x"><input name="p"><button>Go</button></form>after', 'after'],
    ['<iframe src="https://x"></iframe>t', 't'],
    ['<svg><script>alert(1)</script></svg>t', 't'],
    ['<math><mi xlink:href="javascript:1">x</mi></math>t', 't'],
    ['<style>body{display:none}</style>t', 't'],
    ['<object data="x"></object><embed src="x">t', 't'],
    ['<!-- <script>x</script> -->t', 't'],
    ['<p style="color: red; background: url(javascript:x)">t</p>', '<p style="color: red">t</p>'],
    ['<p style="position: fixed; top: 0">t</p>', '<p>t</p>'],
    ['<p style="color: expression(alert(1))">t</p>', '<p>t</p>'],
    ['<p style="color: var(--aura-color-primary); width: calc(100% - 4px)">t</p>', '<p style="color: var(--aura-color-primary); width: calc(100% - 4px)">t</p>'],
    ['<p style="color: var(--evil)">t</p>', '<p>t</p>'],
    ['<p style="font-family: \\65 xpression">t</p>', '<p>t</p>'],
    ['<div id="aura-owner-password" name="x" class="a b">t</div>', '<div class="a b">t</div>'],
    ['<b>unclosed <i>tags', '<b>unclosed <i>tags</i></b>'],
    ['</p>stray <span title="a&quot;b>c">x</span>', 'stray <span title="a&quot;b&gt;c">x</span>'],
    ['1 < 2 &amp; 3 &lt;script&gt;', '1 &lt; 2 &amp; 3 &lt;script&gt;'],
    ['<custom-el onclick=x>kept text</custom-el>', 'kept text'],
    ['<template><img src=x onerror=1></template>t', 't'],
    // Raw text ends at the first </noscript>, as a browser with scripts on reads it: the rest is inert text.
    ['<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>t', '"&gt;t'],
  ];
  for (const [input, want] of cases) assert.equal(sanitizeOverlayHtml(input), want, input);
});

test('sanitizer: idempotent, and nothing executable survives a hostile corpus', () => {
  const corpus = [
    '<div><p>Text <b>bold</b> <a href="https://x.example">l</a></p><ul><li>a</li></ul><table><tr><td colspan="2">c</td></tr></table></div>',
    '<scr<script>ipt>alert(1)</script>', '<<script>script>alert(1)<</script>/script>', '<img/src="x"/onerror=alert(1)>',
    '<a href="https://x" onmouseover=alert(1)>x</a>', '<p/onclick=alert(1)>x', '<div style="background-image:url(https://t)">x</div>',
    '"><img src=x onerror=alert(1)>', '<body onload=alert(1)>', '<meta http-equiv="refresh" content="0;url=https://x">',
  ];
  for (const html of corpus) {
    const once = sanitizeOverlayHtml(html);
    assert.equal(sanitizeOverlayHtml(once), once, `idempotent: ${html}`);
    assert.doesNotMatch(once, /<script|<iframe|<svg|<form|<meta|<body|<style|\son[a-z]+=|javascript:|url\(/i, html);
  }
  assert.equal(safeOverlayUrl('https://ok.example/'), 'https://ok.example/');
  assert.equal(safeOverlayUrl('mailto:a@b.c'), null);
  assert.equal(safeOverlayUrl('mailto:a@b.c', { mailto: true }), 'mailto:a@b.c');
  assert.equal(sanitizeStyle('display: grid; display: table'), 'display: grid');
});

// ── placement ───────────────────────────────────────────────────────────────

const VP = { width: 1000, height: 800 };
const BOX = { width: 200, height: 100 };
const T = { left: 400, top: 300, width: 100, height: 40 };

test('placement: each side and alignment', () => {
  const at = (placement: any) => { const r = placeBox({ target: T, box: BOX, placement, viewport: VP }); return [r.left, r.top]; };
  assert.deepEqual(at('top'), [350, 190]);
  assert.deepEqual(at('top-start'), [400, 190]);
  assert.deepEqual(at('top-end'), [300, 190]);
  assert.deepEqual(at('bottom'), [350, 350]);
  assert.deepEqual(at('bottom-start'), [400, 350]);
  assert.deepEqual(at('bottom-end'), [300, 350]);
  assert.deepEqual(at('left'), [190, 270]);
  assert.deepEqual(at('right'), [510, 270]);
  assert.deepEqual(at('center'), [350, 270]);
  const r = placeBox({ target: T, box: BOX, placement: 'bottom', viewport: VP });
  assert.equal(r.side, 'top', 'the box side facing the target');
  assert.equal(r.arrowAt, 100, 'the arrow points at the target centre');
});

test('placement: flip at an edge, clamp above the Dock strip, viewport placements', () => {
  const nearTop = { left: 400, top: 20, width: 100, height: 40 };
  const f = placeBox({ target: nearTop, box: BOX, placement: 'top', viewport: VP });
  assert.equal(f.placement, 'bottom');
  assert.equal(f.flipped, true);
  const dockBtn = { left: 960, top: 760, width: 32, height: 32 };
  const d = placeBox({ target: dockBtn, box: BOX, placement: 'bottom', viewport: VP, bottomInset: 56 });
  assert.equal(d.placement, 'top', 'no room below the dock button: flipped up');
  assert.ok(d.top + BOX.height <= VP.height - 56 - 8, 'above the Dock strip');
  assert.ok(d.left + BOX.width <= VP.width - 8, 'clamped into the viewport');
  assert.equal(d.clamped, true);
  const v = placeBox({ target: null, box: BOX, placement: 'bottom-end', viewport: VP, bottomInset: 56 });
  assert.deepEqual([v.left, v.top], [792, 636]);
  const c = placeBox({ target: null, box: BOX, placement: 'top', viewport: VP, topInset: 30 });
  assert.equal(c.top, 38, 'below the status bar');
  // A phone-sized viewport: still on screen.
  const phone = placeBox({ target: { left: 10, top: 10, width: 20, height: 20 }, box: { width: 300, height: 100 }, placement: 'left', viewport: { width: 360, height: 640 } });
  assert.ok(phone.left >= 8 && phone.left + 300 <= 352);
  const b = placeBanner({ height: 48, edge: 'bottom', viewport: VP, bottomInset: 56 });
  assert.deepEqual(b, { left: 8, top: 688, width: 984, height: 48 });
  assert.match(spotlightPath(VP, { left: 10, top: 10, width: 50, height: 30 }), /^M0 0H1000V800H0ZM/);
  assert.equal(spotlightPath(VP, null), 'M0 0H1000V800H0Z');
});

// ── frames and the channel ──────────────────────────────────────────────────

test('overlay frames: sandbox without modals and popups, in the app frame selector', () => {
  const flags = OVERLAY_FRAME_SANDBOX.split(' ');
  assert.ok(flags.includes('allow-scripts') && flags.includes('allow-same-origin'));
  assert.ok(!flags.includes('allow-modals') && !flags.includes('allow-popups') && !flags.some((f) => f.startsWith('allow-top-navigation')));
  assert.match(APP_FRAME_SELECTOR, /#overlay-layer iframe\.overlay-frame/);
  resetDom('<div id="overlay-layer"><iframe class="overlay-frame"></iframe></div><iframe class="overlay-frame" id="outside"></iframe>');
  assert.equal(isOverlayFrame(dom.document.querySelector('#overlay-layer iframe')! as never), true);
  assert.equal(isOverlayFrame(dom.document.getElementById('outside')! as never), false, 'only inside the layer');
});

test('channel: aura.overlay.* only from an overlay frame itself, and an overlay frame sends nothing else', () => {
  const frame = (overlay: boolean) => ({ window: {}, origin: 'https://a--x.test', appId: 'com.acme.tour', system: false, overlay, element: 'e' });
  const sender = (overlay: boolean, direct = true) => ({ endpoint: 'app' as const, frame: frame(overlay), direct });
  for (const t of OVERLAY_FRAME_ONLY) {
    assert.equal(authorizeShellMessage(t, sender(true), {}, { nativeRuntime: false }), true, `${t} from the overlay frame`);
    assert.equal(authorizeShellMessage(t, sender(false), {}, { nativeRuntime: false }), false, `${t} from an app window`);
    assert.equal(authorizeShellMessage(t, sender(true, false), {}, { nativeRuntime: false }), false, `${t} from a frame nested in the overlay`);
    assert.equal(authorizeShellMessage(t, { endpoint: 'shell', frame: null, direct: true }, {}, { nativeRuntime: false }), false, `${t} from the shell`);
  }
  for (const t of ['aura.approval.request', 'aura.user.confirm.request', 'aura.system.openLauncher', 'aura.key', 'aura.lockscreen.activate', 'aura.system.openExternal']) {
    assert.equal(authorizeShellMessage(t, sender(true), {}, { nativeRuntime: false }), false, `${t} from an overlay frame`);
  }
  assert.equal(authorizeShellMessage('aura.system.openLauncher', sender(false), {}, { nativeRuntime: false }), true, 'app windows unchanged');
});

// ── route access ────────────────────────────────────────────────────────────

test('routes: shell.overlays on every app route, every mode; interactions only from the desktop', () => {
  for (const [route, methods] of [['/api/overlays', ['GET', 'POST', 'DELETE']], ['/api/overlays/[id]', ['GET', 'PATCH', 'DELETE']], ['/api/overlays/stream', ['GET']]] as const) {
    for (const m of methods) {
      const r = effectiveRule(ROUTE_ACCESS_MANIFEST, { route, handlers: methods }, m)!;
      assert.deepEqual(r.permissions, ['shell.overlays'], `${m} ${route}`);
      assert.equal(r.guard, 'rule', `${m} ${route}: every access mode`);
      assert.ok(!r.delegable, 'never under an interface grant');
    }
  }
  const i = effectiveRule(ROUTE_ACCESS_MANIFEST, { route: '/api/overlays/[id]/interact', handlers: ['POST'] }, 'POST')!;
  assert.deepEqual(i.allow, ['owner']);
});

// ── the desktop layer ───────────────────────────────────────────────────────

const view = (id: string, spec: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id, appId: 'com.acme.tour', instanceId: 'com.acme.tour-1', appName: 'Acme Tour', createdAt: 1, updatedAt: 1,
  spec: { dismissible: true, blockOutside: false, ...spec }, ...extra,
});

function layerWith(items: unknown[]) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, ...(init ? { init } : {}) });
    return new Response(JSON.stringify({ items }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const root = dom.document.getElementById('overlay-layer') as unknown as HTMLElement;
  const opened: string[] = [];
  const layer = new OverlayLayer(root, {
    fetch: fetchFn, viewport: () => ({ width: 1000, height: 800 }), openExternal: (h) => { opened.push(h); return true; },
    isForceHide: (e) => e.key === 'Escape' && e.ctrlKey && e.altKey && e.shiftKey,
  });
  return { layer, calls, root, opened };
}

beforeEach(() => {
  resetPresentationForTests();
  resetDom('<div id="lockscreen" aria-hidden="true"></div><dialog id="aura-owner-password"></dialog><div id="overlay-layer"></div><button id="launcher-btn">L</button>');
});

test('layer: draws native content with the shell\'s attribution chip and close control; no innerHTML from the app', async () => {
  const { layer, root, calls } = layerWith([]);
  layer.reconcile([view('ovl_1', { type: 'popover', position: { viewport: 'center' }, content: { mode: 'native', title: '<img src=x onerror=1>', body: 'Hi', buttons: [{ id: 'next', label: 'Next', primary: true }], step: { index: 1, total: 3 } } }) as never]);
  const el = root.querySelector('[data-overlay-id="ovl_1"]')!;
  assert.ok(el && !(el as HTMLElement).hidden);
  assert.equal(el.querySelector('.aura-ovl-app')!.textContent, 'Acme Tour');
  assert.equal(el.querySelector('.aura-ovl-glyph')!.textContent, 'AT');
  assert.ok(el.querySelector('.aura-ovl-close'));
  assert.equal(el.querySelector('.aura-ovl-title')!.textContent, '<img src=x onerror=1>', 'text, never markup');
  assert.equal(el.querySelector('img'), null);
  assert.equal(el.querySelector('.aura-ovl-step')!.textContent, 'Step 1 of 3');
  (el.querySelector('[data-overlay-button="next"]') as HTMLButtonElement).click();
  await new Promise((r) => setTimeout(r, 0));
  const post = calls.find((c) => c.url === '/api/overlays/ovl_1/interact');
  assert.deepEqual(JSON.parse(String(post?.init?.body)), { kind: 'button', id: 'next' });
  assert.equal(activeSurfaces({ cls: 'app' })[0]?.id, 'overlay:com.acme.tour:ovl_1', 'registered with the arbiter as an app surface');
  (el.querySelector('.aura-ovl-close') as HTMLButtonElement).click();
  assert.equal(root.querySelector('[data-overlay-id="ovl_1"]'), null);
  assert.ok(calls.some((c) => c.url === '/api/overlays/ovl_1' && c.init?.method === 'DELETE'));
  assert.equal(appGlyph('notes'), 'NO');
});

test('layer: html goes into a closed shadow root, sanitized; links open through the shell', () => {
  const { layer, root } = layerWith([]);
  layer.reconcile([view('ovl_h', { type: 'custom', position: { viewport: 'center' }, content: { mode: 'html', html: '<p>Hi<script>alert(1)</script></p>' } }) as never]);
  const host = root.querySelector('.aura-ovl-html') as HTMLElement;
  assert.ok(host);
  assert.equal(host.shadowRoot, null, 'closed: the page cannot reach into it');
  assert.equal(host.innerHTML, '', 'nothing in the light DOM');
});

test('layer: paused and inert under the owner dialog, a system surface and the lock screen; Esc only when not paused', async () => {
  const { register } = await import('../src/lib/presentation/arbiter.ts');
  const { layer, root, calls } = layerWith([]);
  layer.reconcile([view('ovl_p', { type: 'popover', position: { viewport: 'center' }, content: { mode: 'native', body: 'x', buttons: [] } }) as never]);
  const el = root.querySelector('[data-overlay-id="ovl_p"]') as HTMLElement;
  assert.equal(el.hasAttribute('inert'), false);
  // A system modal.
  const sys = register({ id: 'sys', cls: 'system' });
  sys.setActive(true);
  assert.equal(el.hasAttribute('inert'), true);
  assert.equal(el.hidden, true);
  const esc = new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  (layer as unknown as { onKey(e: unknown): void }).onKey(esc);
  assert.equal(root.querySelector('[data-overlay-id="ovl_p"]') !== null, true, 'Esc does nothing while paused');
  sys.setActive(false);
  assert.equal(el.hasAttribute('inert'), false);
  // The owner dialog (security, top layer).
  const owner = dom.document.getElementById('aura-owner-password')!;
  owner.setAttribute('open', '');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(el.hasAttribute('inert'), true, 'under the owner dialog');
  owner.removeAttribute('open');
  await new Promise((r) => setTimeout(r, 0));
  // The lock screen.
  dom.document.getElementById('lockscreen')!.setAttribute('aria-hidden', 'false');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(el.hasAttribute('inert'), true, 'under the lock screen');
  dom.document.getElementById('lockscreen')!.setAttribute('aria-hidden', 'true');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(el.hasAttribute('inert'), false);
  // Not paused: Esc closes the topmost dismissible one.
  (layer as unknown as { onKey(e: unknown): void }).onKey(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(root.querySelector('[data-overlay-id="ovl_p"]'), null);
  assert.ok(calls.some((c) => c.url === '/api/overlays/ovl_p' && c.init?.method === 'DELETE'));
});

test('layer: Esc skips a non-dismissible overlay; the force-hide shortcut hides all', () => {
  const { layer, root, calls } = layerWith([]);
  layer.reconcile([
    view('ovl_a', { type: 'popover', position: { viewport: 'center' }, dismissible: false, content: { mode: 'native', body: 'a', buttons: [] } }) as never,
    view('ovl_b', { type: 'banner', position: { viewport: 'top' }, content: { mode: 'native', body: 'b', buttons: [] } }, { createdAt: 0 }) as never,
  ]);
  const key = (init: Record<string, unknown>) => (layer as unknown as { onKey(e: unknown): void }).onKey(new dom.KeyboardEvent('keydown', { key: 'Escape', cancelable: true, ...init }));
  key({});
  assert.deepEqual(layer.ids(), ['ovl_a'], 'the dismissible one went; the other stays');
  key({});
  assert.deepEqual(layer.ids(), ['ovl_a']);
  assert.ok(root.querySelector('[data-overlay-id="ovl_a"] .aura-ovl-close'), 'the chip still closes it');
  key({ ctrlKey: true, altKey: true, shiftKey: true });
  assert.deepEqual(layer.ids(), []);
  assert.ok(calls.some((c) => c.url === '/api/overlays?reason=force-hidden' && c.init?.method === 'DELETE'));
});

test('layer: anchors: follows the anchor; hidden with a report when it disappears; the fallback placement', async () => {
  const btn = dom.document.getElementById('launcher-btn')!;
  (btn as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => ({ left: 100, top: 700, width: 40, height: 40, right: 140, bottom: 740, x: 100, y: 700 });
  const off = registerAnchor('shell.launcher', btn);
  const { layer, root, calls } = layerWith([]);
  layer.reconcile([
    view('ovl_r', { type: 'highlight', position: { anchor: 'shell.launcher', placement: 'top' } }) as never,
    view('ovl_f', { type: 'popover', position: { anchor: 'shell.launcher', placement: 'top', fallback: 'center' }, content: { mode: 'native', body: 'x', buttons: [] } }) as never,
  ]);
  const ring = root.querySelector('[data-overlay-id="ovl_r"] .aura-ovl-ring') as HTMLElement;
  assert.equal(ring.style.left, '94px', 'the ring around the anchor (6 px padding)');
  assert.equal(ring.style.width, '52px');
  off();
  layer.layout([...(layer as unknown as { mounted: Map<string, any> }).mounted.values()][0]);
  layer.layout([...(layer as unknown as { mounted: Map<string, any> }).mounted.values()][1]);
  assert.equal((root.querySelector('[data-overlay-id="ovl_r"]') as HTMLElement).hidden, true, 'no anchor, no fallback: hidden');
  assert.equal((root.querySelector('[data-overlay-id="ovl_f"]') as HTMLElement).hidden, false, 'the fallback placement');
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls.some((c) => c.url === '/api/overlays/ovl_r/interact' && JSON.parse(String(c.init?.body)).kind === 'anchor-unavailable'));
});

test('layer: frame messages act only on the overlay whose frame sent them', async () => {
  const { layer, root, calls } = layerWith([]);
  layer.reconcile([
    view('ovl_x', { type: 'custom', position: { viewport: 'center' }, content: { mode: 'frame', path: '/tour', width: 200, height: 200 } }) as never,
    view('ovl_y', { type: 'custom', position: { viewport: 'center' }, content: { mode: 'frame', path: '/tour', width: 200, height: 200 } }) as never,
  ]);
  const fx = root.querySelector('[data-overlay-id="ovl_x"] iframe') as HTMLIFrameElement;
  assert.equal(fx.name, 'aura-overlay:ovl_x');
  const send = (type: string, element: unknown, data: Record<string, unknown> = {}) =>
    (layer as unknown as { onFrameMessage(m: unknown): void }).onFrameMessage({ type, data, sender: { frame: { element } } });
  send('aura.overlay.resize', fx, { width: 9999, height: 10 });
  assert.equal(fx.style.width, '640px', 'clamped');
  assert.equal(fx.style.height, '120px');
  send('aura.overlay.action', fx, { id: 'done', data: { step: 2 }, overlayId: 'ovl_y' });
  await new Promise((r) => setTimeout(r, 0));
  const act = calls.filter((c) => c.url.endsWith('/interact'));
  assert.equal(act.length, 1);
  assert.equal(act[0]!.url, '/api/overlays/ovl_x/interact', 'the sending frame\'s overlay, whatever the payload names');
  send('aura.overlay.close', {}, {});
  assert.deepEqual(layer.ids().sort(), ['ovl_x', 'ovl_y'], 'an unknown frame closes nothing');
  send('aura.overlay.close', fx);
  assert.deepEqual(layer.ids(), ['ovl_y']);
});

test('layer: a position update keeps the frame (no reload); a content update redraws', () => {
  const { layer, root } = layerWith([]);
  const frameSpec = { type: 'custom', content: { mode: 'frame', path: '/tour', width: 200, height: 200 } };
  layer.reconcile([view('ovl_m', { ...frameSpec, position: { viewport: 'center' } }) as never]);
  const f1 = root.querySelector('[data-overlay-id="ovl_m"] iframe');
  layer.reconcile([view('ovl_m', { ...frameSpec, position: { viewport: 'top' } }, { updatedAt: 2 }) as never]);
  assert.equal(root.querySelector('[data-overlay-id="ovl_m"] iframe'), f1, 'the same frame');
  layer.reconcile([view('ovl_m', { ...frameSpec, content: { mode: 'frame', path: '/tour/2', width: 200, height: 200 }, position: { viewport: 'top' } }, { updatedAt: 3 }) as never]);
  assert.notEqual(root.querySelector('[data-overlay-id="ovl_m"] iframe'), f1, 'new content, new frame');
  assert.equal(root.querySelectorAll('[data-overlay-id="ovl_m"]').length, 1);
});
