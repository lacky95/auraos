// The ADI and ASI contracts (Aura Native milestone 1): two independent,
// transport-neutral leaf contracts for desktop and operating-system
// integration. Covers the version and request rules a provider applies before
// it looks at a target, the exhaustive code -> category tables, the shape
// checks a client applies to a `describe` answer, JSON round-trips, and that
// the two contracts stay independent of each other.
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as adi from '../dist/adi/adi.js';
import * as asi from '../dist/asi/asi.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const CONTRACTS = [
  {
    name: 'adi', m: adi, VERSION: adi.ADI_VERSION, IFACE: adi.ADI_INTERFACE, OPS: adi.ADI_OPERATIONS, CAPS: adi.ADI_CAPABILITY_KEYS,
    CAT: adi.ADI_CATEGORY_OF_CODE, refusal: adi.adiRequestRefusal, describe: adi.asAdiDescribe, asRefusal: adi.asAdiRefusal,
    info: 'session.info', kind: 'desktop-session', src: 'src/adi/adi.ts', MAX: 4,
  },
  {
    name: 'asi', m: asi, VERSION: asi.ASI_VERSION, IFACE: asi.ASI_INTERFACE, OPS: asi.ASI_OPERATIONS, CAPS: asi.ASI_CAPABILITY_KEYS,
    CAT: asi.ASI_CATEGORY_OF_CODE, refusal: asi.asiRequestRefusal, describe: asi.asAsiDescribe, asRefusal: asi.asAsiRefusal,
    info: 'os.info', kind: 'os-instance', src: 'src/asi/asi.ts', MAX: 2,
    // ASI 2: the availability codes and the client-side `permission-denied` (ADR 0039).
    extraCodes: ['not-implemented', 'backend-unavailable', 'hardware-absent', 'temporarily-unavailable', 'permission-denied'],
  },
];

const CODES = ['unauthorized-caller', 'unknown-target', 'unsupported-version', 'unsupported-interface', 'unsupported-operation', 'provider-unavailable', 'invalid-request'];

for (const c of CONTRACTS) {
  test(`${c.name}: version, interface name, the version-1 operations`, () => {
    assert.equal(c.VERSION, c.MAX);
    assert.equal(c.IFACE, c.name);
    assert.deepEqual([...c.OPS].slice(0, 2), ['describe', c.info]);
    assert.equal(c.CAPS[0], c.info);
  });

  test(`${c.name}: every refusal code has exactly one category`, () => {
    assert.deepEqual(Object.keys(c.CAT).sort(), [...CODES, ...(c.extraCodes ?? [])].sort());
    assert.equal(c.CAT['unauthorized-caller'], 'permission-denied');
    assert.equal(c.CAT['unknown-target'], 'not-found');
    assert.equal(c.CAT['provider-unavailable'], 'unavailable');
    assert.equal(c.CAT['invalid-request'], 'invalid');
    for (const code of ['unsupported-version', 'unsupported-interface', 'unsupported-operation']) assert.equal(c.CAT[code], 'unsupported');
    assert.ok(Object.isFrozen(c.CAT));
  });

  test(`${c.name}: well-formed requests pass; describe needs no target`, () => {
    assert.equal(c.refusal({ interface: c.name, version: 1, operation: 'describe' }), null);
    assert.equal(c.refusal({ interface: c.name, version: 1, operation: c.info, target: 't1' }), null);
  });

  test(`${c.name}: malformed or foreign requests are refused with stable codes`, () => {
    const code = (v) => c.refusal(v)?.code;
    assert.equal(code(null), 'invalid-request');
    assert.equal(code([]), 'invalid-request');
    assert.equal(code('describe'), 'invalid-request');
    assert.equal(code({ interface: c.name === 'adi' ? 'asi' : 'adi', version: 1, operation: 'describe' }), 'unsupported-interface');
    assert.equal(code({ interface: 'ari', version: 1, operation: 'describe' }), 'unsupported-interface');
    assert.equal(code({ interface: c.name, version: '1', operation: 'describe' }), 'invalid-request');
    assert.equal(code({ interface: c.name, version: c.MAX + 1, operation: 'describe' }), 'unsupported-version');
    assert.equal(code({ interface: c.name, version: 0, operation: 'describe' }), 'unsupported-version');
    assert.equal(code({ interface: c.name, version: 1, operation: 'reboot' }), 'unsupported-operation');
    assert.equal(code({ interface: c.name, version: 1 }), 'invalid-request');
    assert.equal(code({ interface: c.name, version: 1, operation: c.info }), 'invalid-request', 'non-describe operations name a target');
    assert.equal(code({ interface: c.name, version: 1, operation: c.info, target: '' }), 'invalid-request');
    assert.equal(code({ interface: c.name, version: 1, operation: c.info, target: 7 }), 'invalid-request');
    const r = c.refusal({ interface: c.name, version: 9, operation: 'describe' });
    assert.equal(r.category, 'unsupported');
    assert.equal(typeof r.message, 'string');
  });

  test(`${c.name}: describe answers are checked for shape and survive a JSON round trip`, () => {
    const good = {
      interface: c.name, version: 1,
      provider: { id: `aura-native.test-${c.name}`, version: '0.1.0', title: 'Test' },
      capabilities: Object.fromEntries(c.CAPS.map((k) => [k, 'supported'])),
      target: { id: 'abc', kind: c.kind, label: 'this machine' },
    };
    const read = c.describe(JSON.parse(JSON.stringify(good)));
    if (c.name === 'adi') assert.deepEqual(read, good);
    else assert.deepEqual(read, { ...good, modules: ['os'], operations: { 'os.info': 'available' } }, 'a version-1 answer is read into the ASI 2 view too');
    assert.equal(c.describe(null), null);
    assert.equal(c.describe({ ...good, interface: 'x' }), null);
    assert.equal(c.describe({ ...good, target: { ...good.target, kind: c.kind === 'os-instance' ? 'desktop-session' : 'os-instance' } }), null, 'a target of the other interface is not accepted');
    assert.equal(c.describe({ ...good, capabilities: {} }), null, 'the version-1 capability is required');
    assert.equal(c.describe({ ...good, capabilities: { [c.info]: 'yes' } }), null);
    assert.equal(c.describe({ ...good, provider: { id: 'x' } }), null);
  });

  test(`${c.name}: provider refusals are read by code; the category comes from the contract`, () => {
    assert.deepEqual(c.asRefusal({ code: 'unknown-target', category: 'whatever', message: 'm' }), { code: 'unknown-target', category: 'not-found', message: 'm' });
    assert.equal(c.asRefusal({ code: 'made-up', message: 'm' }), null);
    assert.equal(c.asRefusal('unauthorized-caller'), null);
  });

  test(`${c.name}: the contract file is a leaf and independent of the other interfaces`, () => {
    const src = readFileSync(join(HERE, '..', c.src), 'utf8');
    assert.doesNotMatch(src, /^\s*import\s/m, 'no imports at all');
    const other = c.name === 'adi' ? /\bASI_|\bAsi[A-Z]/ : /\bADI_|\bAdi[A-Z]/;
    assert.doesNotMatch(src, other);
    assert.doesNotMatch(src, /\bRuntime(Module|Descriptor|Refusal)\b/);
  });
}

// ---- ADI 2: presentation ----------------------------------------------------

test('adi 1 compatibility: a version-1 request and a version-1 describe stay valid', () => {
  assert.deepEqual([...adi.ADI_OPERATIONS].slice(0, 5), ['describe', 'session.info', 'presentation.apply', 'presentation.close', 'presentation.subscribe']);
  assert.deepEqual([...adi.ADI_CAPABILITY_KEYS].slice(0, 2), ['session.info', 'presentation.scene']);
  assert.equal(adi.adiRequestRefusal({ interface: 'adi', version: 1, operation: 'session.info', target: 't' }), null);
  assert.equal(adi.adiRequestRefusal({ interface: 'adi', version: 2, operation: 'session.info', target: 't' }), null);
  const v1 = {
    interface: 'adi', version: 1, provider: { id: 'p', version: '0.1.0', title: 'P' },
    capabilities: { 'session.info': 'supported' }, target: { id: 't', kind: 'desktop-session', label: 'seat0' },
  };
  const d = adi.asAdiDescribe(v1);
  assert.deepEqual(d.capabilities, { 'session.info': 'supported', 'presentation.scene': 'unsupported', 'presentation.windows': 'unsupported', 'appearance': 'unsupported' });
  for (const op of adi.ADI_OPERATIONS) assert.ok(op === 'describe' || adi.ADI_CAPABILITY_OF_OPERATION[op], `${op} names its capability`);
  assert.ok(Object.isFrozen(adi.ADI_OPERATION_SINCE));
});

test('adi 2: presentation operations need version 2, a target and their own fields', () => {
  const code = (v) => adi.adiRequestRefusal(v)?.code ?? null;
  const base = { interface: 'adi', version: 2, target: 't' };
  const scene = { serial: 1, scale: 1, surfaces: [{ id: 'a#1', rect: { x: 0, y: 28, width: 640, height: 400 }, z: 2, visible: true }], patches: [{ rect: { x: 10, y: 30, width: 5, height: 5 }, z: 3 }], focus: 'a#1' };
  assert.equal(code({ ...base, operation: 'presentation.apply', scene }), null);
  assert.equal(code({ ...base, version: 1, operation: 'presentation.apply', scene }), 'unsupported-operation');
  assert.equal(code({ interface: 'adi', version: 2, operation: 'presentation.subscribe' }), 'invalid-request');
  assert.equal(code({ ...base, operation: 'presentation.subscribe' }), null);
  assert.equal(code({ ...base, operation: 'presentation.launch', id: 'a#1', app: 'foot' }), 'unsupported-operation', 'ADI never starts applications (ARI, ADR 0024)');
  assert.equal(code({ ...base, operation: 'presentation.close', id: '' }), 'invalid-request');
  assert.equal(code({ ...base, operation: 'presentation.close', id: 'a#1' }), null);
  // Scene shape.
  const bad = (patch) => code({ ...base, operation: 'presentation.apply', scene: { ...scene, ...patch } });
  assert.equal(bad({ serial: -1 }), 'invalid-request');
  assert.equal(bad({ scale: 0 }), 'invalid-request');
  assert.equal(bad({ focus: 'other' }), 'invalid-request', 'focus names a surface of the scene');
  assert.equal(bad({ focus: null }), null);
  assert.equal(bad({ surfaces: [{ ...scene.surfaces[0], rect: { x: 0.5, y: 0, width: 1, height: 1 } }], focus: null }), 'invalid-request', 'integer rects');
  assert.equal(bad({ surfaces: [scene.surfaces[0], scene.surfaces[0]] }), 'invalid-request', 'unique ids');
  assert.equal(bad({ patches: [{ rect: { x: 0, y: 0, width: -1, height: 1 }, z: 1 }] }), 'invalid-request');
  assert.equal(bad({ patches: Array.from({ length: adi.ADI_SCENE_LIMITS.patches + 1 }, () => scene.patches[0]) }), 'invalid-request');
  assert.equal(adi.adiSceneProblem(JSON.parse(JSON.stringify(scene))), null, 'survives a JSON round trip');
});

test('adi 2: presentation events are checked for shape', () => {
  const ev = adi.asAdiPresentationEvent;
  assert.deepEqual(ev({ type: 'applied', serial: 4 }), { type: 'applied', serial: 4 });
  assert.deepEqual(ev({ type: 'mapped', id: 'a', title: 'foot', width: 640, height: 400, extra: 1 }), { type: 'mapped', id: 'a', title: 'foot', width: 640, height: 400 });
  assert.deepEqual(ev({ type: 'title', id: 'a', title: 'x' }), { type: 'title', id: 'a', title: 'x' });
  assert.deepEqual(ev({ type: 'unmapped', id: 'a', reason: 'crashed' }), { type: 'unmapped', id: 'a', reason: 'crashed' });
  assert.deepEqual(ev({ type: 'focus-requested', id: 'a' }), { type: 'focus-requested', id: 'a' });
  assert.equal(ev({ type: 'launch-failed', id: 'a', message: 'no such app' }), null, 'no execution events in ADI');
  assert.equal(ev({ type: 'mapped', id: 'a', title: 'x' }), null);
  assert.equal(ev({ type: 'unknown', id: 'a' }), null);
  assert.equal(ev(null), null);
});

// ---- ADI 4: appearance ---------------------------------------------------------

const DARK = { primary: '#00aaff', secondary: '#88ddff', bg: '#04080a', surface: '#0a1014', surface2: '#0e1820', text: '#ccecff', textDim: '#557788', border: 'rgba(0, 170, 255, 0.20)', danger: '#ff2020', warning: '#ffd166', info: '#00aaff', success: '#7acc4d' };
const LIGHT = { primary: '#00688b', bg: '#f1f7fa', surface: '#dceaf2', text: '#0a1a22' };

test('adi 4: appearance operations need version 4 and the appearance capability; ADI 3 is unchanged', () => {
  assert.deepEqual([...adi.ADI_OPERATIONS].slice(7), ['appearance.apply', 'appearance.reset']);
  assert.equal(adi.ADI_OPERATION_SINCE['appearance.apply'], 4);
  assert.equal(adi.ADI_OPERATION_SINCE['appearance.reset'], 4);
  assert.equal(adi.ADI_OPERATION_SINCE['presentation.windowState'], 3);
  assert.equal(adi.ADI_CAPABILITY_OF_OPERATION['appearance.apply'], 'appearance');
  assert.equal(adi.ADI_CAPABILITY_OF_OPERATION['appearance.reset'], 'appearance');
  assert.ok(!adi.ADI_REQUIRED_CAPABILITY_KEYS.includes('appearance'));
  const code = (v) => adi.adiRequestRefusal(v)?.code ?? null;
  const base = { interface: 'adi', version: 4, target: 't', operation: 'appearance.apply', colorScheme: 'dark', palettes: { dark: DARK, light: LIGHT } };
  assert.equal(code(base), null);
  assert.equal(code({ ...base, version: 3 }), 'unsupported-operation');
  assert.equal(code({ ...base, target: undefined }), 'invalid-request');
  assert.equal(code({ interface: 'adi', version: 4, target: 't', operation: 'appearance.reset' }), null);
  assert.equal(code({ interface: 'adi', version: 3, target: 't', operation: 'appearance.reset' }), 'unsupported-operation');
  // An ADI 3 describe (no appearance key) reads as unsupported.
  const v3 = {
    interface: 'adi', version: 3, provider: { id: 'p', version: '0.3.0', title: 'P' },
    capabilities: { 'session.info': 'supported', 'presentation.scene': 'supported', 'presentation.windows': 'supported' },
    target: { id: 't', kind: 'desktop-session', label: 'seat0' },
  };
  assert.equal(adi.asAdiDescribe(v3).capabilities.appearance, 'unsupported');
  assert.equal(adi.asAdiDescribe({ ...v3, version: 4, capabilities: { ...v3.capabilities, appearance: 'supported' } }).capabilities.appearance, 'supported');
});

test('adi 4: appearance.apply bodies are checked', () => {
  const problem = adi.adiAppearanceProblem;
  const ok = { colorScheme: 'dark', palettes: { dark: DARK } };
  assert.equal(problem(ok), null, 'the other tone is optional');
  assert.equal(problem({ ...ok, serial: 3, accent: '#fff', windowControls: 'host', fonts: { ui: { family: 'Noto Sans', size: 10 }, monospace: { family: 'Noto Sans Mono' } }, future: 1 }), null);
  assert.match(problem({ ...ok, colorScheme: 'auto' }), /colorScheme/, "'auto' is resolved by the client");
  assert.match(problem({ colorScheme: 'light', palettes: { dark: DARK } }), /active scheme/);
  assert.match(problem({ ...ok, palettes: { dark: { ...DARK, surface: undefined } } }), /surface is required/);
  assert.match(problem({ ...ok, palettes: { dark: { ...DARK, bg: 'red' } } }), /bg must be a colour/);
  assert.match(problem({ ...ok, palettes: { dark: DARK, light: { bg: '#fff' } } }), /light\.primary is required/);
  assert.match(problem({ ...ok, accent: 'url(x)' }), /accent/);
  assert.match(problem({ ...ok, serial: -1 }), /serial/);
  assert.match(problem({ ...ok, windowControls: 'none' }), /windowControls/);
  assert.match(problem({ ...ok, fonts: { ui: { family: 'A,B' } } }), /family/);
  assert.match(problem({ ...ok, fonts: { ui: { family: 'A', size: 200 } } }), /size/);
  for (const c of ['#abc', '#a1b2c3', '#a1b2c3d4', 'rgb(1, 2, 3)', 'rgba(0, 170, 255, 0.20)']) assert.ok(adi.isAdiColor(c), c);
  for (const c of ['red', '#12', 'rgba(1,2)', 'var(--x)', `#${'f'.repeat(70)}`]) assert.ok(!adi.isAdiColor(c), c);
  // JSON round trip: plain data.
  assert.equal(problem(JSON.parse(JSON.stringify(ok))), null);
});

test('adi 4: appearance results are checked for shape', () => {
  const r = { serial: 2, applied: ['colorScheme', 'palette'], restartRequired: [], unsupported: ['accent'], adapters: { qt: { notes: [] } } };
  assert.deepEqual(adi.asAdiAppearanceResult(r), r);
  assert.deepEqual(adi.asAdiAppearanceResult({ ...r, adapters: 'x' }), { serial: 2, applied: ['colorScheme', 'palette'], restartRequired: [], unsupported: ['accent'] });
  assert.equal(adi.asAdiAppearanceResult({ ...r, applied: [1] }), null);
  assert.equal(adi.asAdiAppearanceResult({ ...r, serial: 'x' }), null);
  assert.equal(adi.asAdiAppearanceResult([]), null);
});

// ---- ADI 3: native windows ----------------------------------------------------

test('adi 3: window operations need version 3, the windows capability and their fields', () => {
  assert.deepEqual([...adi.ADI_OPERATIONS].slice(5, 7), ['presentation.bindWindow', 'presentation.windowState']);
  assert.equal(adi.ADI_OPERATION_SINCE['presentation.bindWindow'], 3);
  assert.equal(adi.ADI_OPERATION_SINCE['presentation.windowState'], 3);
  assert.equal(adi.ADI_OPERATION_SINCE['presentation.subscribe'], 2, 'subscribe stays at 2: an ADI 2 client ignores the new event types');
  assert.equal(adi.ADI_CAPABILITY_OF_OPERATION['presentation.bindWindow'], 'presentation.windows');
  assert.equal(adi.ADI_CAPABILITY_OF_OPERATION['presentation.windowState'], 'presentation.windows');
  assert.ok(!adi.ADI_REQUIRED_CAPABILITY_KEYS.includes('presentation.windows'));
  const code = (v) => adi.adiRequestRefusal(v)?.code ?? null;
  const base = { interface: 'adi', version: 3, target: 't' };
  assert.equal(code({ ...base, operation: 'presentation.bindWindow', window: 'w1', id: 'a#2' }), null);
  assert.equal(code({ ...base, version: 2, operation: 'presentation.bindWindow', window: 'w1', id: 'a#2' }), 'unsupported-operation');
  assert.equal(code({ ...base, operation: 'presentation.bindWindow', window: '', id: 'a#2' }), 'invalid-request');
  assert.equal(code({ ...base, operation: 'presentation.bindWindow', window: 'w1' }), 'invalid-request');
  assert.equal(code({ ...base, operation: 'presentation.bindWindow', window: 'w1', id: 'x'.repeat(257) }), 'invalid-request');
  assert.equal(code({ ...base, operation: 'presentation.windowState', id: 'a', maximized: true, fullscreen: false }), null);
  assert.equal(code({ ...base, version: 2, operation: 'presentation.windowState', id: 'a', maximized: true, fullscreen: false }), 'unsupported-operation');
  assert.equal(code({ ...base, operation: 'presentation.windowState', id: 'a', maximized: 1, fullscreen: false }), 'invalid-request');
  assert.equal(code({ ...base, operation: 'presentation.windowState', id: 'a', maximized: true }), 'invalid-request');
  assert.equal(code({ ...base, target: undefined, operation: 'presentation.windowState', id: 'a', maximized: true, fullscreen: false }), 'invalid-request');
  const v3 = {
    interface: 'adi', version: 3, provider: { id: 'p', version: '0.3.0', title: 'P' },
    capabilities: { 'session.info': 'supported', 'presentation.scene': 'supported', 'presentation.windows': 'supported' },
    target: { id: 't', kind: 'desktop-session', label: 'seat0' },
  };
  assert.equal(adi.asAdiDescribe(v3).capabilities['presentation.windows'], 'supported');
});

test('adi 3: a surface keeps its full rect and gains an optional clip (version 3 only)', () => {
  const code = (v) => adi.adiRequestRefusal(v)?.code ?? null;
  const surface = { id: 'a#1', rect: { x: -200, y: 28, width: 640, height: 400 }, clip: { x: 0, y: 28, width: 440, height: 400 }, z: 2, visible: true };
  const scene = { serial: 1, scale: 1, surfaces: [surface], patches: [], focus: null };
  const base = { interface: 'adi', target: 't', operation: 'presentation.apply' };
  assert.equal(code({ ...base, version: 3, scene }), null);
  assert.equal(code({ ...base, version: 2, scene }), 'invalid-request', 'clip needs ADI 3');
  assert.equal(code({ ...base, version: 3, scene: { ...scene, surfaces: [{ ...surface, clip: { x: 0, y: 0, width: -1, height: 1 } }] } }), 'invalid-request');
  assert.equal(code({ ...base, version: 3, scene: { ...scene, surfaces: [{ ...surface, clip: 'all' }] } }), 'invalid-request');
  const { clip: _c, ...plain } = surface;
  const v2 = { ...scene, surfaces: [plain] };
  assert.equal(code({ ...base, version: 2, scene: v2 }), null, 'negative rect coordinates are valid');
  assert.equal(adi.adiSceneNeedsVersion3(scene), true);
  assert.equal(adi.adiSceneNeedsVersion3(v2), false);
});

test('adi 3: window events are checked for shape', () => {
  const ev = adi.asAdiPresentationEvent;
  assert.deepEqual(ev({ type: 'window-opened', id: 'a', window: 'w7', title: 'Prefs', appHint: '' }), { type: 'window-opened', id: 'a', window: 'w7', title: 'Prefs', appHint: '' });
  assert.equal(ev({ type: 'window-opened', id: 'a', window: '', title: 'x', appHint: '' }), null);
  assert.equal(ev({ type: 'window-opened', id: 'a', window: 'w', title: 'x' }), null);
  assert.deepEqual(ev({ type: 'window-closed', window: 'w7', id: 'ignored' }), { type: 'window-closed', window: 'w7' });
  assert.equal(ev({ type: 'window-closed' }), null);
  assert.deepEqual(ev({ type: 'size-hints', id: 'a', minWidth: 360, minHeight: 616, maxWidth: 0, maxHeight: 0 }),
    { type: 'size-hints', id: 'a', minWidth: 360, minHeight: 616, maxWidth: 0, maxHeight: 0 });
  assert.equal(ev({ type: 'size-hints', id: 'a', minWidth: -1, minHeight: 0, maxWidth: 0, maxHeight: 0 }), null);
  assert.equal(ev({ type: 'size-hints', id: 'a', minWidth: 1.5, minHeight: 0, maxWidth: 0, maxHeight: 0 }), null);
  assert.deepEqual(ev({ type: 'move-requested', id: 'a', x: -4, y: 12 }), { type: 'move-requested', id: 'a', x: -4, y: 12 });
  assert.equal(ev({ type: 'move-requested', id: 'a', x: 1 }), null);
  for (const edges of adi.ADI_RESIZE_EDGES) {
    assert.deepEqual(ev({ type: 'resize-requested', id: 'a', edges, x: 1, y: 2 }), { type: 'resize-requested', id: 'a', edges, x: 1, y: 2 });
  }
  assert.equal(ev({ type: 'resize-requested', id: 'a', edges: 'middle', x: 1, y: 2 }), null);
  assert.deepEqual(ev({ type: 'pointer-drag-ended', id: 'a' }), { type: 'pointer-drag-ended', id: 'a' });
  assert.deepEqual(ev({ type: 'maximize-requested', id: 'a', maximized: false }), { type: 'maximize-requested', id: 'a', maximized: false });
  assert.equal(ev({ type: 'maximize-requested', id: 'a', maximized: 0 }), null);
  assert.deepEqual(ev({ type: 'minimize-requested', id: 'a' }), { type: 'minimize-requested', id: 'a' });
  assert.deepEqual(ev({ type: 'fullscreen-requested', id: 'a', fullscreen: true }), { type: 'fullscreen-requested', id: 'a', fullscreen: true });
  assert.equal(ev({ type: 'fullscreen-requested', id: 'a' }), null);
  assert.deepEqual(ev({ type: 'window-menu-requested', id: 'a', x: 3, y: 4 }), { type: 'window-menu-requested', id: 'a', x: 3, y: 4 });
  assert.equal(ev({ type: 'window-menu-requested', id: '', x: 3, y: 4 }), null);
});

test('adi: the presentation contract names no platform or toolkit', () => {
  const all = readFileSync(join(HERE, '..', 'src/adi/adi.ts'), 'utf8');
  const src = all.slice(all.indexOf('// Presentation (ADI 2)'));
  assert.ok(src.length > 1000);
  assert.doesNotMatch(src, /wayland|xdg_|\bCEF\b|\bCage\b|\bLinux\b/i);
  assert.doesNotMatch(all.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''), /launch|spawn|exec\b/i, 'no execution in the ADI contract (code)');
});

// ---- ASI 2: modules, availability, versions ---------------------------------

test('asi 2: versions 1 and 2 are accepted; every operation exists since version 1', () => {
  const code = (v) => asi.asiRequestRefusal(v)?.code ?? null;
  for (const version of [1, 2]) {
    assert.equal(code({ interface: 'asi', version, operation: 'describe' }), null);
    assert.equal(code({ interface: 'asi', version, operation: 'os.info', target: 't' }), null);
  }
  assert.equal(code({ interface: 'asi', version: 2, operation: 'os.info', target: 't', params: {} }), null);
  assert.equal(code({ interface: 'asi', version: 2, operation: 'os.info', target: 't', params: 'x' }), 'invalid-request');
  assert.equal(code({ interface: 'asi', version: 2, operation: 'presentation.apply', target: 't' }), 'unsupported-operation');
  assert.deepEqual(asi.ASI_OPERATION_SINCE, { describe: 1, 'os.info': 1 });
  assert.ok(Object.isFrozen(asi.ASI_OPERATION_SINCE));
});

test('asi 2: a version-2 describe reports modules and availability; both views are filled in', () => {
  const v2 = {
    interface: 'asi', version: 2, provider: { id: 'p', version: '0.2.0', title: 'P' },
    target: { id: 't', kind: 'os-instance', label: 'h' }, modules: ['os'], operations: { 'os.info': 'available' },
  };
  assert.deepEqual(asi.asAsiDescribe(v2), { ...v2, capabilities: { 'os.info': 'supported' } });
  for (const a of ['not-implemented', 'backend-unavailable', 'hardware-absent', 'temporarily-unavailable']) {
    const d = asi.asAsiDescribe({ ...v2, operations: { 'os.info': a } });
    assert.equal(d.operations['os.info'], a);
    assert.equal(d.capabilities['os.info'], 'unsupported', `${a} is not supported in the ASI 1 view`);
  }
  assert.equal(asi.asAsiDescribe({ ...v2, operations: { 'os.info': 'maybe' } }), null, 'an unknown availability is not accepted');
  assert.equal(asi.asAsiDescribe({ ...v2, modules: undefined }), null);
  // A module left out is not implemented: its operations do not appear.
  assert.deepEqual(asi.asAsiDescribe({ ...v2, modules: [], operations: {} }).operations, {});
  // A reported module without one of its operations: that one reads not-implemented.
  assert.equal(asi.asAsiDescribe({ ...v2, operations: {} }).operations['os.info'], 'not-implemented');
  // A newer provider's unknown module and operation are ignored.
  const newer = asi.asAsiDescribe({ ...v2, modules: ['os', 'audio'], operations: { 'os.info': 'available', 'audio.devices': 'available' } });
  assert.deepEqual(newer.modules, ['os']);
  assert.deepEqual(newer.operations, { 'os.info': 'available' });
});

test('asi 2: os.info answers are read with the additive fields', () => {
  const v1 = { target: { id: 't', kind: 'os-instance', label: 'h' }, prettyName: 'Fedora', kernelName: 'Linux', kernelRelease: '7', hostname: 'h', chassis: 'vm' };
  assert.deepEqual(asi.asAsiOsInfo(v1, 't'), v1, 'an ASI 1 answer stays valid');
  const v2 = { ...v1, architecture: 'x86_64', osId: 'fedora', osVersion: '45', hardwareVendor: 'QEMU', hardwareModel: 'Q35', uptimeSeconds: 12 };
  assert.deepEqual(asi.asAsiOsInfo(JSON.parse(JSON.stringify(v2)), 't'), v2);
  assert.equal(asi.asAsiOsInfo(v2, 'other'), null, 'another target');
  assert.equal(asi.asAsiOsInfo({ ...v1, hostname: 3 }, 't'), null);
  assert.equal(asi.asAsiOsInfo({ ...v2, uptimeSeconds: -1 }, 't').uptimeSeconds, undefined);
});
