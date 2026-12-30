/**
 * Rename shell (D163), browser side: the behaviour of
 * components/shell/ShellRenameDialog.astro, opened from the user menu's
 * Shell section (lib/userMenuShell.ts). An empty name resets the shell to
 * its default name ("Main", "Shell N"); the name applies to every tab
 * attached to the shell.
 *
 * It is a generic shell dialog (lib/presentation/shellDialog.ts): centred,
 * a labelled modal, only the owner's own keys, Tab stays inside, Enter in
 * the field saves, Esc and the browser's close request cancel. A refusal
 * (`renameShell`) stays in the dialog, under the field.
 */
import { createShellDialog, type ShellDialogController } from './presentation/shellDialog.ts';
import { renameShell } from './shellSessionsClient.ts';
import { shellErrorText } from './shellMenu.ts';

export interface ShellRenameQuestion {
  id: string;
  /** The shell's own name ('' when it has none). */
  name: string;
  /** What it shows without one. */
  fallback: string;
}

/** True when saved; false when cancelled. */
type Answer = boolean;

let dialog: ShellDialogController<ShellRenameQuestion, Answer> | null = null;

function els() {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
  const dlg = $<HTMLDialogElement>('aura-shell-rename');
  const form = $<HTMLFormElement>('aura-shell-rename-form');
  const input = $<HTMLInputElement>('aura-shell-rename-input');
  const hint = $('aura-shell-rename-hint');
  const error = $('aura-shell-rename-error');
  const cancel = $<HTMLButtonElement>('aura-shell-rename-cancel');
  const close = $<HTMLButtonElement>('aura-shell-rename-x');
  const save = $<HTMLButtonElement>('aura-shell-rename-save');
  return dlg && form && input && hint && error && cancel && close && save ? { dlg, form, input, hint, error, cancel, close, save } : null;
}

function wire(): ShellDialogController<ShellRenameQuestion, Answer> | null {
  if (dialog) return dialog;
  const e = els();
  if (!e) return null;
  const showError = (text: string | null) => { e.error.textContent = text ?? ''; e.error.hidden = !text; };
  const d = createShellDialog<ShellRenameQuestion, Answer>({
    id: 'shell-rename',
    dialog: () => e.dlg,
    present: (q) => {
      e.input.value = q.name;
      e.input.placeholder = q.fallback;
      e.hint.textContent = `Applies to every tab attached to this shell. Leave empty to use "${q.fallback}".`;
      e.save.disabled = false;
      showError(null);
    },
    answers: () => [e.cancel, e.save],
    initialFocus: () => { queueMicrotask(() => e.input.select()); return e.input; },
    primary: () => e.form.requestSubmit(),
    cancel: () => false,
  });
  e.cancel.addEventListener('click', () => d.answer(false));
  e.close.addEventListener('click', () => d.answer(false));
  e.form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const q = d.current();
    if (!q || !d.shown() || e.save.disabled) return;
    const name = e.input.value.trim();
    e.save.disabled = true;
    showError(null);
    try {
      await renameShell(q.id, name || null);
      if (d.current() === q) d.answer(true);
    } catch (err) {
      if (d.current() !== q) return;
      e.save.disabled = false;
      showError(shellErrorText(err));
    }
  });
  dialog = d;
  return d;
}

/** Ask for the shell's new name and save it. Resolves true when saved. */
export function askShellRename(q: ShellRenameQuestion): Promise<boolean> {
  const d = wire();
  return d ? d.ask(q) : Promise.resolve(false);
}
