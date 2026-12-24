/**
 * The launcher's app wizard, browser side: the behaviour of
 * components/shell/NewAppWizard.astro, which holds the markup and the
 * styles. "Clone app…" in an app's menu opens it (lib/launcherPanel.ts).
 *
 * The steps follow `aura dev clone`: Start (the source, copy its data or
 * not), Identity (display name, package name, launch icon, description, with
 * live checks and a tile and dock preview), Install (scope) and Review (the
 * same command for a Terminal, "Open after creating"). The rail jumps back to
 * any step seen; moving forward checks every step on the way.
 *
 * It is a generic shell dialog (lib/presentation/shellDialog.ts): one
 * question at a time, hidden behind the lock screen, only the owner's own
 * keys, Tab kept inside, the arrows over Cancel / Back / Next, Enter in a
 * field is Next. Esc, the close button and the browser's close request
 * cancel, but first ask inside the dialog when something was typed; while a
 * create runs they wait. The on-screen keyboard reaches the fields
 * (`keyboardHost`).
 *
 * Creating checks with the server first (`dryRun`), then creates; a refusal
 * keeps the dialog open on the step it is about. The launcher and the dock
 * pick the new app up from `app:installed` (lib/appCatalog.ts).
 */
import { createShellDialog, type ShellDialogController } from './presentation/shellDialog.ts';
import { catalogApp, getCatalog } from './appCatalog.ts';
import { getAppsSnapshot } from './appsSnapshot.ts';
import { esc, iconSet } from './iconTemplate.ts';
import { lastPointerKind } from './pointerKind.ts';
import {
  DESC_MAX, cleanDescription, cloneBody, cloneCommand, glyphFor, iconProblem, idProblem, nameProblem, suggestId,
  type CloneChoice, type KnownApps,
} from './newAppWizardModel.ts';

export type WizardQuestion = { mode: 'clone'; sourceAppId: string };
export type WizardResult = { created: string } | 'cancelled';

type StepId = 'start' | 'identity' | 'install' | 'review';
type Scope = 'user' | 'global';
const STEP_TITLES: Record<StepId, string> = { start: 'Start', identity: 'Identity', install: 'Install', review: 'Review' };

interface Card { v: string; label: string; icon: string; desc: string }
const SCOPES: Card[] = [
  { v: 'user', label: 'User', icon: 'user', desc: 'Private to you, in your user data. The usual choice.' },
  { v: 'global', label: 'Global', icon: 'globe', desc: 'Shared with every user on this machine.' },
];

interface RouteReply { ok: boolean; status: number; body: Record<string, unknown> }

async function post(url: string, body: unknown): Promise<RouteReply> {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({})) as Record<string, unknown>;
    return { ok: r.ok && data['ok'] !== false, status: r.status, body: data };
  } catch (err) {
    return { ok: false, status: 0, body: { error: 'network', message: `The shell did not answer (${(err as Error).message}).` } };
  }
}

/** The server's words for a refusal: its message, else its error code. */
function refusal(r: RouteReply): string {
  const m = r.body['message'];
  if (typeof m === 'string' && m) return m;
  const e = r.body['error'];
  return typeof e === 'string' && e ? `Refused: ${e}` : `Refused (HTTP ${r.status}).`;
}

function els() {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
  const dlg = $<HTMLDialogElement>('new-app-wizard');
  if (!dlg) return null;
  const q = <T extends HTMLElement>(sel: string) => dlg.querySelector<T>(sel)!;
  return {
    dlg,
    title: q('[data-lw-title]'),
    progress: q('[data-lw-progress]'),
    close: q<HTMLButtonElement>('[data-lw-close]'),
    split: q('[data-lw-split]'),
    rail: q('[data-lw-rail]'),
    pane: q('[data-lw-pane]'),
    cloneSrc: q('[data-lw-clone-src]'),
    withData: $<HTMLInputElement>('lw-with-data')!,
    name: $<HTMLInputElement>('lw-name')!,
    id: $<HTMLInputElement>('lw-id')!,
    idState: q('[data-lw-id-state]'),
    icon: $<HTMLInputElement>('lw-icon')!,
    desc: $<HTMLTextAreaElement>('lw-desc')!,
    descCount: q('[data-lw-desc-count]'),
    prevGlyph: q('[data-lw-prev-glyph]'),
    prevName: q('[data-lw-prev-name]'),
    prevId: q('[data-lw-prev-id]'),
    prevDockGlyph: q('[data-lw-prev-dglyph]'),
    prevDockName: q('[data-lw-prev-dname]'),
    scope: q('[data-lw-scope]'),
    review: q('[data-lw-review]'),
    cli: q('[data-lw-cli]'),
    cliCopy: q<HTMLButtonElement>('[data-lw-cli-copy]'),
    openAfter: $<HTMLInputElement>('lw-open-after')!,
    openRow: q('[data-lw-open-row]'),
    status: q('[data-lw-status]'),
    statusText: q('[data-lw-status-text]'),
    done: q('[data-lw-done]'),
    error: q('[data-lw-error]'),
    confirm: q('[data-lw-confirm]'),
    confirmText: q('[data-lw-confirm-text]'),
    keep: q<HTMLButtonElement>('[data-lw-keep]'),
    discard: q<HTMLButtonElement>('[data-lw-discard]'),
    foot: q('[data-lw-foot]'),
    cancel: q<HTMLButtonElement>('[data-lw-cancel]'),
    back: q<HTMLButtonElement>('[data-lw-back]'),
    next: q<HTMLButtonElement>('[data-lw-next]'),
    create: q<HTMLButtonElement>('[data-lw-create]'),
    finish: q<HTMLButtonElement>('[data-lw-finish]'),
  };
}
type Els = NonNullable<ReturnType<typeof els>>;

let dialog: ShellDialogController<WizardQuestion, WizardResult> | null = null;

/** Open the wizard (queued behind another shell dialog). Without its markup: 'cancelled'. */
export function openAppWizard(q: WizardQuestion): Promise<WizardResult> {
  return dialog ? dialog.ask(q) : Promise.resolve('cancelled');
}

/** Wire the dialog in this document. Call once. */
export function initAppWizard(): void {
  const found = els();
  if (!found || dialog) return;
  const e: Els = found;
  const icon = iconSet('lw-icons');

  // ── state of the open question ───────────────────────────────────────
  const w = {
    q: null as WizardQuestion | null,
    step: 0,
    seen: 0,
    idTouched: false,
    iconTouched: false,
    dirty: false,
    scope: 'user' as Scope,
    phase: 'edit' as 'edit' | 'busy' | 'done',
    created: '',
    known: { ids: new Set<string>(), names: new Set<string>() } as KnownApps,
  };
  const steps = (): StepId[] => ['start', 'identity', 'install', 'review'];
  const cur = (): StepId => steps()[w.step]!;
  const source = () => (w.q ? catalogApp(w.q.sourceAppId) : undefined);

  /** Every installed app: the catalog now (UI apps), the full list (services too) when it arrives. */
  function loadKnown(): void {
    const fill = (list: ReadonlyArray<{ id?: unknown; name?: unknown }>) => {
      const ids = new Set(w.known.ids);
      const names = new Set(w.known.names);
      for (const a of list) {
        if (typeof a.id === 'string') ids.add(a.id);
        if (typeof a.name === 'string') names.add(a.name.toLowerCase());
      }
      w.known = { ids, names };
    };
    w.known = { ids: new Set(), names: new Set() };
    fill(getCatalog());
    void getAppsSnapshot().then((list) => {
      fill(list.map((a) => a.manifest ?? {}));
      if (w.q && w.phase === 'edit') renderIdentity();
    }).catch(() => { /* the catalog and the server's own check remain */ });
  }

  const descValue = () => cleanDescription(e.desc.value);
  function choice(): CloneChoice {
    return {
      sourceAppId: w.q!.sourceAppId, appId: e.id.value.trim(), name: e.name.value.trim(), icon: e.icon.value.trim(),
      description: descValue(), scope: w.scope, withData: e.withData.checked,
    };
  }

  function problem(step: StepId): string {
    if (step !== 'identity') return '';
    return nameProblem(e.name.value, w.known) || idProblem(e.id.value.trim(), w.known) || iconProblem(e.icon.value);
  }

  // ── rendering ────────────────────────────────────────────────────────
  const cards = (items: Card[], value: string, group: string) =>
    items.map((o) => `<button type="button" class="lw-card" role="radio" aria-checked="${o.v === value}" tabindex="${o.v === value ? 0 : -1}" data-lw-group="${group}" data-v="${esc(o.v)}">${icon(o.icon)}<span class="lw-card-name">${esc(o.label)}</span><span class="lw-card-desc">${esc(o.desc)}</span></button>`).join('');

  function railNote(step: StepId): string {
    if (step === 'start') return `Clone of ${source()?.name ?? w.q?.sourceAppId ?? ''}`;
    if (step === 'identity') return e.name.value.trim() || 'Name, package, icon';
    if (step === 'install') return w.scope === 'user' ? 'User scope' : 'Global scope';
    return 'Check and create';
  }

  function render(): void {
    const list = steps();
    const step = cur();
    e.rail.innerHTML = list.map((s, i) => {
      const state = w.phase === 'done' ? 'done' : i === w.step ? 'current' : i <= w.seen ? 'done' : 'todo';
      return `<button type="button" class="lw-step" data-lw-step="${i}" data-state="${state}"${state === 'todo' || w.phase !== 'edit' ? ' disabled' : ''}${state === 'current' ? ' aria-current="step"' : ''}>`
        + `<span class="lw-step-n">${state === 'done' && (i < w.step || w.phase === 'done') ? icon('check') : i + 1}</span>`
        + `<span class="lw-step-text"><span class="lw-step-title">${STEP_TITLES[s]}</span><span class="lw-step-note">${esc(railNote(s))}</span></span></button>`;
    }).join('');
    e.progress.textContent = w.phase === 'done' ? 'DONE' : `STEP ${w.step + 1} / ${list.length}`;
    for (const page of e.pane.querySelectorAll<HTMLElement>('[data-lw-page]')) page.hidden = w.phase === 'done' || page.dataset['lwPage'] !== step;
    e.done.hidden = w.phase !== 'done';

    const src = source();
    e.cloneSrc.innerHTML = `<span class="lo-app-initial">${esc(src?.glyph ?? '?')}</span>`
      + `<span class="lw-clone-text"><b>${esc(src?.name ?? w.q?.sourceAppId ?? '')}</b><span>${esc(w.q?.sourceAppId ?? '')}</span></span>`
      + `<span class="lw-hint">The clone gets its own package name and is an independent app. ${e.withData.checked ? "The source's app data is copied too." : 'It starts with empty app data.'}</span>`;
    e.scope.innerHTML = cards(SCOPES, w.scope, 'scope');
    renderIdentity();

    if (step === 'review') {
      const c = choice();
      const row = (k: string, v: string) => `<dt>${k}</dt><dd>${v}</dd>`;
      e.review.innerHTML = [
        row('Name', `<span class="lw-glyph">${esc(c.icon)}</span>${esc(c.name)}`),
        row('Package', esc(c.appId)),
        row('Description', c.description ? esc(c.description) : `<i>The source's${src?.description ? `: ${esc(src.description)}` : ''}</i>`),
        row('Start', esc(`Clone of ${c.sourceAppId}`)),
        row('App data', c.withData ? 'Copied from the source' : 'Empty'),
        row('Scope', c.scope),
      ].join('');
      e.cli.textContent = cloneCommand(c);
    }
    const last = w.step === list.length - 1;
    const busy = w.phase === 'busy';
    e.back.hidden = w.step === 0 || w.phase === 'done';
    e.next.hidden = last || w.phase === 'done';
    e.create.hidden = !last || w.phase === 'done';
    e.cancel.hidden = w.phase === 'done';
    e.finish.hidden = w.phase !== 'done';
    for (const b of [e.back, e.next, e.create, e.cancel, e.close]) b.disabled = busy;
    e.split.toggleAttribute('inert', busy);
    e.status.hidden = !busy;
    e.dlg.toggleAttribute('data-busy', busy);
  }

  /** Identity: the live package check and the tile and dock preview. */
  function renderIdentity(): void {
    const id = e.id.value.trim();
    const p = id ? idProblem(id, w.known) : '';
    e.idState.dataset['ok'] = id ? String(!p) : '';
    e.idState.innerHTML = id ? icon(p ? 'x' : 'check') : '';
    e.idState.title = id ? (p || 'Available') : '';
    e.id.setAttribute('aria-invalid', String(!!p));
    const name = e.name.value.trim() || 'App name';
    const glyph = e.icon.value.trim() || glyphFor(name);
    e.prevGlyph.textContent = glyph;
    e.prevDockGlyph.textContent = glyph;
    e.prevName.textContent = name;
    e.prevDockName.textContent = name;
    e.prevId.textContent = id || 'local.app';
    e.descCount.textContent = `${e.desc.value.length} / ${DESC_MAX}`;
    const note = e.rail.querySelector<HTMLElement>(`[data-lw-step="${steps().indexOf('identity')}"] .lw-step-note`);
    if (note) note.textContent = railNote('identity');
  }

  const showError = (msg: string) => { e.error.textContent = msg; };

  /** Focus into the current step. A finger gets the step itself: a field would pop the on-screen keyboard. */
  function focusStep(): void {
    const page = e.pane.querySelector<HTMLElement>(`[data-lw-page="${cur()}"]`);
    if (!page) return;
    const s = cur();
    const target = s === 'identity' ? (lastPointerKind() === 'touch' ? page : e.name)
      : s === 'start' ? e.next
      : s === 'review' ? e.create
      : page.querySelector<HTMLElement>('[aria-checked="true"]') ?? page;
    target.focus({ preventScroll: true });
    if (target === e.name) e.name.select();
    e.pane.scrollTop = 0;
  }

  function goStep(i: number): void {
    // Moving forward checks every step on the way.
    for (let s = w.step; s < i; s++) {
      const p = problem(steps()[s]!);
      if (p) { w.step = s; render(); showError(p); focusStep(); return; }
    }
    w.step = Math.max(0, Math.min(i, steps().length - 1));
    w.seen = Math.max(w.seen, w.step);
    showError('');
    render();
    focusStep();
  }
  const next = () => { if (w.phase === 'edit') { if (cur() === 'review') void create(); else goStep(w.step + 1); } };

  // ── create ───────────────────────────────────────────────────────────
  /** Which step a refused field belongs to. */
  function stepOfField(field: unknown): StepId | null {
    if (field === 'targetAppId' || field === 'appId' || field === 'name' || field === 'icon' || field === 'description') return 'identity';
    if (field === 'scope') return 'install';
    return null;
  }
  function failed(r: RouteReply): void {
    w.phase = 'edit';
    const code = r.body['error'];
    const at = stepOfField(r.body['field']) ?? (code === 'exists' || code === 'invalid-icon' || code === 'invalid-app-id' ? 'identity' : code === 'scope-immutable' || code === 'unknown-scope' ? 'install' : null);
    if (at) w.step = steps().indexOf(at);
    render();
    showError(refusal(r));
    focusStep();
  }

  async function create(): Promise<void> {
    for (let s = 0; s < steps().length; s++) {
      const p = problem(steps()[s]!);
      if (p) { w.step = s; render(); showError(p); focusStep(); return; }
    }
    const q = w.q!;
    const c = choice();
    w.phase = 'busy';
    showError('');
    e.statusText.textContent = 'Checking with the server…';
    render();
    e.status.focus({ preventScroll: true });
    const check = await post('/api/admin/clone-app', cloneBody(c, true));
    if (w.q !== q) return;
    if (!check.ok) { failed(check); return; }
    e.statusText.textContent = `Copying ${source()?.name ?? c.sourceAppId}…`;
    const r = await post('/api/admin/clone-app', cloneBody(c, false));
    if (w.q !== q) return;
    if (!r.ok) { failed(r); return; }
    succeeded(c.appId, c.name, r.body);
  }

  /** Created. Without anything to tell, the dialog closes; else it says what the server noted. */
  function succeeded(appId: string, name: string, body: Record<string, unknown>): void {
    w.created = appId;
    const notes = Array.isArray(body['warnings']) ? body['warnings'].filter((x): x is string => typeof x === 'string') : [];
    if (!notes.length) { finish(); return; }
    w.phase = 'done';
    const dest = typeof body['dest'] === 'string' ? body['dest'] : '';
    e.done.innerHTML = `<p class="lw-done-title">${icon('check')}<span>${esc(name)} was created</span></p>`
      + (dest ? `<p class="lw-hint">In <code>${esc(dest)}</code></p>` : '')
      + `<div class="lw-sec"><span class="lw-sec-bar"></span><h4>Notes from the server</h4><span class="lw-sec-rule"></span></div>`
      + `<ul class="lw-notes">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>`;
    e.finish.textContent = e.openAfter.checked && !e.openRow.hidden ? 'Open app' : 'Done';
    render();
    e.finish.focus({ preventScroll: true });
  }

  function finish(): void {
    const id = w.created;
    const open = e.openAfter.checked && !e.openRow.hidden;
    dialog!.answer({ created: id });
    if (!open) return;
    const win = window as unknown as { auraLaunchApp?: (id: string) => void; auraCloseLauncher?: () => void };
    if (typeof win.auraLaunchApp === 'function') { win.auraLaunchApp(id); win.auraCloseLauncher?.(); }
  }

  // ── cancel, with the inline discard question ─────────────────────────
  const confirming = () => !e.confirm.hidden;
  function setConfirm(on: boolean): void {
    e.confirm.hidden = !on;
    e.split.toggleAttribute('inert', on || w.phase === 'busy');
    e.foot.toggleAttribute('inert', on);
    e.dlg.querySelector<HTMLElement>('[data-lw-head]')?.toggleAttribute('inert', on);
    (on ? e.keep : e.next.hidden ? e.create : e.next).focus({ preventScroll: true });
  }
  /**
   * Esc, Cancel, the close button, the browser's close request: true when it
   * was held here (a create runs, or the discard question comes up or goes).
   */
  function holdCancel(): boolean {
    if (w.phase === 'busy') return true;
    if (confirming()) { setConfirm(false); return true; }
    if (w.phase === 'edit' && w.dirty) {
      e.confirmText.textContent = 'Discard this clone? What you entered is lost.';
      setConfirm(true);
      return true;
    }
    return false;
  }
  const cancelAnswer = (): WizardResult => (w.created ? { created: w.created } : 'cancelled');
  function requestCancel(): void { if (!holdCancel()) dialog!.answer(cancelAnswer()); }

  // Before the controller's own listeners (it wires them on the first ask):
  // the same target and phase, so these run first and may hold the key.
  window.addEventListener('keydown', (ev) => {
    if (!e.dlg.open || !dialog?.shown() || !ev.isTrusted || ev.isComposing) return;
    if ((ev.key === 'Escape' || ev.key === 'Esc') && holdCancel()) { ev.preventDefault(); ev.stopImmediatePropagation(); }
  }, { capture: true });
  e.dlg.addEventListener('cancel', (ev) => {
    if (holdCancel()) { ev.preventDefault(); ev.stopImmediatePropagation(); }
  });

  dialog = createShellDialog<WizardQuestion, WizardResult>({
    id: 'app-wizard',
    dialog: () => e.dlg,
    keyboardHost: true,
    present: (q) => {
      const src = catalogApp(q.sourceAppId);
      Object.assign(w, { q, step: 0, seen: 0, idTouched: false, iconTouched: false, dirty: false, scope: 'user', phase: 'edit', created: '' });
      loadKnown();
      e.title.textContent = 'CLONE APP';
      e.name.value = src ? `${src.name} Copy`.slice(0, e.name.maxLength) : '';
      e.id.value = suggestId(e.name.value, w.known);
      e.icon.value = (src?.glyph ?? glyphFor(e.name.value)).slice(0, 3);
      e.desc.value = '';
      e.desc.placeholder = src?.description ? `Same as the source: ${src.description}` : "Same as the source's";
      e.withData.checked = false;
      e.openAfter.checked = true;
      e.openRow.hidden = false;
      e.confirm.hidden = true;
      for (const el of [e.split, e.foot]) el.removeAttribute('inert');
      showError('');
      render();
    },
    answers: () => (confirming() ? [e.keep, e.discard] : [e.cancel, e.back, e.next, e.create, e.finish].filter((b) => !b.hidden && !b.disabled)),
    initialFocus: () => e.next,
    cancel: cancelAnswer,
    primary: next,
  });

  // ── input ────────────────────────────────────────────────────────────
  e.name.addEventListener('input', () => {
    if (!w.idTouched) e.id.value = suggestId(e.name.value, w.known);
    if (!w.iconTouched) e.icon.value = e.name.value.trim() ? glyphFor(e.name.value) : '';
    showError('');
    renderIdentity();
  });
  e.id.addEventListener('input', () => { w.idTouched = true; showError(''); renderIdentity(); });
  e.icon.addEventListener('input', () => { w.iconTouched = true; showError(''); renderIdentity(); });
  e.desc.addEventListener('input', () => renderIdentity());
  e.withData.addEventListener('change', () => render());
  // Any edit counts: Esc asks before it throws it away.
  e.dlg.addEventListener('input', () => { if (w.phase === 'edit') w.dirty = true; });
  // Enter is a new line in the description; Ctrl+Enter moves on like Enter elsewhere.
  e.desc.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && ev.isTrusted) { ev.preventDefault(); next(); }
  });

  e.dlg.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement;
    const card = t.closest<HTMLElement>('[data-lw-group]');
    if (card) {
      const v = card.dataset['v']!;
      const g = card.dataset['lwGroup'];
      if (g === 'scope' && (v === 'user' || v === 'global')) w.scope = v;
      w.dirty = true;
      render();
      e.dlg.querySelector<HTMLElement>(`[data-lw-group="${g}"][data-v="${CSS.escape(v)}"]`)?.focus({ preventScroll: true });
      return;
    }
    const step = t.closest<HTMLElement>('[data-lw-step]')?.dataset['lwStep'];
    if (step !== undefined) goStep(Number(step));
  });
  // Arrow keys move between the cards of a group (radio-group behaviour).
  e.dlg.addEventListener('keydown', (ev) => {
    const card = (ev.target as HTMLElement).closest<HTMLElement>('[data-lw-group]');
    if (!card || !ev.isTrusted || !['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].includes(ev.key)) return;
    ev.preventDefault();
    const group = [...e.dlg.querySelectorAll<HTMLElement>(`[data-lw-group="${card.dataset['lwGroup']}"]`)];
    const i = group.indexOf(card) + (ev.key === 'ArrowRight' || ev.key === 'ArrowDown' ? 1 : -1);
    group[(i + group.length) % group.length]?.click();
  });

  e.next.addEventListener('click', () => goStep(w.step + 1));
  e.back.addEventListener('click', () => { w.step = Math.max(0, w.step - 1); showError(''); render(); focusStep(); });
  e.create.addEventListener('click', () => { void create(); });
  e.finish.addEventListener('click', finish);
  e.cancel.addEventListener('click', requestCancel);
  e.close.addEventListener('click', requestCancel);
  e.keep.addEventListener('click', () => setConfirm(false));
  e.discard.addEventListener('click', () => { e.confirm.hidden = true; dialog!.answer('cancelled'); });
  e.cliCopy.addEventListener('click', async () => {
    let ok = true;
    try { await navigator.clipboard.writeText(e.cli.textContent ?? ''); } catch { ok = false; }
    e.cliCopy.dataset['copied'] = ok ? 'ok' : 'fail';
    e.cliCopy.title = ok ? 'Copied' : 'Copy failed';
    setTimeout(() => { delete e.cliCopy.dataset['copied']; e.cliCopy.title = 'Copy command'; }, 1200);
  });
}
