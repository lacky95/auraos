// ANDI module `presentation`: scenes and events (ANDI 2) and native windows
// (ANDI 3).
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as andi from '../dist/andi/andi.js';

const HERE = dirname(fileURLToPath(import.meta.url));

test('andi 2: presentation operations need version 2, a target and their own fields', () => {
  const code = (v) => andi.andiRequestRefusal(v)?.code ?? null;
  const base = { interface: 'andi', version: 2, target: 't' };
  const scene = { serial: 1, scale: 1, surfaces: [{ id: 'a#1', rect: { x: 0, y: 28, width: 640, height: 400 }, z: 2, visible: true }], patches: [{ rect: { x: 10, y: 30, width: 5, height: 5 }, z: 3 }], focus: 'a#1' };
  assert.equal(code({ ...base, operation: 'presentation.apply', scene }), null);
  assert.equal(code({ ...base, version: 1, operation: 'presentation.apply', scene }), 'unsupported-operation');
  assert.equal(code({ interface: 'andi', version: 2, operation: 'presentation.subscribe' }), 'invalid-request');
  assert.equal(code({ ...base, operation: 'presentation.subscribe' }), null);
  assert.equal(code({ ...base, operation: 'presentation.launch', id: 'a#1', app: 'foot' }), 'unsupported-operation', 'ANDI never starts applications (ARI, ADR 0024)');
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
  assert.equal(bad({ patches: Array.from({ length: andi.ANDI_SCENE_LIMITS.patches + 1 }, () => scene.patches[0]) }), 'invalid-request');
  assert.equal(andi.andiSceneProblem(JSON.parse(JSON.stringify(scene))), null, 'survives a JSON round trip');
});

test('andi 2: presentation events are checked for shape', () => {
  const ev = andi.asAndiPresentationEvent;
  assert.deepEqual(ev({ type: 'applied', serial: 4 }), { type: 'applied', serial: 4 });
  assert.deepEqual(ev({ type: 'mapped', id: 'a', title: 'foot', width: 640, height: 400, extra: 1 }), { type: 'mapped', id: 'a', title: 'foot', width: 640, height: 400 });
  assert.deepEqual(ev({ type: 'title', id: 'a', title: 'x' }), { type: 'title', id: 'a', title: 'x' });
  assert.deepEqual(ev({ type: 'unmapped', id: 'a', reason: 'crashed' }), { type: 'unmapped', id: 'a', reason: 'crashed' });
  assert.deepEqual(ev({ type: 'focus-requested', id: 'a' }), { type: 'focus-requested', id: 'a' });
  assert.equal(ev({ type: 'launch-failed', id: 'a', message: 'no such app' }), null, 'no execution events in ANDI');
  assert.equal(ev({ type: 'mapped', id: 'a', title: 'x' }), null);
  assert.equal(ev({ type: 'unknown', id: 'a' }), null);
  assert.equal(ev(null), null);
});

// ---- ANDI 3: native windows ----------------------------------------------------

test('andi 3: window operations need version 3, the windows capability and their fields', () => {
  assert.deepEqual([...andi.ANDI_OPERATIONS].slice(5, 7), ['presentation.bindWindow', 'presentation.windowState']);
  assert.equal(andi.ANDI_OPERATION_SINCE['presentation.bindWindow'], 3);
  assert.equal(andi.ANDI_OPERATION_SINCE['presentation.windowState'], 3);
  assert.equal(andi.ANDI_OPERATION_SINCE['presentation.subscribe'], 2, 'subscribe stays at 2: an ANDI 2 client ignores the new event types');
  assert.equal(andi.ANDI_CAPABILITY_OF_OPERATION['presentation.bindWindow'], 'presentation.windows');
  assert.equal(andi.ANDI_CAPABILITY_OF_OPERATION['presentation.windowState'], 'presentation.windows');
  assert.ok(!andi.ANDI_REQUIRED_CAPABILITY_KEYS.includes('presentation.windows'));
  const code = (v) => andi.andiRequestRefusal(v)?.code ?? null;
  const base = { interface: 'andi', version: 3, target: 't' };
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
    interface: 'andi', version: 3, provider: { id: 'p', version: '0.3.0', title: 'P' },
    capabilities: { 'session.info': 'supported', 'presentation.scene': 'supported', 'presentation.windows': 'supported' },
    target: { id: 't', kind: 'desktop-session', label: 'seat0' },
  };
  assert.equal(andi.asAndiDescribe(v3).capabilities['presentation.windows'], 'supported');
  // `presentation.clip` (Aura Native ADR 0067): declared by a provider that shows the full rect cut to `clip`; absent reads as unsupported.
  assert.ok(!andi.ANDI_REQUIRED_CAPABILITY_KEYS.includes('presentation.clip'));
  assert.equal(andi.asAndiDescribe(v3).capabilities['presentation.clip'], 'unsupported');
  assert.equal(andi.asAndiDescribe({ ...v3, capabilities: { ...v3.capabilities, 'presentation.clip': 'supported' } }).capabilities['presentation.clip'], 'supported');
});

test('andi 3: a surface keeps its full rect and gains an optional clip (version 3 only)', () => {
  const code = (v) => andi.andiRequestRefusal(v)?.code ?? null;
  const surface = { id: 'a#1', rect: { x: -200, y: 28, width: 640, height: 400 }, clip: { x: 0, y: 28, width: 440, height: 400 }, z: 2, visible: true };
  const scene = { serial: 1, scale: 1, surfaces: [surface], patches: [], focus: null };
  const base = { interface: 'andi', target: 't', operation: 'presentation.apply' };
  assert.equal(code({ ...base, version: 3, scene }), null);
  assert.equal(code({ ...base, version: 2, scene }), 'invalid-request', 'clip needs ANDI 3');
  assert.equal(code({ ...base, version: 3, scene: { ...scene, surfaces: [{ ...surface, clip: { x: 0, y: 0, width: -1, height: 1 } }] } }), 'invalid-request');
  assert.equal(code({ ...base, version: 3, scene: { ...scene, surfaces: [{ ...surface, clip: 'all' }] } }), 'invalid-request');
  const { clip: _c, ...plain } = surface;
  const v2 = { ...scene, surfaces: [plain] };
  assert.equal(code({ ...base, version: 2, scene: v2 }), null, 'negative rect coordinates are valid');
  assert.equal(andi.andiSceneNeedsVersion3(scene), true);
  assert.equal(andi.andiSceneNeedsVersion3(v2), false);
});

test('andi 3: window events are checked for shape', () => {
  const ev = andi.asAndiPresentationEvent;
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
  for (const edges of andi.ANDI_RESIZE_EDGES) {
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

test('andi: the presentation and appearance modules name no platform or toolkit; no execution in ANDI', () => {
  const read = (f) => readFileSync(join(HERE, '..', 'src/andi', f), 'utf8');
  for (const f of ['presentation.ts', 'appearance.ts']) {
    const src = read(f);
    assert.ok(src.length > 1000, f);
    assert.doesNotMatch(src, /wayland|xdg_|\bCEF\b|\bCage\b|\bLinux\b/i, f);
  }
  for (const f of ['andi.ts', 'core.ts', 'session.ts', 'presentation.ts', 'appearance.ts']) {
    assert.doesNotMatch(read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''), /launch|spawn|exec\b/i, `no execution in the ANDI contract (code of ${f})`);
  }
});

test('andi 4 hierarchy (additive): child-surfaces and the opener of window-opened, behind presentation.hierarchy', () => {
  assert.ok(andi.ANDI_CAPABILITY_KEYS.includes('presentation.hierarchy'));
  assert.ok(!andi.ANDI_REQUIRED_CAPABILITY_KEYS.includes('presentation.hierarchy'));
  assert.ok(!Object.values(andi.ANDI_CAPABILITY_OF_OPERATION).includes('presentation.hierarchy'), 'no operation of its own');
  const d = {
    interface: 'andi', version: 4, provider: { id: 'p', version: '0.4.0', title: 'P' },
    capabilities: { 'session.info': 'supported', 'presentation.scene': 'supported' },
    target: { id: 't', kind: 'desktop-session', label: 'seat0' },
  };
  assert.equal(andi.asAndiDescribe(d).capabilities['presentation.hierarchy'], 'unsupported', 'an older provider reads as unsupported');
  const dialog = { ref: 'w2', kind: 'dialog', modal: true, rect: { x: -20, y: 40, width: 500, height: 300 } };
  const popup = { ref: 'p1', kind: 'popup', modal: false, rect: { x: 10, y: 20, width: 100, height: 200 } };
  const ev = { type: 'child-surfaces', id: 'a#1', modal: true, surfaces: [dialog, popup] };
  assert.deepEqual(andi.asAndiPresentationEvent(ev), ev);
  assert.deepEqual(andi.asAndiPresentationEvent({ ...ev, modal: false, surfaces: [] }), { ...ev, modal: false, surfaces: [] }, 'no children');
  // unknown keys are dropped (plain copies), malformed entries make it no event
  assert.deepEqual(andi.asAndiPresentationEvent({ ...ev, surfaces: [{ ...popup, extra: 1, rect: { ...popup.rect, z: 3 } }] }).surfaces, [popup]);
  for (const bad of [
    { ...ev, modal: 1 }, { ...ev, surfaces: null }, { ...ev, id: '' },
    { ...ev, surfaces: [{ ...dialog, kind: 'window' }] }, { ...ev, surfaces: [{ ...dialog, ref: '' }] },
    { ...ev, surfaces: [{ ...dialog, rect: { x: 0, y: 0, width: -1, height: 1 } }] }, { ...ev, surfaces: [{ ...dialog, modal: 'yes' }] },
    { ...ev, surfaces: Array.from({ length: 65 }, () => popup) },
  ]) assert.equal(andi.asAndiPresentationEvent(bad), null, JSON.stringify(bad).slice(0, 80));
  const opened = { type: 'window-opened', id: 'a#1', window: 'w3', title: 'New', appHint: 'x' };
  assert.deepEqual(andi.asAndiPresentationEvent(opened), opened, 'opener is optional');
  assert.deepEqual(andi.asAndiPresentationEvent({ ...opened, opener: 'a#2' }), { ...opened, opener: 'a#2' });
  assert.equal(andi.asAndiPresentationEvent({ ...opened, opener: '' }), null);
});
