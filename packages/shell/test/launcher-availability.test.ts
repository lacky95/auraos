// The Launcher's "needs owner approval" follows the owner's decision live
// (lib/launcherAvailability.ts): the tiles are re-read on every open and on
// `app:installationChanged`, and updated in place.
//
//   cd packages/shell && npx tsx --test test/launcher-availability.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dom, resetDom } from './dom.ts';

const { applyCatalogAvailability, applyTileAvailability, AVAILABILITY_EVENTS } = await import('../src/lib/launcherAvailability.ts');

const doc = dom.document as unknown as Document;

test('[launcher availability] approval clears the tile\'s state, a revoke shows it again, in place; unknown apps are reported', () => {
  resetDom(`<div id="g"><button class="lo-app" data-app-id="native.editor" title="Editor"><span class="lo-app-name">Editor</span></button>
    <button class="lo-app" data-app-id="com.x.web" title="Web"></button></div>`);
  const grid = doc.getElementById('g')!;
  const tile = grid.querySelector<HTMLElement>('[data-app-id="native.editor"]')!;
  const need = { status: 'needs-owner-approval' as const, message: 'Needs owner approval: …' };

  let missing = applyCatalogAvailability(grid, [{ manifest: { id: 'native.editor', name: 'Editor' }, availability: need }], doc);
  assert.deepEqual(missing, []);
  assert.equal(tile.dataset['availability'], 'needs-owner-approval');
  assert.equal(tile.querySelector('.lo-app-state')?.textContent, 'NEEDS OWNER APPROVAL');
  assert.equal(tile.title, 'Editor: Needs owner approval: …');

  // Approved: the kernel answers ready.
  applyCatalogAvailability(grid, [{ manifest: { id: 'native.editor', name: 'Editor' }, availability: { status: 'ready' } }], doc);
  assert.equal(tile.dataset['availability'], undefined);
  assert.equal(tile.querySelector('.lo-app-state'), null);
  assert.equal(tile.title, 'Editor');

  // Revoked: shown again, exactly one state line.
  applyCatalogAvailability(grid, [{ manifest: { id: 'native.editor', name: 'Editor' }, availability: need }], doc);
  applyTileAvailability(tile, 'Editor', need, doc);
  assert.equal(tile.querySelectorAll('.lo-app-state').length, 1);
  assert.equal(tile.dataset['availability'], 'needs-owner-approval');

  // Unavailable; an app without availability is ready; a new app is reported.
  applyTileAvailability(tile, 'Editor', { status: 'unavailable', message: 'provider away' }, doc);
  assert.equal(tile.querySelector('.lo-app-state')?.textContent, 'UNAVAILABLE');
  missing = applyCatalogAvailability(grid, [{ manifest: { id: 'native.editor', name: 'Editor' } }, { manifest: { id: 'new.app', name: 'New' } }], doc);
  assert.deepEqual(missing, ['new.app']);
  assert.equal(tile.dataset['availability'], undefined);
  // A name is text, never markup.
  applyTileAvailability(tile, '<b>E</b>', need, doc);
  assert.equal(tile.querySelector('b'), null);

  assert.deepEqual([...AVAILABILITY_EVENTS], ['app:installationChanged']);
});
