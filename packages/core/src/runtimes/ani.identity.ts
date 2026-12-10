/**
 * D144 type-identity check (compile time only, emits nothing): every ANI name re-exported by `ari.ts` and
 * `types.ts` is the same type as the one in `ani.ts`. `tsc` fails here if a re-export is ever replaced by a copy
 * that drifts. Not imported by anything.
 */
import type * as Ani from './ani.js';
import type * as Ari from './ari.js';
import type * as Types from './types.js';

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;

export type AniIdentity = [
  Assert<Same<Ari.RuntimeEndpoint, Ani.RuntimeEndpoint>>,
  Assert<Same<Ari.RuntimeExposeRequest, Ani.RuntimeExposeRequest>>,
  Assert<Same<Ari.RuntimeExposure, Ani.RuntimeExposure>>,
  Assert<Same<Ari.RuntimeEndpoints, Ani.RuntimeEndpoints>>,
  Assert<Same<Ari.WorkloadNetworkIsolation, Ani.WorkloadNetworkIsolation>>,
  Assert<Same<Ari.SessionNetworkMode, Ani.SessionNetworkMode>>,
  Assert<Same<Ari.SessionNetwork, Ani.SessionNetwork>>,
  Assert<Same<Types.RuntimeNetwork, Ani.RuntimeNetwork>>,
];
