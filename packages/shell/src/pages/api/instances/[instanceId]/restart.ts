import type { APIRoute } from 'astro';
import { getAppManager } from '@aura/core';
import { jsonResponse, errorResponse, failureResponse } from '../../../../lib/appResponse.js';

/**
 * Restart one instance: stop it, start a fresh instance of its app and
 * restore the instance's windows on it. A multi-instance app gets a new id.
 */
export const POST: APIRoute = async ({ params, request, locals }) => {
  const instanceId = params['instanceId'];
  if (!instanceId) return errorResponse('Missing instance id', 400);
  const inst = getAppManager().getInstance(instanceId);
  if (!inst) return errorResponse(`Instance not found: ${instanceId}`, 404);
  try {
    return jsonResponse(await getAppManager().lifecycle.restart(inst.appId, [instanceId]));
  } catch (err) {
    return failureResponse({ request, locals }, err);
  }
};
