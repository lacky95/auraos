import type { AuraErrorBody } from '@aura/core';
import { errorResponse, failureResponse } from './appResponse.ts';

/** The pieces of a failed `releaseAllMounts` the answer may use (core MountReleaseError carries `code` and `survivors`). */
type ReleaseFailure = { code?: unknown; survivors?: unknown };

/**
 * The answer to a failed POST /api/admin/release-mounts (D105, tools/error-lint.mjs raw-error):
 * - `mount-release-incomplete` (409): a state the owner acts on. The sentence is built here and the surviving
 *   mountpoints are listed as data; the error's own text is never echoed.
 * - anything else: `failureResponse` (500 `mount-release-failed`): whole to the owner, redacted to everyone else.
 */
export async function releaseMountsFailure(ctx: Parameters<typeof failureResponse>[0], err: unknown): Promise<Response> {
  const e = (err ?? {}) as ReleaseFailure;
  if (e.code === 'mount-release-incomplete') {
    const survivors = Array.isArray(e.survivors) ? e.survivors.filter((s): s is string => typeof s === 'string') : [];
    // errorResponse: the same headers as every error body (no-store, nosniff); survivors ride as an extra field.
    const body: AuraErrorBody & { survivors: string[] } = {
      error: 'mount-release-incomplete',
      category: 'conflict',
      message: `${survivors.length} bind(s) remain under the mount roots: do not remove this installation's volume.`,
      survivors,
    };
    return errorResponse(409, body);
  }
  return failureResponse(ctx, err, { error: 'mount-release-failed' });
}
