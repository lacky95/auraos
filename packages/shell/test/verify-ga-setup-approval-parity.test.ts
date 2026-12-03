// Verification G-A (D139 mapping §10.2 row 2 / §10.4; R4 RC7 8389ba41). TESTS ONLY: they assert the EXPECTED
// secure behaviour and may fail on the revision under test.
// Parity: whatever the install approval (display.ts installLevel/installRisks, action nexus.install = forced)
// or an admin grant (admin.ts grantLevel / manifestEditLevel) asks the password for, an app.setup.apply that
// ADDS the same item through a profile asks it too (core setupApplyNeedsFresh / setupApplyClass), and is forced
// like an install. Compared against the real shell functions, not a copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@aura/core';
import type { InstallBinding, PermissionDiff, SetupApplyPayload } from '@aura/core';
import { installLevel } from '../src/lib/approvals/display.ts';
import { grantLevel, manifestEditLevel } from '../src/lib/approvals/admin.ts';

const BINDING: InstallBinding = {
  action: 'nexus.install', appId: 'com.example.ops', name: 'Ops', version: '1.0.0', source: 'oci',
  address: 'ghcr.io/x/ops:1.0.0', digest: 'sha256:aaa', scope: 'user', identity: null, tools: [], permissions: [], context: [],
  replaceCheckout: false, execution: null, exposure: { sidecars: [], hostPublish: [], portExposes: [], hosts: [] },
} as InstallBinding;
const DIFF: PermissionDiff = {
  appId: 'com.example.ops', versionFrom: null, versionTo: '1.0.0', toolsAdded: [], toolsRemoved: [],
  permissionsAdded: [], permissionsRemoved: [], dataProviderAdded: false, dataProviderRemoved: false, intentFiltersAdded: [],
  contextAdded: [], contextRemoved: [],
} as PermissionDiff;

const payload = (adds: Partial<SetupApplyPayload['adds']>): SetupApplyPayload => ({
  appId: 'com.example.ops', installationId: 'i-1', profile: 'ops', configDigest: `sha256:${'a'.repeat(64)}`, grantDigest: `sha256:${'b'.repeat(64)}`,
  adds: { permissions: [], tools: [], context: [], homePrivate: false, homePrivateSidecars: [], ...adds },
});

const PERMISSIONS = ['sidecars.privileged', 'sidecars.anyImage', 'apps.mount', 'sidecars.mounts', 'apps.port', 'terminal.embed',
  'terminal.sessions.input', 'terminal.screen.read', 'notifications.popup', 'notifications.read', 'network.internet', 'apps.list'];
const TOOLS = ['docker', '*', '#', 'git', 'jq'];
const CONTEXT = ['OPENAI_API_KEY'];

type Row = { item: string; install: string; admin: string; setupFresh: boolean; setupClass: string };
function rows(): Row[] {
  const out: Row[] = [];
  for (const p of PERMISSIONS) {
    const s = payload({ permissions: [p] });
    out.push({ item: `permission ${p}`, install: installLevel({ ...BINDING, permissions: [p] }, DIFF), admin: grantLevel(p),
      setupFresh: core.setupApplyNeedsFresh(s), setupClass: core.setupApplyClass(s) });
  }
  for (const t of TOOLS) {
    const s = payload({ tools: [t] });
    out.push({ item: `tool ${t}`, install: installLevel({ ...BINDING, tools: [t] }, DIFF), admin: manifestEditLevel({ action: 'add-tool', tool: t }),
      setupFresh: core.setupApplyNeedsFresh(s), setupClass: core.setupApplyClass(s) });
  }
  for (const k of CONTEXT) {
    const s = payload({ context: [k] });
    out.push({ item: `context ${k}`, install: installLevel({ ...BINDING, context: [k] }, DIFF), admin: grantLevel(`context.read:${k}`),
      setupFresh: core.setupApplyNeedsFresh(s), setupClass: core.setupApplyClass(s) });
  }
  return out;
}

test('G-A parity (level): a profile never gets a weaker level than install or an admin grant of the same item', () => {
  const weaker = rows().filter((r) => (r.install === 'fresh' || r.admin === 'fresh') && !r.setupFresh)
    .map((r) => `${r.item}: install=${r.install} admin=${r.admin} setup=${r.setupFresh ? 'fresh' : 'session'}`);
  assert.deepEqual(weaker, [], `app.setup.apply is session where install/admin is fresh:\n  ${weaker.join('\n  ')}`);
});

test('G-A parity (class): an item install asks the password for makes app.setup.apply forced (nexus.install is forced)', () => {
  assert.equal(core.APPROVAL_CLASS['nexus.install'], 'forced');
  const deferrable = rows().filter((r) => r.install === 'fresh' && r.setupClass !== 'forced').map((r) => `${r.item}: setup class=${r.setupClass}`);
  assert.deepEqual(deferrable, [], `app.setup.apply is deferrable (holdable) where install is forced + fresh:\n  ${deferrable.join('\n  ')}`);
});

test('G-A parity control: plain items stay session/deferrable everywhere (a fix must not over-tighten)', () => {
  for (const r of rows().filter((x) => ['permission network.internet', 'permission apps.list', 'tool git', 'tool jq'].includes(x.item))) {
    assert.deepEqual([r.install, r.admin, r.setupFresh, r.setupClass], ['session', 'session', false, 'deferrable'], r.item);
  }
});
