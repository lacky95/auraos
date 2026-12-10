// lib/nativeAppearance + the ANDI 4 appearance calls of lib/nativeConnectors:
// the Theme Manager's selection becomes one full `appearance.apply` (both
// palettes, resolved scheme, accent, host window controls), sent at start,
// on theme/mode events, on `prefers-color-scheme` changes in `auto`, again
// after a socket reconnect, never twice for the same state, and retried
// after a failure. Only a provider declaring `appearance` is asked.
//
//   cd packages/shell && npx tsx --test test/native-appearance.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dom } from './dom.ts';
import { ThemeManager } from '@aura/core/theme';
import { andiRequestRefusal } from '@aura/core/andi';

const na = await import('../src/lib/nativeAppearance.ts');
const nc = await import('../src/lib/nativeConnectors.ts');

const SEL = { themeIdDark: 'cyan', themeIdLight: 'mist', colorMode: 'dark' as const };
const ok = (serial: number) => ({ ok: true as const, value: { serial, applied: ['colorScheme'], restartRequired: [], unsupported: [] } });
const tick = () => new Promise((r) => setTimeout(r, 0));

function harness(opts: { fail?: number; prefersDark?: boolean } = {}) {
  const sent: Array<ReturnType<typeof na.appearanceOf>> = [];
  let themeCb: (ev: unknown) => void = () => undefined;
  let reconnectCb: () => void = () => undefined;
  let schemeCb: () => void = () => undefined;
  const timers: Array<() => void> = [];
  let failures = opts.fail ?? 0;
  const media = { matches: opts.prefersDark ?? true, addEventListener: (_t: 'change', cb: () => void) => { schemeCb = cb; }, removeEventListener: () => undefined };
  const p = na.startNativeAppearance({
    initial: SEL,
    send: async (body) => {
      sent.push(body);
      if (failures > 0) { failures--; return { ok: false, refusal: { code: 'provider-unavailable', category: 'unavailable', message: 'down' } }; }
      return ok(body.serial);
    },
    onThemeEvent: (cb) => { themeCb = cb; return () => { themeCb = () => undefined; }; },
    onReconnect: (cb) => { reconnectCb = cb; return () => undefined; },
    prefersDark: media,
    log: () => undefined,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => undefined,
  });
  return { p, sent, media, theme: (ev: unknown) => themeCb(ev), reconnect: () => reconnectCb(), scheme: () => schemeCb(), timers };
}

test('appearanceOf: both palettes as Aura tokens, resolved scheme, accent, host controls; a valid ANDI 4 request', () => {
  const body = na.appearanceOf(SEL, false, 7);
  const cyan = ThemeManager.getTheme('cyan')!.palette, mist = ThemeManager.getTheme('mist')!.palette;
  assert.equal(body.serial, 7);
  assert.equal(body.colorScheme, 'dark');
  assert.equal(body.accent, cyan.primary);
  assert.equal(body.windowControls, 'host');
  assert.equal(body.palettes.dark.bg, cyan.bg);
  assert.equal(body.palettes.light.surface, mist.surface);
  assert.equal(body.palettes.dark.border, cyan.border);
  assert.ok(!('glowPrimary' in body.palettes.dark), 'glows are not tokens of the contract');
  assert.equal(andiRequestRefusal({ interface: 'andi', version: 4, operation: 'appearance.apply', target: 't', ...body }), null);
  const light = na.appearanceOf({ ...SEL, colorMode: 'light' }, true, 1);
  assert.equal(light.colorScheme, 'light');
  assert.equal(light.accent, mist.primary);
  assert.equal(na.appearanceOf({ ...SEL, colorMode: 'auto' }, false, 1).colorScheme, 'light');
  assert.equal(na.appearanceOf({ ...SEL, colorMode: 'auto' }, true, 1).colorScheme, 'dark');
  // An unknown or wrong-tone theme id falls back like the Theme Manager.
  const fallback = na.appearanceOf({ themeIdDark: 'mist', themeIdLight: 'nope', colorMode: 'dark' }, true, 1);
  assert.equal(fallback.palettes.dark.bg, ThemeManager.getTheme(ThemeManager.DEFAULT_THEME_ID_DARK)!.palette.bg);
  assert.equal(fallback.palettes.light.bg, ThemeManager.getTheme(ThemeManager.DEFAULT_THEME_ID_LIGHT)!.palette.bg);
});

test('selection from the page meta tags and from theme events', () => {
  const doc = dom.document;
  for (const [name, content] of [['aura-theme-id-dark', 'sci-fi'], ['aura-theme-id-light', 'paper'], ['aura-color-mode', 'auto']]) {
    const m = doc.createElement('meta'); m.setAttribute('name', name!); m.setAttribute('content', content!); doc.head.appendChild(m);
  }
  const sel = na.selectionFromDocument(doc);
  assert.deepEqual(sel, { themeIdDark: 'sci-fi', themeIdLight: 'paper', colorMode: 'auto' });
  doc.head.querySelectorAll('meta[name^="aura-"]').forEach((m) => m.remove());
  assert.deepEqual(na.selectionFromDocument(doc), {
    themeIdDark: ThemeManager.DEFAULT_THEME_ID_DARK, themeIdLight: ThemeManager.DEFAULT_THEME_ID_LIGHT, colorMode: ThemeManager.DEFAULT_COLOR_MODE,
  });
  assert.deepEqual(na.selectionFromEvent({ type: 'mode:changed', colorMode: 'light' }, SEL), { ...SEL, colorMode: 'light' });
  assert.deepEqual(na.selectionFromEvent({ themeIdDark: 'amber', colorMode: 'bogus' }, SEL), { ...SEL, themeIdDark: 'amber' });
  assert.equal(na.selectionFromEvent(null, SEL), null);
});

test('sent at start, on every change, not again for the same state; after a reconnect again', async () => {
  const h = harness();
  await tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.colorScheme, 'dark');
  h.theme({ type: 'mode:changed', themeIdDark: 'cyan', themeIdLight: 'mist', colorMode: 'light' });
  await tick();
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1]!.colorScheme, 'light');
  assert.ok(h.sent[1]!.serial > h.sent[0]!.serial);
  h.theme({ type: 'theme:changed', themeIdDark: 'cyan', themeIdLight: 'mist', colorMode: 'light' });
  await tick();
  assert.equal(h.sent.length, 2, 'same state: not sent again');
  h.theme({ type: 'theme:changed', themeIdDark: 'cyan', themeIdLight: 'paper', colorMode: 'light' });
  await tick();
  assert.equal(h.sent.length, 3);
  assert.equal(h.sent[2]!.palettes.light.bg, ThemeManager.getTheme('paper')!.palette.bg);
  h.reconnect();
  await tick();
  assert.equal(h.sent.length, 4, 'a reconnect sends the state again');
  h.p.stop();
  h.theme({ colorMode: 'dark' });
  await tick();
  assert.equal(h.sent.length, 4, 'nothing after stop');
});

test('auto follows prefers-color-scheme changes; fixed modes ignore them', async () => {
  const h = harness({ prefersDark: true });
  await tick();
  h.theme({ colorMode: 'auto' });
  await tick();
  assert.equal(h.sent.length, 1, 'auto resolving to the same scheme is the same state');
  h.media.matches = false;
  h.scheme();
  await tick();
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1]!.colorScheme, 'light');
  h.theme({ colorMode: 'dark' });
  await tick();
  h.media.matches = true;
  h.scheme();
  await tick();
  assert.equal(h.sent.length, 3);
  assert.equal(h.sent[2]!.colorScheme, 'dark');
});

test('a failed send is retried with a back-off', async () => {
  const h = harness({ fail: 2 });
  await tick();
  assert.equal(h.sent.length, 1);
  assert.equal(h.timers.length, 1);
  h.timers[0]!();
  await tick();
  assert.equal(h.sent.length, 2);
  h.timers[1]!();
  await tick();
  assert.equal(h.sent.length, 3);
  assert.deepEqual(h.p.lastApplied()?.colorScheme, 'dark');
  assert.equal(h.timers.length, 2, 'no retry after success');
});

// ---- nativeConnectors: ANDI 4 calls ----------------------------------------------

type Args = { request: string; onSuccess: (r: string) => void; onFailure: (c: number, m: string) => void };
const w = dom as unknown as Record<string, unknown>;

test('appearanceSupported needs ANDI 4 and the appearance capability', () => {
  const describe = (version: number, appearance?: string) => ({
    status: 'available' as const,
    describe: {
      interface: 'andi' as const, version, provider: { id: 'p', version: '1', title: 'P' },
      capabilities: { 'session.info': 'supported', 'presentation.scene': 'supported', 'presentation.windows': 'supported', appearance: appearance ?? 'unsupported' } as never,
      target: { id: 't', kind: 'desktop-session' as const, label: 'x' },
    },
  });
  assert.equal(nc.appearanceSupported(describe(4, 'supported')), true);
  assert.equal(nc.appearanceSupported(describe(4, 'unsupported')), false);
  assert.equal(nc.appearanceSupported(describe(3, 'supported')), false);
  assert.equal(nc.appearanceSupported({ status: 'absent' }), false);
});

test('appearanceApply / appearanceReset: version 4, the target, the answer read by the contract', async () => {
  const seen: Array<Record<string, unknown>> = [];
  w.auraNativeQuery = (a: Args) => {
    const req = JSON.parse(a.request); seen.push(req);
    if (req.operation === 'appearance.apply' && req.colorScheme === 'light') a.onFailure(503, JSON.stringify({ code: 'provider-unavailable', category: 'x', message: 'off' }));
    else a.onSuccess(JSON.stringify({ serial: req.serial ?? 0, applied: ['colorScheme'], restartRequired: [], unsupported: ['accent'], adapters: { qt: {} } }));
    return seen.length;
  };
  const body = na.appearanceOf(SEL, true, 5);
  const r = await nc.appearanceApply('sess-1', body);
  assert.deepEqual(r, { ok: true, value: { serial: 5, applied: ['colorScheme'], restartRequired: [], unsupported: ['accent'], adapters: { qt: {} } } });
  assert.equal(seen[0]!.version, 4);
  assert.equal(seen[0]!.interface, 'andi');
  assert.equal(seen[0]!.target, 'sess-1');
  const refused = await nc.appearanceApply('sess-1', na.appearanceOf({ ...SEL, colorMode: 'light' }, true, 6));
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.refusal.code, 'provider-unavailable');
  const reset = await nc.appearanceReset('sess-1');
  assert.equal(reset.ok, true);
  assert.deepEqual({ op: seen[2]!.operation, v: seen[2]!.version, t: seen[2]!.target }, { op: 'appearance.reset', v: 4, t: 'sess-1' });
  w.auraNativeQuery = (a: Args) => { a.onSuccess(JSON.stringify({ serial: 'x' })); return 1; };
  const bad = await nc.appearanceApply('sess-1', body);
  assert.equal(!bad.ok && bad.refusal.code, 'invalid-request');
  delete w.auraNativeQuery;
});
