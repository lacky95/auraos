// Settings → Apps → <app> → Access (D104, owner decision 6): the app-access
// grants (apps.view, apps.embed) that involve one app, both ways, each with a
// revoke. DOM only (happy-dom); the page script wires `revoke` to
// DELETE /api/admin/grants … &target= through the owner's approval.
//
//   node tools/run-tests.mjs --only=shell
import { dom, resetDom } from './dom.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';

// Every import before the first test: the DOM closes when the file's top level is done.
const { renderAppAccess, accessOf, accessText } = await import('../../../apps/com.aura.settings/src/components/appAccessView.ts');
type AppAccessEntry = import('../../../apps/com.aura.settings/src/components/appAccessView.ts').AppAccessEntry;

const doc = dom.document as unknown as Document;

const entries: AppAccessEntry[] = [
  { consumer: 'com.example.dash', permission: 'apps.embed', target: 'com.example.board', grantedAt: 2, state: 'active' },
  { consumer: 'io.lakner.marklayer', permission: 'apps.view', target: 'com.example.board', grantedAt: 1, state: 'stale' },
  { consumer: 'com.example.dash', permission: 'apps.view', target: 'com.aura.sentinel', grantedAt: 3, state: 'refused', hint: 'Only its developer can change this.' },
];
const names = { 'com.example.board': 'Board', 'com.example.dash': 'Dash', 'io.lakner.marklayer': 'MarkLayer' };

test('access: both directions, in words, with the state', () => {
  const dash = accessOf('com.example.dash', entries);
  assert.equal(dash.mine.length, 2);
  assert.equal(dash.theirs.length, 0);
  const board = accessOf('com.example.board', entries);
  assert.deepEqual(board.theirs.map((e) => e.consumer), ['io.lakner.marklayer', 'com.example.dash']);
  assert.equal(accessText('com.example.dash', entries[0]!, names), 'may show inside it Board');
  assert.equal(accessText('com.example.board', entries[0]!, names), 'Dash may show this inside it');
  assert.equal(accessText('com.example.board', entries[1]!, names), 'MarkLayer may read this');
});

test('access: one row per grant with a revoke that names the exact grant; nothing for an app without any', () => {
  resetDom('<div id="a"></div><div id="none"></div>');
  const slot = doc.getElementById('a') as HTMLElement;
  const revoked: AppAccessEntry[] = [];
  renderAppAccess(slot, 'com.example.board', entries, { revoke: (e) => revoked.push(e) }, names);
  const rows = [...slot.querySelectorAll('.aa-row')] as HTMLElement[];
  assert.equal(rows.length, 2);
  assert.match(rows[0]!.textContent ?? '', /Access:.*MarkLayer may read this.*stale/);
  assert.match(rows[1]!.textContent ?? '', /Dash may show this inside it.*active/);
  assert.equal(rows[1]!.dataset['permission'], 'apps.embed');
  const btn = rows[1]!.querySelector('button.aa-revoke') as HTMLButtonElement;
  btn.click();
  assert.equal(btn.disabled, true);
  assert.deepEqual(revoked, [entries[0]]);

  const mine = doc.getElementById('a') as HTMLElement;
  renderAppAccess(mine, 'com.example.dash', entries, { revoke: () => {} }, names);
  assert.match(mine.textContent ?? '', /refused by the target/);
  assert.match((mine.querySelector('.aa-warn') as HTMLElement).title, /Only its developer/);

  const none = doc.getElementById('none') as HTMLElement;
  renderAppAccess(none, 'com.example.other', entries, { revoke: () => {} }, names);
  assert.equal(none.childElementCount, 0);
});
