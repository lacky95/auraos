// What typed text means in the address bar (src/lib/omnibox.ts): a web
// address, an Aura ref (MarkLayer's shape), or nothing: there is no search.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyInput, parseAuraRef, resolveInput } from '../src/lib/omnibox.ts';

test('web addresses resolve as before', () => {
  assert.equal(resolveInput('https://example.com/a b'), null, 'a space is never an address');
  assert.equal(resolveInput('https://example.com/x'), 'https://example.com/x');
  assert.equal(resolveInput('example.com'), 'https://example.com');
  assert.equal(resolveInput('docs.example.com/path'), 'https://docs.example.com/path');
  assert.equal(resolveInput('localhost:4321'), 'http://localhost:4321');
  assert.equal(resolveInput('10.0.0.5:8080/x'), 'http://10.0.0.5:8080/x');
  assert.equal(resolveInput('aura-shell:3000'), 'http://aura-shell:3000');
});

test('no search: words and other schemes are not addresses', () => {
  for (const s of ['AuraOS', 'how to use aura', 'mailto:x@y.z', 'javascript:alert(1)', '', '   ']) {
    assert.equal(classifyInput(s), null, s);
  }
});

test('Aura refs: app, instance, activity, explicit and with a path', () => {
  assert.deepEqual(parseAuraRef('com.aura.terminal-6#a17'), {
    ref: 'com.aura.terminal-6#a17', appId: 'com.aura.terminal', instanceId: 'com.aura.terminal-6',
    activityId: 'com.aura.terminal-6#a17', path: '/',
  });
  assert.deepEqual(parseAuraRef('com.aura.sentinel'), { ref: 'com.aura.sentinel', appId: 'com.aura.sentinel', path: '/' });
  assert.deepEqual(parseAuraRef('io.lakner.compass-2'), {
    ref: 'io.lakner.compass-2', appId: 'io.lakner.compass', instanceId: 'io.lakner.compass-2', path: '/',
  });
  assert.equal(parseAuraRef('com.aura.sentinel#A1')?.activityId, 'com.aura.sentinel#a1', 'an activity of the app alone');
  assert.equal(parseAuraRef('io.lakner.marklayer/boards/x')?.path, '/boards/x');
  assert.equal(parseAuraRef('aura:dev.box')?.appId, 'dev.box', 'aura: makes a two-label id a ref');
  assert.equal(parseAuraRef('dev.box-2')?.instanceId, 'dev.box-2');
});

test('Aura refs win over web addresses only by their shape', () => {
  assert.equal(classifyInput('com.aura.terminal-6#a17')?.kind, 'aura');
  assert.equal(classifyInput('aura:com.aura.sentinel')?.kind, 'aura');
  assert.equal(classifyInput('docs.example.com')?.kind, 'url', 'a web host starts with a name');
  assert.equal(classifyInput('example.com')?.kind, 'url', 'two labels are a website');
  assert.equal(classifyInput('https://com.example.app/')?.kind, 'url', 'https:// forces a web address');
});

test('cached files: file addresses and bare paths', () => {
  assert.equal(resolveInput('file:///notes/a.md'), 'file:///notes/a.md');
  assert.equal(resolveInput('file:/notes/a.md'), 'file:///notes/a.md');
  assert.equal(resolveInput('/notes/a b.md'), 'file:///notes/a%20b.md');
  assert.equal(resolveInput('/notes/../etc/passwd'), null, 'no way out of the store');
  assert.equal(resolveInput('file://host/a.md'), null, 'no hosts');
  assert.equal(resolveInput('//cdn.example.com/x'), null);
});
