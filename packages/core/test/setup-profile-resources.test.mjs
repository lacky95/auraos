// G1 (D114 G1/G2, A3 refusal part; resource-management-review.md §1.3, §7.1 A3; D139 mapping §10.2 "Resources";
// found by verification at R4 RC7 8389ba41).
//
// Rule (D106 / ARI, types/setupManifest.ts:179 "unenforced → refused"): mandatory resource limits are
// enforced by the provider or the workload is rejected with an actionable unsupported-capability error;
// never silently ignored. A profile's `overlay.resources` (app-instance limits) on the container runtime,
// whose `resources.limits` covers build workloads only (`instances: 'unsupported'`, container/index.ts:118-119),
// must therefore make the configuration infeasible (requirement-unsupported, missing resources.limits…).
// Before A3 the resolver port passed only `support`, the requirement check read only `support`, so it was
// "met", and nothing applies `EffectiveConfig.resources` to an instance spawn (A4, not in this change).
//
//   node --test test/setup-profile-resources.test.mjs     (after tsc)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env['AURA_DATA_DIR'] ??= mkdtempSync(join(tmpdir(), 'aura-g1-'));

const core = await import('../dist/index.js');
const { AppManifestSchema } = await import('../dist/types/manifest.js');
const { containerRuntime } = await import('../dist/runtimes/container/index.js');
const { ContainerRunner } = await import('../dist/app-manager/ContainerRunner.js');
const { createSetupEngine } = await import('../dist/system/compose.js');
const { pinAuthServices } = await import('../dist/auth/services.js');
const { unenforcedLimits, RUNTIME_FEATURE_IDS } = await import('../dist/runtimes/ari.js');
const { resolveSidecarSpec } = await import('../dist/app-manager/sidecar-spec.js');

const containerModule = () => containerRuntime({ capabilities: (s) => ContainerRunner.prototype.capabilities.call({}, s), getHost: () => null, getPort: () => null }, {});

/**
 * The REAL resolver ports of the composition (system/compose.ts `setupResolverPorts`, reached through
 * `createSetupEngine`), over the REAL container module's feature declaration. Only the kernel around it is
 * faked: no grants held, no runtime settings record, no policy record.
 */
async function composedPorts(manifest) {
  pinAuthServices({
    version: Number.MAX_SAFE_INTEGER,
    grants: { listFor: async () => [], get: async () => null },
    securityPolicy: { get: async () => ({}) },
    audit: { record: async () => {} },
  });
  const mod = containerModule();
  const mgr = {
    appGrantBinding: async () => ({ scope: 'user', installationId: 'inst-1' }),
    runtimeSettings: { get: async () => null },
    runtimes: {
      get: (id) => (id === 'container' ? mod : undefined),
      isEnabled: () => true,
      featuresOf: () => core.moduleFeatures(mod, {}),
    },
    registry: { getById: () => manifest, getScopeId: () => 'user', getAll: () => [manifest] },
  };
  const engine = createSetupEngine(mgr, { home: null });
  // `deps` is the engine's private field (TS-private only): the very port object the engine resolves with.
  return engine.deps.resolverPorts({ appId: manifest.id, installationId: 'inst-1', userId: 'default', manifest, approved: { permissions: [], tools: [] } });
}

const app = (overlay) => AppManifestSchema.parse({
  id: 'com.example.limited', name: 'Limited', version: '1.0.0', sandbox: 'container', auraContract: 1,
  profiles: [{ id: 'small', title: 'Small', overlay }],
});
const desired = { v: 1, setupVersion: 0, profile: 'small', values: {}, secrets: {}, overrides: {}, updatedAt: '2026-12-03T00:00:00Z', updatedBy: 'user:default' };
const resolve = async (m) => core.resolveEffective({ appId: m.id, installationId: 'inst-1', userId: 'default', manifest: m, desired, userDesired: null }, await composedPorts(m));

test('G1 precondition: the container module enforces limits for build workloads only (instances unsupported)', () => {
  const f = core.moduleFeatures(containerModule(), {}).find((x) => x.id === 'resources.limits');
  assert.equal(f.support, 'supported');
  assert.equal(f.constraints?.instances, 'unsupported');
});

test('G1 control: the same profile without resources resolves on the composed container ports (no other blocker)', async () => {
  const r = await resolve(app({}));
  assert.ok(r.effective, `control must resolve: ${JSON.stringify(r.blocking)}`);
});

test('G1: a profile asking for app resources on the container runtime is refused (requirement-unsupported resources.limits), never reported as met', async () => {
  const r = await resolve(app({ resources: { memory: '512m', cpus: 1 } }));
  const limits = r.feasible.requirements.find((x) => x.requirement?.feature === 'resources.limits');
  const blocking = (r.blocking ?? []).filter((b) => (b.missing ?? []).some((m) => String(m).startsWith('resources.limits')));
  assert.deepEqual(
    { effective: r.effective ? 'resolved' : null, limitsRequirement: limits?.status ?? null, blockingCodes: blocking.map((b) => b.error) },
    { effective: null, limitsRequirement: 'unmet', blockingCodes: ['requirement-unsupported'] },
    `observed: effective=${r.effective ? JSON.stringify(r.effective.resources) : null}, requirement=${JSON.stringify(limits)}`,
  );
});

test('G1/G2 (A3 contract shape): unenforcedLimits for an instance workload on the container runtime names every requested limit', () => {
  // A3 (resource-management-review §7.1): "scope-qualified resources.limits constraints and unenforcedLimits(…, scope)".
  // Today the function has no scope, so `instances: 'unsupported'` is never evaluated.
  const missing = unenforcedLimits(core.moduleFeatures(containerModule(), {}), { cpus: 1, memoryBytes: 512 * 1024 * 1024 }, 'instance');
  assert.deepEqual([...missing].sort(), ['resources.limits.cpus', 'resources.limits.memoryBytes']);
});

test('G1 positive control: a profile\'s services.<n>.limits reaches the sidecar spec (applied as --memory/--cpus, container/sidecars.ts:263-264)', () => {
  const m = AppManifestSchema.parse({
    id: 'com.example.limited', name: 'Limited', version: '1.0.0', sandbox: 'container', auraContract: 1,
    services: [{ name: 'svc', image: 'example/svc:1', limits: { memory: '1g' } }],
    profiles: [{ id: 'small', title: 'Small', overlay: { services: { svc: { limits: { memory: '256m', cpus: 0.5 } } } } }],
  });
  const ports = { runtimeFeatures: () => Object.fromEntries(RUNTIME_FEATURE_IDS.map((id) => [id, 'supported'])), defaultRuntime: () => 'container', isAuthorized: () => true, capability: () => ({ installed: true, granted: true }), policy: () => null };
  const r = core.resolveEffective({ appId: m.id, installationId: 'inst-1', userId: 'default', manifest: m, desired, userDesired: null }, ports);
  assert.ok(r.effective, JSON.stringify(r.blocking));
  const view = core.effectiveManifestView(m, r.effective);
  const ctx = { appId: m.id, instanceId: `${m.id}-1`, manifest: view, can: () => false, appDataSubpath: 'x', appDataVolume: 'v', legacyVolumeExists: () => false };
  assert.deepEqual(resolveSidecarSpec({ template: 'svc' }, ctx).limits, { memory: '256m', cpus: 0.5 });
});

test('A3: the refusal names resources.limits.instances, and the composed port carries the full feature (constraints)', async () => {
  const m = app({ resources: { memory: '512m' } });
  const ports = await composedPorts(m);
  const f = ports.runtimeFeatures('container')['resources.limits'];
  assert.deepEqual([f.support, f.constraints?.instances], ['supported', 'unsupported']);
  const r = await resolve(m);
  const body = (r.blocking ?? []).find((b) => b.error === 'requirement-unsupported');
  assert.deepEqual(body?.missing, ['resources.limits.instances']);
  assert.match(body.message, /build workloads only/);
});

test('A3 control: limits for build workloads are unchanged (container enforces every key; partial enforcement still refused)', () => {
  const features = core.moduleFeatures(containerModule(), {});
  assert.deepEqual(unenforcedLimits(features, { cpus: 2, memoryBytes: 1, pids: 512 }), []);
  assert.deepEqual(unenforcedLimits(features, { cpus: 2 }, 'build'), []);
  const partial = [{ id: 'resources.limits', support: 'supported', constraints: { cpus: 'supported', pids: 'conditional' } }];
  assert.deepEqual(unenforcedLimits(partial, { cpus: 1, pids: 10 }), ['resources.limits.pids']);
  // A runtime that declares app instances limited meets the instance scope.
  const inst = [{ id: 'resources.limits', support: 'supported', constraints: { instances: 'supported', cpus: 'supported', memoryBytes: 'supported' } }];
  assert.deepEqual(unenforcedLimits(inst, { cpus: 1, memoryBytes: 1 }, 'instance'), []);
});

test('A3 control: a runtime whose features enforce app-instance limits meets the profile\'s resources', () => {
  const m = app({ resources: { memory: '512m', cpus: 1 } });
  const features = Object.fromEntries(RUNTIME_FEATURE_IDS.map((id) => [id, 'supported']));
  features['resources.limits'] = { support: 'supported', constraints: { instances: 'supported' } };
  const ports = { runtimeFeatures: () => features, defaultRuntime: () => 'container', isAuthorized: () => true, capability: () => ({ installed: true, granted: true }), policy: () => null };
  const r = core.resolveEffective({ appId: m.id, installationId: 'inst-1', userId: 'default', manifest: m, desired, userDesired: null }, ports);
  assert.ok(r.effective, JSON.stringify(r.blocking));
});
