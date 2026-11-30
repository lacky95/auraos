import type { APIRoute } from 'astro';
import { getAppManager } from '@aura/core';
import { jsonResponse, errorResponse, failureResponse } from '../../../../lib/appResponse.js';

/**
 * Restart ALL instances of the app into one fresh instance and restore their
 * windows (path, workspace, slot, stack rect) on it: the lifecycle's restart
 * (core app-manager/restart.ts; the Web Shell's placement in lib/appRestart.ts).
 */
export const POST: APIRoute = async ({ params, request, locals }) => {
  const appId = params['id'];
  if (!appId) return errorResponse('Missing app id', 400);
  if (!getAppManager().getManifest(appId)) return errorResponse(`App not found: ${appId}`, 404);
  try {
    return jsonResponse(await getAppManager().lifecycle.restart(appId));
  } catch (err) {
    return failureResponse({ request, locals }, err);
  }
};
