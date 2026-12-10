// ANDI module `appearance` (ANDI 4).
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as andi from '../dist/andi/andi.js';

const DARK = { primary: '#00aaff', secondary: '#88ddff', bg: '#04080a', surface: '#0a1014', surface2: '#0e1820', text: '#ccecff', textDim: '#557788', border: 'rgba(0, 170, 255, 0.20)', danger: '#ff2020', warning: '#ffd166', info: '#00aaff', success: '#7acc4d' };
const LIGHT = { primary: '#00688b', bg: '#f1f7fa', surface: '#dceaf2', text: '#0a1a22' };

test('andi 4: appearance operations need version 4 and the appearance capability; ANDI 3 is unchanged', () => {
  assert.deepEqual([...andi.ANDI_OPERATIONS].slice(7), ['appearance.apply', 'appearance.reset']);
  assert.equal(andi.ANDI_OPERATION_SINCE['appearance.apply'], 4);
  assert.equal(andi.ANDI_OPERATION_SINCE['appearance.reset'], 4);
  assert.equal(andi.ANDI_OPERATION_SINCE['presentation.windowState'], 3);
  assert.equal(andi.ANDI_CAPABILITY_OF_OPERATION['appearance.apply'], 'appearance');
  assert.equal(andi.ANDI_CAPABILITY_OF_OPERATION['appearance.reset'], 'appearance');
  assert.ok(!andi.ANDI_REQUIRED_CAPABILITY_KEYS.includes('appearance'));
  const code = (v) => andi.andiRequestRefusal(v)?.code ?? null;
  const base = { interface: 'andi', version: 4, target: 't', operation: 'appearance.apply', colorScheme: 'dark', palettes: { dark: DARK, light: LIGHT } };
  assert.equal(code(base), null);
  assert.equal(code({ ...base, version: 3 }), 'unsupported-operation');
  assert.equal(code({ ...base, target: undefined }), 'invalid-request');
  assert.equal(code({ interface: 'andi', version: 4, target: 't', operation: 'appearance.reset' }), null);
  assert.equal(code({ interface: 'andi', version: 3, target: 't', operation: 'appearance.reset' }), 'unsupported-operation');
  // An ANDI 3 describe (no appearance key) reads as unsupported.
  const v3 = {
    interface: 'andi', version: 3, provider: { id: 'p', version: '0.3.0', title: 'P' },
    capabilities: { 'session.info': 'supported', 'presentation.scene': 'supported', 'presentation.windows': 'supported' },
    target: { id: 't', kind: 'desktop-session', label: 'seat0' },
  };
  assert.equal(andi.asAndiDescribe(v3).capabilities.appearance, 'unsupported');
  assert.equal(andi.asAndiDescribe({ ...v3, version: 4, capabilities: { ...v3.capabilities, appearance: 'supported' } }).capabilities.appearance, 'supported');
});

test('andi 4: appearance.apply bodies are checked', () => {
  const problem = andi.andiAppearanceProblem;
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
  for (const c of ['#abc', '#a1b2c3', '#a1b2c3d4', 'rgb(1, 2, 3)', 'rgba(0, 170, 255, 0.20)']) assert.ok(andi.isAndiColor(c), c);
  for (const c of ['red', '#12', 'rgba(1,2)', 'var(--x)', `#${'f'.repeat(70)}`]) assert.ok(!andi.isAndiColor(c), c);
  // JSON round trip: plain data.
  assert.equal(problem(JSON.parse(JSON.stringify(ok))), null);
});

test('andi 4: appearance results are checked for shape', () => {
  const r = { serial: 2, applied: ['colorScheme', 'palette'], restartRequired: [], unsupported: ['accent'], adapters: { qt: { notes: [] } } };
  assert.deepEqual(andi.asAndiAppearanceResult(r), r);
  assert.deepEqual(andi.asAndiAppearanceResult({ ...r, adapters: 'x' }), { serial: 2, applied: ['colorScheme', 'palette'], restartRequired: [], unsupported: ['accent'] });
  assert.equal(andi.asAndiAppearanceResult({ ...r, applied: [1] }), null);
  assert.equal(andi.asAndiAppearanceResult({ ...r, serial: 'x' }), null);
  assert.equal(andi.asAndiAppearanceResult([]), null);
});
