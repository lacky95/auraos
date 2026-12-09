// Public hygiene (DOCS-1 W2): the product docs carry no internal planning labels (decision ids, phases, trains,
// owner dates), private hosts or apps, the shell's container name in host commands, private addresses, superseded
// domain terms (`stale-term`: admin for the owner, removed overlays, the fixed `default` user path, one shared home), or
// planned work outside a "Beta: planned" / "Known limitation" callout. Today's debt is
// test/public-hygiene-baseline.json; a count above it fails, a count below it is paid off: shrink the baseline with
// `node scripts/public-hygiene.mjs --update` (in apps/com.aura.docs). The baseline only shrinks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ratchet, readBaseline, scan, scanText, stripLabels } from '../scripts/public-hygiene.mjs';

test('the rules catch the labels they name and leave ordinary prose alone', () => {
  assert.deepEqual(scanText('Owner approvals (D9, D17, D102), Phase 6b, R1.1, 5-main, owner decision 2026-12-02.'),
    { 'decision-id': 3, 'phase-label': 3, 'owner-date': 1 });
  assert.deepEqual(scanText('Run `docker exec aura-shell ls` or `docker logs -f aura-shell`.'), { 'container-name': 2 });
  assert.deepEqual(scanText('Open http://10.0.0.2:3000; not 192.168.7.4.'), { 'private-ip': 1 });
  assert.deepEqual(scanText('io.lakner.notes'), { 'private-ref': 1 });
  assert.deepEqual(scanText('<Callout type="info" title="Beta: planned (not available)">Planned for the beta.</Callout>'), {});
  assert.deepEqual(scanText('Off until an admin grants it; granted by an admin; in the admin trail; a per-user overlay.'), { 'stale-term': 4 });
  assert.deepEqual(scanText('cd /data/scopes/users/default/apps/x; `~` is one home shared by every app; `proot` (default).'), { 'stale-term': 3 });
  assert.deepEqual(scanText('Off until the owner grants it; a profile overlay; the settings overlay; /data/scopes/users/<owner user id>/.'), {});
  assert.deepEqual(scanText('The DNS alias aura-shell resolves on the installation network. A 3D view, H264, ID 42.'), {});
});

test('stripLabels() removes labels and keeps the wording', () => {
  assert.equal(stripLabels('Interface grants (D112). On: x'), 'Interface grants. On: x');
  assert.equal(stripLabels('read-only API (D104, app composition), from'), 'read-only API (app composition), from');
  assert.equal(stripLabels('dialog (`osClient.user.confirm`, D49). The'), 'dialog (`osClient.user.confirm`). The');
  assert.equal(stripLabels('Enforced atomically. D116. |'), 'Enforced atomically. |');
  assert.equal(stripLabels('settings, ...): on'), 'settings, ...): on');
});

test('no page has more public-hygiene hits than the baseline (it only shrinks)', () => {
  const { over, under } = ratchet(scan(), readBaseline());
  for (const u of under) console.log(`# public-hygiene: ${u.page} ${u.rule} is down to ${u.count} (baseline ${u.allowed}): node scripts/public-hygiene.mjs --update`);
  assert.deepEqual(over.map((o) => `${o.page}: ${o.rule} ${o.count} (baseline ${o.allowed})`), [],
    'remove the new internal labels / private references (see scripts/public-hygiene.mjs RULES); never grow the baseline');
});
