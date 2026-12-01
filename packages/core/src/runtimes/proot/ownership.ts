/**
 * The PRoot runtime's ownership group (D121 O1). PRoot workloads are
 * processes of this shell's own process space: there is no shared
 * infrastructure another installation could hold resources on, so nothing is
 * foreign or ambiguous and nothing is ever adoptable or collectable here
 * (process orphans stay with `orphans.ts`). It declares the same contract as
 * every runtime, so the kernel needs no runtime-specific branch.
 */
import { countByClass, runtimeOwnershipDigest, type RuntimeOwnership } from '../ownership.js';

export function prootOwnership(systemId: () => string): RuntimeOwnership {
  return {
    report: async () => ({
      runtime: 'proot', systemId: systemId(), counts: countByClass([]), resources: [], collisions: [],
      guard: { state: 'ok', conflicts: [] }, basis: 'process-space',
    }),
    adoptPreview: async (req) => {
      const notFound = req.legacy ? [] : [...(req.refs ?? [])];
      return { planId: runtimeOwnershipDigest({ runtime: 'proot', systemId: systemId(), notFound }), runtime: 'proot', systemId: systemId(), guard: 'ok', items: [], notFound, adoptable: 0 };
    },
    gcPlan: async () => ({
      planId: runtimeOwnershipDigest({ runtime: 'proot', systemId: systemId(), items: [] }), runtime: 'proot', systemId: systemId(), guard: 'ok',
      items: [], protected: [], skipped: { foreign: 0, ambiguous: 0 },
    }),
  };
}
