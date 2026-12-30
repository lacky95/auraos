/**
 * The user menu's Shell section (D163): the tab's shell (name, mode, attached
 * tabs, Rename), then one row per mode. Opening a mode row shows its choices;
 * the tab's mode only changes when a shell is picked or created there. New
 * Session is reserved ("Coming later"). What the section shows is
 * lib/shellMenu.ts; the calls are lib/shellSessionsClient.ts.
 *
 *   Mirrored     every shell, Main included; a pick attaches this tab
 *                (`switchTo(id, 'mirrored')`, another shell loads its page)
 *   Independent  "New independent shell" with an optional name
 *                (`createIndependent`), or another shell
 *                (`switchTo(id, 'independent')`)
 *   delete       shells other than Main and the tab's own, after an inline
 *                confirm (`deleteShell`: windows move to Main, nothing stops)
 *   rename       the shell dialog (lib/shellRenameDialog.ts)
 *
 * The list is fetched on every open and again on `shell:sessionsChanged` of
 * this user while the menu is open. A refusal is shown in the section, never
 * swallowed. A notice (the tab fell back to Main at boot, `shellNotice()`)
 * shows as a line in the section and a dot on the user button until the menu
 * has been opened once; the shell has no browser-side toast (notifications
 * are server records).
 */
import {
  SHELL_CHANGE_EVENT, SHELL_NOTICE_EVENT, createIndependent, currentShell, deleteShell, listShells, shellNotice, switchTo,
  type ShellNotice, type ShellSessionMode, type ShellSummary,
} from './shellSessionsClient.ts';
import {
  MAX_SHELLS, MAX_SHELL_NAME, SHELL_MODES, atShellLimit, attachedTabs, canDeleteShell, deleteConfirmText, effectiveMode,
  fallbackShellName, modeLine, noticeText, shellDisplayName, shellErrorText, tabsLabel,
} from './shellMenu.ts';
import { askShellRename } from './shellRenameDialog.ts';
import { esc } from './iconTemplate.ts';

export interface ShellMenuSectionOptions {
  /** The section element (`[data-um-shell]`). */
  root: HTMLElement;
  /** The user menu's trigger: carries the notice dot. */
  button: HTMLElement;
  /** Inline SVG of a Lucide icon (the bar's icon template). */
  icon: (name: string) => string;
  /** Is the user menu open? */
  isOpen: () => boolean;
  /** Open the user menu again (after a rename). */
  openMenu: () => void;
  closeMenus: () => void;
  /** Re-anchor the open menu after its height changed. */
  placeMenu: () => void;
  subscribe: (pattern: string, handler: (ev: { type: string; [k: string]: unknown }) => void) => unknown;
}

export interface ShellMenuSection {
  /** The menu opens: collapse, render, fetch the list. */
  onOpen(): void;
  /** The menu closed: a notice that was seen goes. */
  onClose(): void;
}

export function installShellMenuSection(o: ShellMenuSectionOptions): ShellMenuSection {
  const { root, icon } = o;
  let shells: ShellSummary[] | null = null;
  let expanded: ShellSessionMode | null = null; // the open mode row
  let confirm: string | null = null;            // shell id awaiting delete confirmation
  let creating = false;                         // the new shell's name field is open
  let draft = '';                               // what is typed there (kept across renders)
  let busy = false;                             // a create or delete is running
  let error: string | null = null;              // the last refusal, shown inline
  let notice: ShellNotice | null = shellNotice();
  let noticeShown = false;
  let fetchSeq = 0;

  const markButton = () => o.button.toggleAttribute('data-shell-notice', !!notice);
  markButton();
  window.addEventListener(SHELL_NOTICE_EVENT, (ev) => {
    notice = (ev as CustomEvent<ShellNotice>).detail ?? shellNotice();
    noticeShown = false;
    markButton();
    if (o.isOpen()) render();
  });
  window.addEventListener(SHELL_CHANGE_EVENT, () => { if (o.isOpen()) render(); });
  o.subscribe('shell:sessionsChanged', (ev) => {
    const own = currentShell().userId;
    if (own && typeof ev['userId'] === 'string' && ev['userId'] !== own) return;
    if (o.isOpen()) void refresh();
    else shells = null;
  });

  async function refresh(): Promise<void> {
    const seq = ++fetchSeq;
    try {
      const list = await listShells();
      if (seq !== fetchSeq) return;
      shells = list;
      if (confirm && !list.some((s) => s.id === confirm)) confirm = null;
    } catch (err) {
      if (seq !== fetchSeq) return;
      error = shellErrorText(err);
    }
    if (o.isOpen()) render();
  }

  const list = (): ShellSummary[] => shells ?? [];
  const nameOf = (sh: Pick<ShellSummary, 'id' | 'name'>) => shellDisplayName(sh, list());

  function row(sh: ShellSummary, mode: ShellSessionMode, currentId: string): string {
    const isCurrent = sh.id === currentId;
    const name = esc(nameOf(sh));
    const meta = isCurrent ? '<span class="tb-menu-tag">This tab</span>' : `<span class="sh-meta">${tabsLabel(sh.attachedClients)}</span>`;
    const del = canDeleteShell(sh.id, currentId)
      ? `<button type="button" class="tb-btn sh-icon-btn sh-del" data-sh-del="${esc(sh.id)}" aria-expanded="${confirm === sh.id}" title="Delete shell" aria-label="Delete shell ${name}"${busy ? ' disabled' : ''}>${icon('trash-2')}</button>`
      : '<span class="sh-icon-spacer"></span>';
    const html = `<div class="sh-row">
        <button type="button" class="sh-pick" data-sh-pick="${esc(sh.id)}" data-sh-as="${mode}"${isCurrent || busy ? ' disabled' : ''}${isCurrent ? ' aria-current="true"' : ''} title="${isCurrent ? 'This tab is attached here' : 'Attach this tab'}">
          <span class="sh-check">${isCurrent ? icon('check') : ''}</span><span class="sh-name">${name}</span>${meta}
        </button>${del}
      </div>`;
    if (confirm !== sh.id) return html;
    const t = deleteConfirmText(nameOf(sh), sh.attachedClients);
    return `${html}<div class="sh-confirm" role="alertdialog" aria-label="Delete shell">
        <p><b>${esc(t.question)}</b>${esc(t.detail)}</p>
        <div class="sh-confirm-actions">
          <button type="button" class="sh-btn sh-btn-outline" data-sh="del-no">CANCEL</button>
          <button type="button" class="sh-btn sh-btn-abort" data-sh="del-yes"${busy ? ' disabled' : ''}>DELETE</button>
        </div>
      </div>`;
  }

  function panel(mode: ShellSessionMode, currentId: string): string {
    if (!shells) return '<div class="sh-panel"><div class="sh-empty">Loading shells...</div></div>';
    if (mode === 'mirrored') {
      return `<div class="sh-panel"><div class="sh-sub">Attach this tab to</div>${shells.map((sh) => row(sh, mode, currentId)).join('')}</div>`;
    }
    const full = atShellLimit(shells.length);
    const create = creating
      ? `<div class="sh-create">
          <input data-sh-new-name class="tb-input sh-input" type="text" maxlength="${MAX_SHELL_NAME}" autocomplete="off" value="${esc(draft)}" placeholder="Name (optional)" aria-label="Name of the new shell (optional)"${busy ? ' disabled' : ''} />
          <button type="button" class="tb-btn tb-ok sh-icon-btn" data-sh="create-ok" title="Create and attach (Enter)" aria-label="Create"${busy ? ' disabled' : ''}>${icon('check')}</button>
          <button type="button" class="tb-btn sh-icon-btn" data-sh="create-no" title="Cancel (Esc)" aria-label="Cancel">${icon('x')}</button>
        </div>`
      : `<button type="button" class="sh-new" data-sh="create"${full || busy ? ' disabled' : ''}>${icon('plus')}<span>New independent shell</span>${full ? `<span class="tb-menu-tag">${MAX_SHELLS} max</span>` : ''}</button>`;
    const others = shells.filter((sh) => sh.id !== currentId);
    const rows = others.length ? others.map((sh) => row(sh, mode, currentId)).join('') : '<div class="sh-empty">No other shells yet.</div>';
    return `<div class="sh-panel">${create}<div class="sh-sub">Or pick another shell</div>${rows}</div>`;
  }

  /** Which control had the focus, so a re-render can give it back (keyboard use). */
  function focusKey(): string | null {
    const at = document.activeElement as HTMLElement | null;
    if (!at || !root.contains(at)) return null;
    for (const k of ['shMode', 'shPick', 'shDel', 'sh']) {
      const v = at.dataset[k];
      if (v) return `[data-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}="${CSS.escape(v)}"]`;
    }
    return null;
  }

  function render(): void {
    const refocus = focusKey();
    const tab = currentShell();
    const cur = shells?.find((s) => s.id === tab.id);
    const attached = attachedTabs(cur?.attachedClients);
    const shownMode = effectiveMode(tab.mode, attached);
    const name = cur ? nameOf(cur) : fallbackShellName(tab.id, list());
    const noticeLine = notice ? noticeText(notice) : null;
    if (noticeLine) noticeShown = true;
    root.innerHTML = `<div class="um-sec-head">Shell</div>
      ${noticeLine ? `<div class="sh-notice" role="status"><span>${esc(noticeLine)}</span><button type="button" class="tb-btn sh-icon-btn" data-sh="notice-x" title="Dismiss" aria-label="Dismiss">${icon('x')}</button></div>` : ''}
      ${error ? `<div class="sh-error" role="alert"><span>${esc(error)}</span><button type="button" class="tb-btn sh-icon-btn" data-sh="error-x" title="Dismiss" aria-label="Dismiss">${icon('x')}</button></div>` : ''}
      <div class="sh-current">
        <span class="sh-current-text"><b>${esc(name)}</b><span class="sh-current-meta">${esc(modeLine(tab.mode, cur?.attachedClients))}</span></span>
        <button type="button" class="tb-btn sh-icon-btn" data-sh="rename" title="Rename shell" aria-label="Rename shell">${icon('pencil')}</button>
      </div>
      ${SHELL_MODES.map((m) => {
        const isNew = m.id === 'new';
        const open = expanded === m.id;
        return `<button type="button" class="sh-mode" data-sh-mode="${m.id}" data-current="${shownMode === m.id}"${isNew ? ' disabled' : ` aria-expanded="${open}"`}>
            <span class="sh-dot" aria-hidden="true"></span>
            <span class="sh-mode-text"><span class="sh-mode-label">${m.label}</span><span class="sh-mode-desc">${m.desc}</span></span>
            ${isNew ? '<span class="tb-menu-tag">Coming later</span>' : `<span class="tb-menu-chev">${icon('chevron-right')}</span>`}
          </button>${open ? panel(m.id, tab.id) : ''}`;
      }).join('')}`;
    const field = root.querySelector<HTMLInputElement>('[data-sh-new-name]');
    if (field && !busy) field.focus();
    else if (refocus) root.querySelector<HTMLElement>(refocus)?.focus();
    o.placeMenu();
  }

  async function create(): Promise<void> {
    if (busy) return;
    const name = draft.trim();
    busy = true;
    error = null;
    render();
    try {
      // Creates the shell and loads its page in this tab.
      await createIndependent(name || undefined);
    } catch (err) {
      busy = false;
      error = shellErrorText(err);
      render();
    }
  }

  async function remove(id: string): Promise<void> {
    if (busy) return;
    busy = true;
    error = null;
    render();
    try {
      await deleteShell(id);
      // Render from the answer; the list GET reconciles.
      shells = list().filter((s) => s.id !== id);
      confirm = null;
      busy = false;
      render();
      void refresh();
    } catch (err) {
      busy = false;
      error = shellErrorText(err);
      render();
    }
  }

  function pick(id: string, mode: ShellSessionMode): void {
    try {
      switchTo(id, mode);
    } catch (err) {
      error = shellErrorText(err);
      render();
    }
  }

  async function rename(): Promise<void> {
    const tab = currentShell();
    const cur = shells?.find((s) => s.id === tab.id);
    o.closeMenus();
    const saved = await askShellRename({ id: tab.id, name: cur?.name ?? '', fallback: fallbackShellName(tab.id, list()) });
    if (saved) o.openMenu();
  }

  root.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const mode = t.closest<HTMLElement>('[data-sh-mode]');
    if (mode) {
      const m = mode.dataset['shMode'] as ShellSessionMode;
      expanded = expanded === m ? null : m;
      confirm = null;
      creating = false;
      render();
      return;
    }
    const p = t.closest<HTMLElement>('[data-sh-pick]');
    if (p) { pick(p.dataset['shPick']!, p.dataset['shAs'] as ShellSessionMode); return; }
    const del = t.closest<HTMLElement>('[data-sh-del]');
    if (del) {
      const id = del.dataset['shDel']!;
      confirm = confirm === id ? null : id;
      render();
      return;
    }
    const action = t.closest<HTMLElement>('[data-sh]')?.dataset['sh'];
    if (action === 'rename') void rename();
    else if (action === 'del-yes' && confirm) void remove(confirm);
    else if (action === 'del-no') { confirm = null; render(); }
    else if (action === 'create') { creating = true; draft = ''; confirm = null; render(); }
    else if (action === 'create-ok') void create();
    else if (action === 'create-no') { creating = false; render(); }
    else if (action === 'error-x') { error = null; render(); }
    else if (action === 'notice-x') { notice = null; markButton(); render(); }
  });
  // The name field: Enter creates; Esc only closes the field (topBarMenus
  // leaves Esc in a menu's text field to the field).
  root.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement;
    if (t.hasAttribute('data-sh-new-name')) draft = t.value;
  });
  root.addEventListener('keydown', (e) => {
    if (!(e.target as HTMLElement).hasAttribute('data-sh-new-name')) return;
    if (e.key === 'Enter') { e.preventDefault(); void create(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); creating = false; render(); }
  });

  return {
    onOpen() {
      expanded = null;
      confirm = null;
      creating = false;
      error = null;
      render();
      void refresh();
    },
    onClose() {
      if (noticeShown) { notice = null; noticeShown = false; markButton(); }
    },
  };
}
