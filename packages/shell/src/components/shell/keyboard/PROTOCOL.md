# Virtual keyboard input protocol

AuraOS owns the keyboard; Activities receive the input. The shell's virtual
keyboard never touches an app's DOM directly. It posts messages, and a small
receiver turns them into events inside the app.

## Shell → app: `aura.key.synthetic`

Posted by `AuraInputManager` (`lib/keyboard/AuraInputManager.ts`) to the
target app's window (or to the shell window itself for shell fields).

```ts
{
  type: 'aura.key.synthetic',
  action: 'keydown' | 'keyup' | 'text',
  key?: string,      // KeyboardEvent.key  ("a", "A", "Enter", "ArrowLeft", " ")
  code?: string,     // KeyboardEvent.code ("KeyA", "Enter"); US physical position
  keyCode?: number,  // legacy keyCode (xterm.js, Guacamole read it)
  text?: string,     // action 'text' only: insert this string
  repeat: boolean,   // held key auto-repeat
  ctrl: boolean, alt: boolean, shift: boolean, meta: boolean,
}
```

A tap is `keydown` on press and `keyup` on release; a held key repeats
`keydown` with `repeat: true`. Sticky modifiers send their own
`keydown`/`keyup` (`Control`, `Alt`, `Shift`, `Meta`) around the keys they
modify, so apps that track modifier keys (Guacamole) stay in sync.

### Receiver

`lib/keyboard/receiverScript.ts` — part of `/_aura/runtime.js` in every app
document when `injectKeyForwarder` is on (the default), and in the shell page
through `KeyboardOverlay.astro`.

- In an app, accepts messages only from the verified Shell at its exact
  origin (`lib/appRuntime.ts`). Apps cannot inject keys into the shell or into
  each other. A nested App Host frame gets its keys from the Shell directly.
- Dispatches `keydown` / `keypress` / `keyup` on the deepest
  `document.activeElement` (through open shadow roots).
- Synthetic events have `isTrusted === false`, so the browser does no editing.
  When the app did not `preventDefault()` the `keydown`, the receiver edits
  plain `<input>`, `<textarea>` and `contenteditable` elements itself:
  inserts text (`beforeinput` → `setRangeText` / `execCommand('insertText')`
  → `input`), Backspace/Delete, caret moves (arrows, Home/End, Shift to
  select), Enter (newline, or implicit form submit), Ctrl+A.
- xterm.js (`.xterm-helper-textarea`) gets only key events: it turns
  `keydown`/`keypress` into terminal data itself.
- On a text target (field, contenteditable, xterm) the receiver cancels the
  `keypress` default after the app's listeners ran: WebKit (Safari, iPad)
  runs Space's default for untrusted events too and scrolled the page by a
  screen. With nothing editable focused the keypress is left alone.

### Limits

- Privileged browser actions don't run from synthetic events: clipboard
  (`Ctrl+C/V/X` copy/paste in plain fields), browser shortcuts, IME.
- `code` is the US physical position, so code-based shortcuts follow US
  positions even when the QWERTZ layout is shown.
- An app that turns off `injectKeyForwarder` has no receiver; it must listen
  for `aura.key.synthetic` itself (same payload).
- OS shortcuts work: a synthetic `keydown` inside an app passes through that
  app's key forwarder, so OS-claimed combos (e.g. `Ctrl+Alt+L`) reach the
  shell dispatcher like real ones.

## App → shell: asking for the keyboard

An app can post to `window.parent`:

```ts
{ type: 'aura.keyboard.open', attach?: boolean, layout?: string }
{ type: 'aura.keyboard.close' }
```

`attach: true` opens the keyboard attached to the sender's own window and
pins input to it. `layout` is one of the built-in ids (`full`, `qwerty`,
`compact`, `navigation`, `shortcuts`, `terminal`, `editor`, `remote`).

## Device keyboard (iPad, iPhone, Android)

On touch screens the device's own on-screen keyboard would come up next to
ours. The shell keeps it away: `lib/keyboard/nativeKeyboardScript.ts` is
installed next to the receiver (every app document and the shell page) and
sets `inputmode="none"` on text fields before they get focus — the one
switch Safari honours. Focus and the caret stay; hardware keyboards still
type. A field's own `inputmode` is kept in `data-aura-inputmode` and
restored when the policy is turned off.

Messages (same trust rule as the receiver: a document only listens to
`window.parent`):

```ts
{ type: 'aura.keyboard.hello' }                           // document → shell, on load
{ type: 'aura.keyboard.policy', suppressNative: boolean } // shell → document: reply + on change
{ type: 'aura.keyboard.field', focused: boolean }         // document → shell, touch screens only
```

Two independent settings, both in the keyboard header and both default on:

- **Device** chip (lit = device keyboard allowed): `suppressNative`, KV
  `os/virtual-keyboard/suppressNative` (`true` = kept away). This is the
  policy above.
- **Auto** chip: `autoOpen`, KV `os/virtual-keyboard/autoOpen`. With it on a
  focused text field on a touch screen opens the virtual keyboard and losing
  focus closes it again (only a keyboard that opened that way), as the device
  keyboard would. Right-click or long-press the dock keyboard button toggles
  it too; a dot on that button shows it is on. Auto off means this keyboard
  only opens when asked — the device keyboard stays suppressed as long as
  Device is off.

Agents set either with `setKeyboardPolicy`.

Not covered: documents without the receiver (apps with `injectKeyForwarder`
off, raw apps) and native surfaces (real native WebViews over a window) —
there the device keyboard still opens, and the shell's existing rule closes
the virtual keyboard when it does.

## Agents (shell MCP UI commands)

- `openKeyboard { layout?, mode?: 'docked'|'floating', dockBehavior?: 'push'|'overlay' }`
- `closeKeyboard`
- `setKeyboardPolicy { suppressNative?: boolean, autoOpen?: boolean }` (at least one)
- `sendKey { key, ctrl?, alt?, shift?, meta? }` or `sendKey { text }`
- snapshot part `keyboard`: open state, mode, layout, `suppressNative`, `autoOpen`, current target.

While an approval or password dialog is open (lib/shellDialog.ts, D17) all of
these except the snapshot are refused with the D105 body `shell-dialog-open`
(409), as is every other UI command that moves focus or injects input, and
the shell page drops `aura.key.synthetic`: only the owner answers the dialog.

## State (OS KV `os/virtual-keyboard/*`)

`mode`, `layout`, `dockBehavior`, `floatRect`, `attachedViewId`, `autoFit`,
`suppressNative`, `autoOpen`,
and an optional user `customLayout` (`{ default: string[], shift?: string[] }`
in simple-keyboard format). The open flag is not stored: the keyboard
starts closed on every load.
