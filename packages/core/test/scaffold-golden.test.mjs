// Decision A (owner 2026-12-23): the app template and its generator moved from the CLI into core
// (scopes/scaffold.ts, packages/core/templates/app), so `aura dev new` and the launcher's wizard
// create identical apps. test/golden/scaffold.json was captured from the CLI's own buildScaffoldFiles
// BEFORE the move (SDK version pinned to 9.9.9, originId normalised); the moved generator must render
// the same files byte for byte. A deliberate template change updates the golden file in the same commit.
//
//   node tools/run-tests.mjs --only=core

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildScaffoldFiles, renderScaffoldManifest, scaffoldTemplateDir } from '../dist/scopes/scaffold.js';
import { validateScaffoldConfig, SCAFFOLD_TOOL_RE, SCAFFOLD_APP_ID_RE } from '../dist/scopes/scaffoldConfig.js';
import { refusedScaffoldFiles } from '../dist/scopes/scaffoldPayload.js';
import { CAPABILITY_NAME_RE } from '../dist/capabilities/definition.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN = JSON.parse(readFileSync(join(HERE, 'golden/scaffold.json'), 'utf-8'));
const ORIGIN = '00000000-0000-4000-8000-000000000000';
const normalise = (files) => files.map((f) => ({ ...f, content: f.content.replace(`"originId": "${ORIGIN}"`, '"originId": "<origin>"') }));

test('the template resolves next to the module, from src and from dist', () => {
  const dir = scaffoldTemplateDir();
  assert.ok(existsSync(join(dir, 'AGENTS.md')), dir);
  assert.ok(existsSync(join(dir, 'package.json')), dir);
  assert.equal(existsSync(join(dir, 'CLAUDE.md')), false, 'the template ships AGENTS.md only (D96)');
});

for (const c of GOLDEN.cases) {
  test(`golden: ${c.config.appId} (${c.config.shape}, ${c.config.instanceMode}, ${c.config.scope}) renders as the CLI did`, () => {
    const files = buildScaffoldFiles(c.config, { sdkVersion: GOLDEN.sdkVersion, originId: ORIGIN });
    assert.deepEqual(normalise(files), c.files);
  });
}

test('every golden payload passes the shell\'s scaffold payload rules unchanged', () => {
  for (const c of GOLDEN.cases) assert.deepEqual(refusedScaffoldFiles(buildScaffoldFiles(c.config, { sdkVersion: '1.2.3' })), [], c.config.appId);
});

test('a fresh originId per app unless one is given', () => {
  const cfg = GOLDEN.cases[0].config;
  const a = renderScaffoldManifest(cfg).originId;
  const b = renderScaffoldManifest(cfg).originId;
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(a, b);
  assert.equal(renderScaffoldManifest(cfg, { originId: ORIGIN }).originId, ORIGIN);
});

test('a missing template is an error, not an empty app', () => {
  assert.throws(() => buildScaffoldFiles(GOLDEN.cases[0].config, { templateDir: '/nonexistent/template' }), /Scaffold template missing/);
});

test('the config rules share their patterns with the schema and the capability registry', () => {
  assert.equal(SCAFFOLD_TOOL_RE.source, CAPABILITY_NAME_RE.source);
  assert.equal(SCAFFOLD_APP_ID_RE.source, '^[a-z][a-z0-9]*(\\.[a-z][a-z0-9]*)+$');
});

const base = { appId: 'com.example.notes', scope: 'user', name: 'Notes', shape: 'activity', instanceMode: 'single', tools: ['git'] };

test('validateScaffoldConfig: a valid request becomes a typed config', () => {
  const r = validateScaffoldConfig({ ...base, name: '  Notes ', icon: '\u{1F680}', description: '', sandbox: '', sourceMode: 'open' });
  assert.deepEqual(r, { ok: true, config: { appId: 'com.example.notes', name: 'Notes', icon: '\u{1F680}', shape: 'activity', instanceMode: 'single', tools: ['git'], scope: 'user', sourceMode: 'open' } });
  const d = validateScaffoldConfig({ appId: 'io.x.y', name: 'Y', shape: 'service', instanceMode: 'multi' });
  assert.equal(d.ok, true);
  assert.equal(d.config.scope, 'user', 'scope defaults to user');
  assert.deepEqual(d.config.tools, [], 'tools default to none');
  // The validated config renders exactly what the same CLI config renders.
  const golden = GOLDEN.cases[0];
  const v = validateScaffoldConfig(golden.config);
  assert.equal(v.ok, true);
  assert.deepEqual(normalise(buildScaffoldFiles(v.config, { sdkVersion: GOLDEN.sdkVersion, originId: ORIGIN })), golden.files);
});

test('validateScaffoldConfig: each refusal names its field and error', () => {
  const cases = [
    [null, 'invalid-config', undefined],
    [{ ...base, extra: 1 }, 'invalid-config', undefined],
    [{ ...base, appId: 'Notes' }, 'invalid-app-id', 'appId'],
    [{ ...base, appId: 'com.example.my-app' }, 'invalid-app-id', 'appId'],
    [{ ...base, scope: 'system' }, 'invalid-scope', 'scope'],
    [{ ...base, scope: 'team' }, 'invalid-scope', 'scope'],
    [{ ...base, name: '   ' }, 'invalid-config', 'name'],
    [{ ...base, name: undefined }, 'invalid-config', 'name'],
    [{ ...base, name: 'x'.repeat(65) }, 'invalid-config', 'name'],
    [{ ...base, name: 'a\nb' }, 'invalid-config', 'name'],
    [{ ...base, icon: 'ABCD' }, 'invalid-config', 'icon'],
    [{ ...base, icon: ' A' }, 'invalid-config', 'icon'],
    [{ ...base, icon: 7 }, 'invalid-config', 'icon'],
    [{ ...base, description: 'x'.repeat(501) }, 'invalid-config', 'description'],
    [{ ...base, shape: 'window' }, 'invalid-config', 'shape'],
    [{ ...base, instanceMode: 'many' }, 'invalid-config', 'instanceMode'],
    [{ ...base, sandbox: 'Docker!' }, 'invalid-config', 'sandbox'],
    [{ ...base, tools: 'git' }, 'invalid-config', 'tools'],
    [{ ...base, tools: ['*'] }, 'invalid-config', 'tools'],
    [{ ...base, tools: ['git', '../x'] }, 'invalid-config', 'tools'],
    [{ ...base, sourceMode: 'public' }, 'invalid-config', 'sourceMode'],
  ];
  for (const [input, error, field] of cases) {
    const r = validateScaffoldConfig(input);
    assert.equal(r.ok, false, JSON.stringify(input));
    assert.equal(r.error, error, JSON.stringify(input));
    assert.equal(r.field, field, JSON.stringify(input));
    assert.equal(typeof r.message, 'string');
  }
  assert.equal(validateScaffoldConfig({ ...base, icon: 'ABC' }).ok, true, 'three characters is fine');
  assert.equal(validateScaffoldConfig({ ...base, icon: '\u{1F468}‍\u{1F469}‍\u{1F467}' }).ok, true, 'one grapheme cluster is one character');
});
