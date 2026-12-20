import type { SpawnContext, SpawnSpec } from '../dist/index.js';
export const ok: SpawnContext = { appDir: '/a', instanceDataDir: '/d', instanceToken: { token: 't', nonce: 'n' } };
// @ts-expect-error instanceToken is mandatory (D89)
export const noToken: SpawnContext = { appDir: '/a', instanceDataDir: '/d' };
// @ts-expect-error instanceToken is mandatory (D89)
export const spec: SpawnSpec = { ...({} as Omit<SpawnSpec, 'instanceToken'>) };