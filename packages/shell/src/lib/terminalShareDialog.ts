/**
 * The terminal share dialog (D25), browser side: the behaviour of
 * components/shell/TerminalShareDialog.astro, which holds the markup and the
 * styles. A module so DOM tests can run it.
 *
 * The owner decides, in the Shell's own document, whether an app may show an
 * existing Terminal session. The app only asks, with
 * `aura.terminal.share.request`; the app named here comes from its frame,
 * never from the message, and the grant is recorded by /api/terminal/share
 * for this page's owner session.
 *
 * It is a generic shell dialog (lib/presentation/shellDialog.ts, owner
 * 2026-12-23): centred, a labelled modal, only the owner's own keys count
 * (D17), Tab stays inside, the arrows move between CANCEL and SHOW IT, Esc
 * and the browser's close request decline. It opens focused on the dialog
 * itself and has the owner dialog's guards (owner, 2026-12-28): for 3 s after
 * it is shown, and again after an unlock, nothing answers it. While the
 * screen is locked it is hidden (it used to sit above the lock screen in the
 * top layer) and comes back on unlock with the same request.
 */
import { onAuraChannel, replyTo, type AuraChannelEvent } from './auraChannelShell.ts';
import { KEYBOARD_GUARD_MS, POINTER_GUARD_MS } from './approvals/dialogClient.ts';
import { createShellDialog } from './presentation/shellDialog.ts';

interface ShareQuestion { ev: AuraChannelEvent; appId: string; sessionId: string }
interface ShareAnswer { ok: boolean; reason?: string }

function els() {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
  const dlg = $<HTMLDialogElement>('aura-terminal-share');
  const form = $<HTMLFormElement>('aura-terminal-share-form');
  const app = $('aura-terminal-share-app');
  const session = $('aura-terminal-share-session');
  const cancel = $<HTMLButtonElement>('aura-terminal-share-cancel');
  const allow = $<HTMLButtonElement>('aura-terminal-share-allow');
  return dlg && form && app && session && cancel && allow ? { dlg, form, app, session, cancel, allow } : null;
}

async function share(body: Record<string, unknown>): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  try {
    const r = await fetch('/api/terminal/share', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { ok: r.ok, body: await r.json().catch(() => ({})) as Record<string, unknown> };
  } catch {
    return { ok: false, body: {} };
  }
}

function reply(ev: AuraChannelEvent, ok: boolean, reason?: string): void {
  replyTo(ev, {
    type: 'aura.terminal.share.result', requestId: ev.data['requestId'], sessionId: ev.data['sessionId'], ok,
    ...(reason ? { reason } : {}),
  });
}

/** Wire the dialog in this document. Call once. */
export function initTerminalShareDialog(): void {
  const e = els();
  if (!e) return;
  const dialog = createShellDialog<ShareQuestion, ShareAnswer>({
    id: 'terminal-share',
    dialog: () => e.dlg,
    present: (q) => { e.app.textContent = q.appId; e.session.textContent = q.sessionId; },
    controls: () => [e.cancel, e.allow],
    answers: () => [e.cancel, e.allow],
    cancel: () => ({ ok: false, reason: 'declined' }),
    guards: { keyboardMs: KEYBOARD_GUARD_MS, pointerMs: POINTER_GUARD_MS },
  });
  let checking = false;

  onAuraChannel('aura.terminal.share.request', async (ev) => {
    const appId = ev.sender.frame?.appId ?? null;
    const sessionId = ev.data['sessionId'];
    if (!appId || typeof sessionId !== 'string') { reply(ev, false, 'invalid'); return; }
    if (dialog.pending() > 0 || checking) { reply(ev, false, 'busy'); return; }
    // Only an app the owner already granted terminal.embed, for a live session, gets as far as asking.
    checking = true;
    const check = await share({ appId, sessionId, check: true });
    checking = false;
    if (!check.ok || check.body['eligible'] !== true) { reply(ev, false, 'not-eligible'); return; }
    const a = await dialog.ask({ ev, appId, sessionId });
    reply(ev, a.ok, a.reason);
  });
  e.cancel.addEventListener('click', () => { if (!dialog.guarded()) dialog.answer({ ok: false, reason: 'declined' }); });
  e.form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const q = dialog.current();
    if (!q || !dialog.shown() || dialog.guarded()) return;
    const r = await share({ appId: q.appId, sessionId: q.sessionId });
    if (dialog.current() !== q) return;
    dialog.answer(r.ok ? { ok: true } : { ok: false, reason: String(r.body['error'] ?? 'failed') });
  });
}
