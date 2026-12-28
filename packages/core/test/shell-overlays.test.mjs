// shell.overlays (owner, 2026-12-23: the Shell Overlay API): the contract in
// presentation/overlays.ts (schema, limits, anti-impersonation) and the
// permission: built in, enforced, privileged (requested in the manifest AND
// granted by the owner). The shell's side (routes, service, sanitizer, layer)
// is in packages/shell/test/overlays.test.ts.
//
//   pnpm --filter @aura/core test
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  OverlaySpecSchema, OverlayPatchSchema, OverlayInteractionSchema, OVERLAY_LIMITS, OVERLAYS_PERMISSION,
  RESERVED_OVERLAY_PERMISSIONS, overlayTitleImpersonates, overlayContentBytes,
} from '../dist/presentation/overlays.js';
import { ENFORCED_PERMISSIONS, PermissionManager } from '../dist/permissions/PermissionManager.js';
import { AppManifestSchema, BUILTIN_PERMISSIONS } from '../dist/types/manifest.js';
import { PRIVILEGED_PERMISSIONS, OVERLAYS_GRANT_PERMISSION, isPrivilegedPermission } from '../dist/auth/GrantStore.js';
import * as barrel from '../dist/index.js';

test('one permission: built in, enforced, privileged; the reserved names are not permissions', () => {
  assert.equal(OVERLAYS_PERMISSION, 'shell.overlays');
  assert.equal(OVERLAYS_GRANT_PERMISSION, OVERLAYS_PERMISSION);
  assert.ok(BUILTIN_PERMISSIONS.includes('shell.overlays'));
  assert.ok(ENFORCED_PERMISSIONS.includes('shell.overlays'));
  assert.ok(PRIVILEGED_PERMISSIONS.includes('shell.overlays') && isPrivilegedPermission('shell.overlays'));
  assert.deepEqual([...RESERVED_OVERLAY_PERMISSIONS], ['shell.anchors.read', 'shell.introspection.read', 'shell.interaction']);
  for (const p of RESERVED_OVERLAY_PERMISSIONS) {
    assert.ok(!BUILTIN_PERMISSIONS.includes(p), p);
    assert.ok(!isPrivilegedPermission(p), p);
  }
  // The barrel exports the contract (the shell reads it from @aura/core).
  assert.equal(barrel.OverlaySpecSchema, OverlaySpecSchema);
});

test('PermissionManager: undeclared is refused; a manifest may declare it', () => {
  const pm = new PermissionManager({ getById: (id) => (id === 'io.tour.app' ? { permissions: ['shell.overlays'] } : { permissions: [] }) });
  assert.equal(pm.hasPermission('io.tour.app', 'shell.overlays'), true);
  assert.equal(pm.hasPermission('io.other.app', 'shell.overlays'), false);
  const m = AppManifestSchema.parse({ id: 'io.tour.app', name: 'Tour', version: '1.0.0', componentType: 'activity', permissions: ['shell.overlays'] });
  assert.deepEqual(m.permissions, ['shell.overlays']);
});

const ok = (v) => OverlaySpecSchema.safeParse(v).success;

test('spec: the three content modes and the three position forms', () => {
  assert.ok(ok({ type: 'popover', position: { anchor: 'shell.launcher', placement: 'top' }, content: { mode: 'native', title: 'Hi', body: '**x**', buttons: [{ id: 'next', label: 'Next' }], step: { index: 1, total: 2 } } }));
  assert.ok(ok({ type: 'custom', position: { viewport: 'center' }, content: { mode: 'html', html: '<p>x</p>' } }));
  assert.ok(ok({ type: 'custom', position: { absolute: { x: 1, y: 2, w: 3, h: 4 } }, content: { mode: 'frame', path: '/tour', width: 320, height: 200 } }));
  assert.ok(ok({ type: 'highlight', position: { anchor: 'shell.dock' } }));
  assert.ok(ok({ type: 'spotlight', position: { anchor: 'shell.dock' }, blockOutside: true }));
  assert.ok(ok({ type: 'banner', position: { viewport: 'bottom' }, content: { mode: 'native', body: 'x' } }));
  const p = OverlaySpecSchema.parse({ type: 'highlight', position: { anchor: 'shell.dock' } });
  assert.equal(p.position.placement, 'bottom');
  assert.equal(p.dismissible, true);
  assert.equal(p.blockOutside, false);
});

test('spec: refusals', () => {
  assert.ok(!ok({ type: 'popover', position: { anchor: 'notifications' }, content: { mode: 'native', body: '' } }), 'internal alias');
  assert.ok(!ok({ type: 'popover', position: { viewport: 'center' } }), 'no content');
  assert.ok(!ok({ type: 'arrow', position: { viewport: 'center' } }), 'no target');
  assert.ok(!ok({ type: 'banner', position: { viewport: 'center' }, content: { mode: 'native', body: 'x' } }));
  assert.ok(!ok({ type: 'popover', position: { viewport: 'center' }, blockOutside: true, content: { mode: 'native', body: 'x' } }));
  assert.ok(!ok({ type: 'popover', position: { viewport: 'center' }, content: { mode: 'native', body: 'x' }, zIndex: 99999 }), 'strict');
  assert.ok(!ok({ type: 'popover', position: { viewport: 'center' }, content: { mode: 'frame', path: '/a?b=1', width: 200, height: 200 } }), 'no query');
  assert.ok(!ok({ type: 'popover', position: { viewport: 'center' }, content: { mode: 'frame', path: '/a', width: 119, height: 200 } }));
  assert.ok(!ok({ type: 'popover', position: { viewport: 'center' }, content: { mode: 'frame', path: '/a', width: 200, height: 641 } }));
  assert.ok(!ok({ type: 'popover', position: { viewport: 'center' }, content: { mode: 'native', body: 'x'.repeat(OVERLAY_LIMITS.nativeBytes + 1) } }));
  assert.ok(!ok({ type: 'popover', position: { viewport: 'center' }, content: { mode: 'native', body: 'x', buttons: [1, 2, 3, 4, 5].map((i) => ({ id: `b${i}`, label: 'x' })) } }));
  assert.ok(!ok({ type: 'popover', position: { viewport: 'center' }, content: { mode: 'native', body: 'x', step: { index: 3, total: 2 } } }));
  assert.ok(!OverlayPatchSchema.safeParse({ type: 'banner' }).success, 'type stays');
  assert.ok(!OverlayInteractionSchema.safeParse({ kind: 'eval', id: 'x' }).success);
  assert.equal(OVERLAY_LIMITS.perInstance, 8);
  assert.equal(overlayContentBytes({ mode: 'native', title: 'é', body: 'ab', buttons: [{ id: 'x', label: 'c' }] }), 5);
});

test('anti-impersonation: titles that claim AuraOS, the system or a security dialog', () => {
  for (const t of ['AuraOS', 'Aura OS update', 'aura-os', 'System', 'SYSTEM notice', 'Security check', 'Owner approval', 'Aura​OS', 'ＡｕｒａＯＳ']) {
    assert.equal(overlayTitleImpersonates(t), true, t);
  }
  for (const t of ['Welcome', 'Your files', 'Ecosystem tour', 'Step 2: the Dock', 'Systematic']) assert.equal(overlayTitleImpersonates(t), false, t);
});
