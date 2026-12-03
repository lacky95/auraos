// The catalog's image icons and availability (ADR 0052/0078 of the native
// host): lib/appIcon.ts draws a manifest's PNG `iconImage` in an <img> with the
// glyph as fallback (never anything but a PNG data URL), and
// lib/appAvailability.ts says when an app can't start now (owner approval
// missing, runtime unavailable) so the Launcher shows it instead of failing
// silently.
//
//   cd packages/shell && npx tsx --test test/app-catalog-icon.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dom, resetDom } from './dom.ts';
import * as core from '@aura/core';

const { appGlyph, appIconImage, appIconNode } = await import('../src/lib/appIcon.ts');
const { appAvailability, availabilityOf } = await import('../src/lib/appAvailability.ts');

const doc = dom.document as unknown as Document;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('[app icon] an image icon is an <img>; no image (or a non-PNG one) falls back to the glyph text', () => {
  resetDom();
  assert.equal(appGlyph({ name: 'editor' }), 'E');
  assert.equal(appGlyph({ name: 'editor', icon: 'ed' }), 'ED');
  const img = appIconNode({ name: 'Editor', iconImage: PNG }, 'g', 'i', doc);
  assert.equal(img.tagName, 'IMG');
  assert.equal(img.className, 'i');
  assert.equal(img.getAttribute('src'), PNG);
  assert.equal(img.getAttribute('alt'), '');
  for (const bad of ['data:image/svg+xml;base64,PHN2Zy8+', 'javascript:alert(1)', 'https://x/icon.png', undefined]) {
    assert.equal(appIconImage({ name: 'X', iconImage: bad }), null, String(bad));
    const n = appIconNode({ name: 'Xeno', icon: 'XE', iconImage: bad }, 'g', 'i', doc);
    assert.equal(n.tagName, 'SPAN');
    assert.equal(n.textContent, 'XE');
    assert.equal(n.dataset['len'], '2');
  }
  // A name is text, never markup.
  assert.equal(appIconNode({ name: '<b>x</b>' }, 'g', 'i', doc).textContent, '<');
});

const manifest = (over: Record<string, unknown> = {}) => core.AppManifestSchema.parse({
  id: 'native.editor', name: 'Editor', version: '0.0.0', sandbox: 'native', runtimeEntry: 'editor.desktop',
  hostAccount: { reason: 'runs as the desktop user' }, ...over,
});
const deps = (identity: string, installation: unknown = null, fail?: Error) => ({
  resolveRuntime: async () => { if (fail) throw fail; return { runtime: 'native', capabilities: { identity } }; },
  installation: async () => installation as core.AppInstallation | null,
});

test('[app availability] a host-account app without the owner\'s approval needs it; approved is ready; a runtime away is unavailable; others are not checked', async () => {
  const m = { ...manifest(), scopeId: 'user', providedBy: 'native' };
  const need = await appAvailability(m, deps('host-account'));
  assert.equal(need?.status, 'needs-owner-approval');
  assert.match((need as { message: string }).message, /aura admin apps host-account native\.editor/);
  const approval = { digest: core.hostAccountDigest({ v: 1, identity: 'host-account' }), approvedAt: 1, via: 'admin.host-account' };
  assert.deepEqual(await appAvailability(m, deps('host-account', { hostAccount: approval })), { status: 'ready' });
  const away = await appAvailability(m, deps('host-account', null, new Error('runtime native is unavailable: the provider is not connected')));
  assert.equal(away?.status, 'unavailable');
  assert.match((away as { message: string }).message, /not connected/);
  const undeclared = await appAvailability({ ...manifest({ hostAccount: undefined }), scopeId: 'user', providedBy: 'native' }, deps('host-account'));
  assert.equal(undeclared?.status, 'unavailable', 'a host-account runtime without the declaration never starts it');
  assert.deepEqual(await appAvailability(m, deps('enforced')), { status: 'ready' }, 'other runtimes: the usual checks');
  // A plain web app is not checked at all (no cost on /api/apps).
  const web = core.AppManifestSchema.parse({ id: 'com.x.web', name: 'Web', version: '1.0.0' });
  let called = false;
  const map = await availabilityOf([web, m], { resolveRuntime: async () => { called = true; return { runtime: 'native', capabilities: { identity: 'host-account' } }; }, installation: async () => null });
  assert.equal(map.has('com.x.web'), false);
  assert.equal(map.get('native.editor')?.status, 'needs-owner-approval');
  assert.equal(called, true);
});
