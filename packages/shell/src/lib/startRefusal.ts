/**
 * A refused or failed app start, for the one who asked (`POST /api/apps/<id>/start`):
 * the structured error body (core errors/contracts.ts `AuraErrorBody`) and, for
 * a launch from the desktop (`?notify=refusal`), a toast that says why, so a
 * click that starts nothing never fails silently.
 *
 * The kernel decides (AppManager.start, spawnContext); this only translates.
 * A refusal with a stable `code` (an owner decision missing, a runtime that
 * can't run it) is a 409 with that code; anything else is `start-failed` (500).
 * A host-account refusal (identity/hostAccount.ts, ADR 0078 of the native host)
 * gets a sentence an owner can act on and the approval command as the fix.
 */
import * as core from '@aura/core';
import type { AuraErrorBody, ErrorCategory } from '@aura/core';

export interface StartRefusal {
  status: number;
  body: AuraErrorBody;
  /** The toast's title. */
  title: string;
}

interface CodedError { code?: unknown; reason?: unknown; category?: unknown; message?: unknown }

function messageOf(err: unknown): string {
  const m = err instanceof Error ? err.message : typeof (err as CodedError)?.message === 'string' ? String((err as CodedError).message) : String(err);
  return m.replace(/^Error:\s*/, '').trim() || 'the start failed';
}

export function startRefusal(app: { id: string; name?: string }, err: unknown): StartRefusal {
  const name = app.name?.trim() || app.id;
  const e = (err && typeof err === 'object' ? err : {}) as CodedError;
  const code = typeof e.code === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(e.code) ? e.code : null;
  const message = messageOf(err);

  if (code === 'host-account-not-approved' && e.reason === 'not-approved') {
    const hint = `aura admin apps host-account ${app.id}`;
    return {
      status: 409,
      title: `${name} needs owner approval`,
      body: {
        error: code, category: 'needs-approval', target: app.id, hint,
        message: `${name} needs owner approval: it would run as the account its runtime runs as on its host, without its own app identity. Approve with \`${hint}\`.`,
      },
    };
  }
  if (code === 'root-execution-not-approved' || code === 'host-account-not-approved') {
    return {
      status: 409,
      title: code === 'root-execution-not-approved' ? `${name} needs owner approval` : `${name} can't start`,
      body: { error: code, category: code === 'root-execution-not-approved' ? 'needs-approval' : 'not-grantable', target: app.id, message },
    };
  }
  if (code) {
    const category = typeof e.category === 'string' ? e.category as ErrorCategory : 'conflict';
    return { status: 409, title: `${name} can't start`, body: { error: code, category, target: app.id, message } };
  }
  return { status: 500, title: `${name} could not start`, body: { error: 'start-failed', target: app.id, message } };
}

/** The toast: AuraOS's own item (SYSTEM_CALLER), the reason and the fix. */
export function refusalNotice(r: StartRefusal): { type: 'simple'; title: string; text: string } {
  const fix = r.body.hint && !r.body.message.includes(r.body.hint) ? `\nFix: ${r.body.hint}` : '';
  return { type: 'simple', title: r.title, text: `${r.body.message}${fix}` };
}

export type NotifyRefusal = (notice: ReturnType<typeof refusalNotice>) => Promise<unknown>;

export const liveNotifyRefusal: NotifyRefusal = (notice) => core.getNotificationService().create(
  notice as Parameters<ReturnType<typeof core.getNotificationService>['create']>[0], core.SYSTEM_CALLER,
);

/** Tell the desktop; never fails the answer (the response carries the reason anyway). */
export async function notifyRefusal(r: StartRefusal, notify: NotifyRefusal = liveNotifyRefusal): Promise<void> {
  try { await notify(refusalNotice(r)); } catch (err) {
    console.warn(`[start] could not show the start refusal: ${(err as Error).message}`);
  }
}
