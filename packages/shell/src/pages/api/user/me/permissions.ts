import type { APIRoute } from 'astro';
import * as core from '@aura/core';
import { checkPermissions } from '../../../../lib/appContract.ts';
import { permissionHeld } from '../../../../lib/access/decide.ts';

/**
 * `osClient.permissions.has/check` (D48): which of `?p=<permission>` the
 * calling app holds now, decided as a route rule decides it (manifest, the
 * owner's grants; the same in every access mode: no auto-grant, D9 batch K). See lib/appContract.ts.
 */
export const GET: APIRoute = async ({ request }) => {
  const { resolveCaller } = await import('../../../../lib/auth.ts');
  const authorizer = core.getAuthServices().authorizer;
  return checkPermissions(request, {
    resolve: (r) => resolveCaller(r),
    held: (principal, permission) => permissionHeld({ authorizer }, principal, permission),
  });
};
