/**
 * The shell's virtual keyboard inside an open owner dialog (approvals and
 * passwords): its keys go to the dialog's own handler, never through the
 * `aura.key.synthetic` receiver, which drops every synthetic key while such a
 * dialog is open (D17, lib/shellDialog.ts). The dialog registers the handler
 * (lib/approvals/ownerDialog.ts) and applies the very same guards and key
 * logic as for a key of the owner's hand; the input manager calls it only
 * while its scope is the dialog (lib/keyboard/dialogHost.ts).
 *
 * Only a live user gesture counts (`navigator.userActivation.isActive`: the
 * owner's own tap on a key just now). Nothing driven from outside the owner's
 * hands reaches here while a dialog is open anyway: the UI commands' sendKey
 * and the apps' keyboard messages are refused then (KeyboardOverlay).
 * Module state, no global: only the shell's own modules can reach it.
 */
import type { AuraKeyboardInput } from './AuraInputManager.ts';

type DialogKeyHandler = (input: AuraKeyboardInput) => boolean;
let handler: DialogKeyHandler | null = null;

/** The owner dialog registers its handler (null: none). */
export function setDialogKeyHandler(h: DialogKeyHandler | null): void { handler = h; }

/**
 * Another shell dialog that hosts the keyboard while it is shown
 * (lib/presentation/shellDialog.ts `keyboardHost`): its handler until the
 * returned pop, then the one before it again.
 */
export function pushDialogKeyHandler(h: DialogKeyHandler): () => void {
  const prev = handler;
  handler = h;
  let popped = false;
  return () => {
    if (popped) return;
    popped = true;
    if (handler === h) handler = prev;
  };
}

/** A virtual key for the open dialog: true when the dialog took it. */
export function dialogKey(input: AuraKeyboardInput): boolean {
  if (!handler) return false;
  let live = false;
  try { live = (window.navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation?.isActive === true; } catch { live = false; }
  if (!live) return false;
  try { return handler(input); } catch { return false; }
}
