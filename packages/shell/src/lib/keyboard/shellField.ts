/**
 * The shell document's own check of a device-keyboard `field` report against
 * the present (KeyboardOverlay's Auto). It is the injected script's
 * `editable(focused())` (nativeKeyboardScript.ts) in TypeScript; a parity test
 * in test/virtual-keyboard.test.ts keeps the two rules the same.
 */
/**
 * Whether a text field of this document has the focus NOW: the script's own
 * `editable(focused())`, for the shell's document. A `field` message is a
 * report of a moment that has passed by the time it is dispatched; the shell
 * checks its own document's reports against the present before Auto opens the
 * keyboard. An owner dialog's showModal() focuses its first text field for an
 * instant before ownerDialog.ts gives the focus to the dialog itself; the
 * stale "focused" of that instant opened the keyboard, and the "left" after
 * it closed it again 0.3-0.9 s later (WebKit's timers), inside the dialog's
 * 1 s pointer guard and after an early tap there (C15, packet B).
 */
export function shellFieldFocused(doc: Document): boolean {
  let a: Element | null = doc.activeElement;
  while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
  if (!a || (a as HTMLInputElement).disabled || (a as HTMLInputElement).readOnly) return false;
  if ((a as HTMLElement).isContentEditable) return true;
  if (a.tagName === 'TEXTAREA') return true;
  return a.tagName === 'INPUT' && /^(text|search|email|url|tel|password|number|)$/i.test((a as HTMLInputElement).type || '');
}
