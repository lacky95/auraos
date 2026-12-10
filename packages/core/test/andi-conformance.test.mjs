// The ANDI conformance fixtures (ADR 0045, Aura Native ADR 0068/0072) against
// the contract leaf `src/andi/`. The fixtures in test/andi-conformance/fixtures/
// are hand-written JSON, the language-neutral copy of the contract that the
// C++ host tests of Aura Native replay (no generator): `contract.json` (the
// operation table: operation -> {module, since, capability}, capability keys,
// codes -> categories), one folder per module with request cases, and
// `presentation/events.json` (one example per event type). This test fails
// when a fixture disagrees with the leaf: the tables, a request the leaf's
// own checks would answer differently, an example answer or event the
// leaf's readers reject, or a missing case (an answer per operation and
// version, an unsupported-operation refusal below each SINCE).
// Run via: node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as andi from '../dist/andi/andi.js';
import { ANDI_CORE_OPERATIONS } from '../dist/andi/core.js';
import { ANDI_SESSION_OPERATIONS } from '../dist/andi/session.js';
import { ANDI_PRESENTATION_OPERATIONS } from '../dist/andi/presentation.js';
import { ANDI_APPEARANCE_OPERATIONS } from '../dist/andi/appearance.js';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'andi-conformance', 'fixtures');
const read = (f) => JSON.parse(readFileSync(join(DIR, f), 'utf8'));
const CONTRACT = read('contract.json');
const MODULE_TABLES = {
  core: ANDI_CORE_OPERATIONS, session: ANDI_SESSION_OPERATIONS,
  presentation: ANDI_PRESENTATION_OPERATIONS, appearance: ANDI_APPEARANCE_OPERATIONS,
};
const FILES = readdirSync(DIR, { recursive: true }).filter((f) => f.endsWith('.json') && f !== 'contract.json').sort();
const CASES = FILES.map((f) => ({ file: f, ...read(f) })).filter((c) => 'request' in c);
const EVENT_FILES = FILES.map((f) => ({ file: f, ...read(f) })).filter((c) => 'events' in c);
const TARGET = 'seat0/c1';

const substitute = (v) => JSON.parse(JSON.stringify(v).replaceAll('"$target"', JSON.stringify(TARGET)));
const at = (obj, path) => {
  // Dotted paths; a key may itself contain a dot (`capabilities.session.info`), so match greedily.
  if (path in (obj ?? {})) return obj[path];
  const parts = path.split('.');
  for (let i = parts.length - 1; i > 0; i--) {
    const head = parts.slice(0, i).join('.');
    if (obj && typeof obj === 'object' && head in obj) return at(obj[head], parts.slice(i).join('.'));
  }
  return undefined;
};
const moduleOf = (op) => Object.keys(MODULE_TABLES).find((m) => MODULE_TABLES[m].some((row) => row.operation === op));

test('contract.json: the tables equal the leaf', () => {
  assert.equal(CONTRACT.interface, andi.ANDI_INTERFACE);
  assert.deepEqual(CONTRACT.versions, { min: 1, max: andi.ANDI_VERSION });
  assert.deepEqual(CONTRACT.modules, Object.keys(MODULE_TABLES), 'the modules, in assembly order');
  assert.deepEqual(Object.keys(CONTRACT.operations), [...andi.ANDI_OPERATIONS], 'every operation, in contract order');
  for (const op of andi.ANDI_OPERATIONS) {
    assert.deepEqual(CONTRACT.operations[op], {
      module: moduleOf(op), since: andi.ANDI_OPERATION_SINCE[op], capability: andi.ANDI_CAPABILITY_OF_OPERATION[op],
    }, op);
  }
  assert.deepEqual(CONTRACT.capabilities, [...andi.ANDI_CAPABILITY_KEYS]);
  assert.deepEqual(CONTRACT.requiredCapabilities, [...andi.ANDI_REQUIRED_CAPABILITY_KEYS]);
  assert.deepEqual(Object.entries(CONTRACT.codes).sort(), Object.entries(andi.ANDI_CATEGORY_OF_CODE).sort());
});

test('fixtures are well formed and sorted by module', () => {
  assert.ok(CASES.length >= 40);
  for (const c of CASES) {
    assert.equal(typeof c.name, 'string', c.file);
    assert.ok(c.request !== undefined && c.expect && typeof c.expect === 'object', c.file);
    assert.ok(('refusal' in c.expect) !== ('answer' in c.expect), `${c.file}: either a refusal or an answer`);
    const folder = c.file.split('/')[0];
    assert.ok(CONTRACT.modules.includes(folder), `${c.file}: in a module folder`);
    const op = c.request?.operation;
    const owner = typeof op === 'string' && CONTRACT.operations[op] ? CONTRACT.operations[op].module : 'core';
    assert.equal(folder, owner, `${c.file}: in the folder of ${String(op)}'s module`);
  }
});

const checkAnswer = (request, answer) => {
  switch (request.operation) {
    case 'describe': {
      const d = andi.asAndiDescribe(answer);
      assert.ok(d, 'asAndiDescribe accepts it');
      assert.ok(answer.version >= request.version, 'the provider declares at least the requested version');
      assert.deepEqual(Object.keys(answer.capabilities), [...andi.ANDI_CAPABILITY_KEYS], 'every capability key');
      return;
    }
    case 'session.info':
      assert.equal(answer.target.id, request.target);
      assert.equal(answer.target.kind, 'desktop-session');
      for (const k of ['sessionType', 'seat', 'sessionId']) assert.equal(typeof answer[k], 'string', k);
      assert.ok(Array.isArray(answer.outputs) && answer.outputs.length > 0);
      for (const o of answer.outputs) {
        assert.equal(typeof o.name, 'string');
        for (const k of ['width', 'height', 'scale']) assert.ok(Number.isInteger(o[k]), k);
      }
      return;
    case 'presentation.apply':
      assert.deepEqual(answer, { serial: request.scene.serial }, 'answered with the scene serial');
      if (andi.andiSceneNeedsVersion3(request.scene)) assert.ok(request.version >= 3, 'a scene with clip is sent with version 3');
      return;
    case 'presentation.subscribe':
      assert.deepEqual(andi.asAndiPresentationEvent(answer), answer, 'one presentation event');
      return;
    case 'presentation.close':
    case 'presentation.bindWindow':
    case 'presentation.windowState':
      assert.deepEqual(answer, {});
      return;
    case 'appearance.apply':
    case 'appearance.reset': {
      assert.deepEqual(andi.asAndiAppearanceResult(answer), answer, 'asAndiAppearanceResult accepts it unchanged');
      if (request.serial !== undefined) assert.equal(answer.serial, request.serial);
      return;
    }
    default:
      assert.fail(`no reader for ${request.operation}`);
  }
};

for (const c of CASES) {
  test(`fixture ${c.file}: ${c.name}`, () => {
    const request = substitute(c.request);
    if (c.expect.refusal) {
      const { code, category } = c.expect.refusal;
      assert.equal(andi.ANDI_CATEGORY_OF_CODE[code], category);
      // The leaf decides every request-level refusal; a target the provider does not serve passes it.
      assert.equal(andi.andiRequestRefusal(request)?.code ?? null, code === 'unknown-target' ? null : code);
      return;
    }
    assert.equal(andi.andiRequestRefusal(request), null, 'the request is well formed');
    const answer = substitute(c.expect.answer);
    for (const path of c.expect.exact ?? []) assert.notEqual(at(answer, path), undefined, `exact path ${path}`);
    for (const key of c.expect.absent ?? []) assert.equal(answer[key], undefined, `absent ${key}`);
    checkAnswer(request, answer);
  });
}

test('every operation has an answer fixture at every version it exists in', () => {
  for (const op of andi.ANDI_OPERATIONS) {
    for (let v = andi.ANDI_OPERATION_SINCE[op]; v <= andi.ANDI_VERSION; v++) {
      assert.ok(CASES.some((c) => c.expect.answer && c.request.operation === op && c.request.version === v), `${op} v${v}`);
    }
  }
});

test('every operation newer than ANDI 1 is refused one version below its SINCE', () => {
  for (const op of andi.ANDI_OPERATIONS.filter((o) => andi.ANDI_OPERATION_SINCE[o] > 1)) {
    const below = andi.ANDI_OPERATION_SINCE[op] - 1;
    assert.ok(CASES.some((c) => c.expect.refusal?.code === 'unsupported-operation' && c.request.operation === op && c.request.version === below), `${op} v${below}`);
  }
});

test('every targeted module has an unknown-target and an invalid-request fixture', () => {
  for (const m of CONTRACT.modules.filter((x) => x !== 'core')) {
    const own = CASES.filter((c) => c.file.startsWith(`${m}/`));
    assert.ok(own.some((c) => c.expect.refusal?.code === 'unknown-target'), `${m}: unknown-target`);
    assert.ok(own.some((c) => c.expect.refusal?.code === 'invalid-request'), `${m}: invalid-request`);
  }
  for (const code of ['unsupported-version', 'unsupported-interface', 'unsupported-operation', 'invalid-request']) {
    assert.ok(CASES.some((c) => c.file.startsWith('core/') && c.expect.refusal?.code === code), `core: ${code}`);
  }
});

test('presentation/events.json: one example per event type, each read back unchanged', () => {
  assert.deepEqual(EVENT_FILES.map((f) => f.file), ['presentation/events.json']);
  const { events } = EVENT_FILES[0];
  const types = events.map((e) => e.event.type);
  assert.equal(new Set(types).size, types.length, 'one example per type');
  assert.ok(types.length >= 15);
  for (const { since, event } of events) {
    assert.ok(Number.isInteger(since) && since >= andi.ANDI_OPERATION_SINCE['presentation.subscribe'] && since <= andi.ANDI_VERSION, event.type);
    assert.deepEqual(andi.asAndiPresentationEvent(event), event, event.type);
    if (event.type === 'resize-requested') assert.ok(andi.ANDI_RESIZE_EDGES.includes(event.edges));
  }
  assert.equal(andi.asAndiPresentationEvent({ type: 'launch-failed', id: 'a', message: 'x' }), null, 'development-launcher events are not ANDI');
});
