/**
 * `/api/admin/context-key` (D117.2, owner Q8): the Context master key's
 * custody and its one in-OS recovery path.
 *
 *   GET          → { custody }: where the key comes from (env, file, none),
 *                  whether a fingerprint records it, and why it is not usable
 *                  (`missing`, `corrupt`, `mismatch`), never the key
 *   POST reinit  → the owner's fresh-approved re-initialization (core
 *                  `reinitializeContext`): only for an unusable file key; the
 *                  sealed values the lost key can no longer open are archived
 *                  under the data dir (never deleted), then removed from
 *                  Context, and a new key is made; audited
 *
 * The other recovery is the host operator's: restore the key file or
 * AURA_CONTEXT_KEY. A new key is never made over sealed values otherwise
 * (core `context/seal.ts`).
 */
import * as core from '@aura/core';
import { auditOwner, ownerAction, type OwnerActor } from './approvals/admin.ts';
import { json } from './approvals/service.ts';
import { failureResponse } from './appResponse.ts';

type Ctx = Parameters<typeof ownerAction>[0];

export const CONTEXT_KEY_AUDIT = { reinitialized: 'context.key-reinitialized' } as const;

export interface ContextKeyDeps {
  ownerAction(ctx: Ctx, req: Parameters<typeof ownerAction>[1]): Promise<OwnerActor | Response>;
  audit(actor: OwnerActor, action: string, opts: Parameters<typeof auditOwner>[2]): Promise<void>;
  custody(): Promise<core.ContextKeyCustody>;
  reinitialize(): Promise<{ archived: number }>;
}

export function liveContextKeyDeps(): ContextKeyDeps {
  const dataDir = process.env['AURA_DATA_DIR'] ?? '/data';
  return {
    ownerAction: (ctx, req) => ownerAction(ctx, req),
    audit: (actor, action, opts) => auditOwner(actor, action, opts),
    custody: () => core.contextKeyStatus(dataDir),
    reinitialize: () => core.reinitializeContext(dataDir),
  };
}

export async function getContextKey(ctx: Ctx, deps: ContextKeyDeps = liveContextKeyDeps()): Promise<Response> {
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.read', payload: { view: 'context-key' }, level: 'session', title: 'Show the Context key custody',
  });
  if (actor instanceof Response) return actor;
  return json({ custody: await deps.custody() });
}

export async function reinitContextKey(ctx: Ctx, deps: ContextKeyDeps = liveContextKeyDeps()): Promise<Response> {
  const custody = await deps.custody();
  if (custody.origin === 'env') {
    return json({ error: 'set-on-host', category: 'unsupported-operation',
      message: 'The Context key comes from AURA_CONTEXT_KEY on the host: restore the right value there, or remove it first.' }, 409);
  }
  if (custody.problem === null && custody.origin === 'file') {
    return json({ error: 'context-key-usable', category: 'conflict', message: 'The Context master key is usable: there is nothing to re-initialize.' }, 409);
  }
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.change', level: 'fresh', payload: { op: 'context.key-reinit' },
    title: 'Re-initialize Aura Context with a new master key',
    details: [
      `The Context master key is ${custody.problem ?? 'missing'}. The sealed values it protected cannot be read any more.`,
      'They are archived under the data volume (context/archive), never deleted, and removed from Context; every secret, '
        + 'variable and stored credential has to be set again. Restoring the old key on the host instead keeps them.',
    ],
  });
  if (actor instanceof Response) return actor;
  try {
    const r = await deps.reinitialize();
    await deps.audit(actor, CONTEXT_KEY_AUDIT.reinitialized, {
      target: 'context:master-key', detail: { problem: custody.problem ?? 'missing', archived: r.archived },
    });
    return json({ ok: true, archived: r.archived });
  } catch (err) { return failureResponse(ctx as { request: Request }, err); }
}
