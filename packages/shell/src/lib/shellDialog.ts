/**
 * Is a shell dialog the owner answers open? That means an approval or a
 * password dialog: the owner dialog (components/shell/OwnerPasswordDialog.astro).
 *
 * D17: the requester never approves. While such a dialog is open, the only
 * input it may get is the owner's own. So nothing driven from outside the
 * owner's hands may move focus or inject keys:
 *   - the shell MCP's UI commands (`/api/os/ui/command`, lib/uiCommands.ts):
 *     only the read-only ones below still run; every other one, `sendKey`
 *     included, is refused with a D105 body (`shell-dialog-open`);
 *   - the shell page's synthetic-key receiver (lib/keyboard/receiverScript.ts)
 *     drops `aura.key.synthetic`;
 *   - an app's `aura.keyboard.open` / `aura.keyboard.close` are ignored
 *     (KeyboardOverlay);
 *   - the dialog itself acts on Tab, Enter, Space, Esc and the arrows only for
 *     `isTrusted` events (lib/approvals/ownerDialog.ts).
 *
 * A dialog that hosts the shell's own virtual keyboard opts in with
 * `data-aura-keyboard-host` (feature/dialog-vkbd) and counts the same way.
 *
 * Which surfaces count is the presentation arbiter's answer
 * (lib/presentation/arbiter.ts): the owner-only ones, class `security` by
 * default (owner, 2026-12-23). The selector stays for the inline receiver
 * script, which cannot import: it also matches the arbiter's page mark.
 */
import type { AuraErrorBody } from '@aura/core';
import { OWNER_ONLY_ATTR, ownerOnlyElement } from './presentation/arbiter.ts';

/** The dialogs themselves, open. */
const DIALOG_SELECTOR = 'dialog#aura-owner-password[open], dialog[data-aura-keyboard-host][open]';

/** Every open dialog that counts. A CSS selector, because the receiver script (an inline string) uses it too. */
export const SHELL_DIALOG_SELECTOR = `${DIALOG_SELECTOR}, html[${OWNER_ONLY_ATTR}]`;

/** The open approval or password dialog, or null. */
export function openShellDialog(doc: Document = document): HTMLDialogElement | null {
  const el = doc === document ? ownerOnlyElement() : null;
  if (el) return el as HTMLDialogElement;
  return doc.querySelector<HTMLDialogElement>(DIALOG_SELECTOR);
}

// @security-control inv.approval-integrity (D17: no UI command answers the owner's dialog)
/** UI commands that only read and still run while the dialog is open. `lockScreen` hides the dialog; it answers nothing. */
export const UI_COMMANDS_DURING_DIALOG: ReadonlySet<string> = new Set(['snapshot', 'clock', 'getViewportInfo', 'lockScreen']);

export const SHELL_DIALOG_OPEN = 'shell-dialog-open';

/** The D105 body of a UI command refused while the dialog is open. */
export function shellDialogRefusal(action: string): AuraErrorBody {
  return {
    error: SHELL_DIALOG_OPEN,
    message: `"${action}" refused: an approval or password dialog is open in the shell, and only the owner answers it (D17). Nothing was done.`,
    category: 'conflict',
    hint: 'wait until the owner has answered the dialog in the shell, then send the command again.',
  };
}

/** Thrown by a UI command handler while the dialog is open; lib/uiCommands.ts answers with its body. */
export class ShellDialogOpenError extends Error {
  readonly body: AuraErrorBody;
  constructor(action: string) {
    const body = shellDialogRefusal(action);
    super(body.message);
    this.name = 'ShellDialogOpenError';
    this.body = body;
  }
}

/** Throw ShellDialogOpenError when the dialog is open. */
export function refuseDuringShellDialog(action: string, doc: Document = document): void {
  if (openShellDialog(doc)) throw new ShellDialogOpenError(action);
}
