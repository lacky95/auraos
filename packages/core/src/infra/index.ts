/**
 * The infra module contract for other kernel modules (D97 A1, Phase 8 8.B): endpoints, images, policy, propagation,
 * boot step 0's internal names. Named re-exports only.
 */
export { DEFAULT_ENDPOINTS, infraEndpoints } from './endpoints.js';
export { infraImageRef } from './images.js';
export { artifactUrl, infraSpawnView, readInfraPolicy, refusePublic } from './policy.js';
export { infraExecEnv, readInfraManifest, renderDigest, renderedSubpath } from './propagate.js';
export { infraNoProxyExtra } from './kernel.js';
