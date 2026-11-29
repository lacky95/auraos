/**
 * The owner dialog (components/shell/OwnerPasswordDialog.astro +
 * lib/approvals/ownerDialog.ts) in happy-dom: centred styles, focus on open,
 * the Tab trap, arrows between the answers, Enter, Esc = Deny/Cancel, and an
 * Approve that stays inert for APPROVE_DELAY_MS and never has the first focus.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dom } from './dom.ts';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const astro = read('../src/components/shell/OwnerPasswordDialog.astro');
const markup = astro.match(/<dialog[\s\S]*?<\/dialog>/)![0];
const styles = astro.match(/<style is:global>([\s\S]*?)<\/style>/)![1]!;
// The shell's global reset (`* { margin: 0 }`) is what once pinned the dialog to the top left.
const reset = read('../src/styles/global.css').replace(/@import[^;]+;/g, '');

dom.happyDOM.setURL('https://aura-shell.test/');
Object.defineProperty(globalThis, 'location', { get: () => dom.location, configurable: true });
dom.document.head.innerHTML = `<style>${reset}</style><style>${styles}</style>`;
dom.document.body.innerHTML = markup;

// ── the server, in memory ──────────────────────────────────────────────────

type View = Record<string, unknown> & { id: string; state: string };
const views = new Map<string, View>();
const decisions: Array<{ id: string; decision: string; body: Record<string, unknown> }> = [];
let release: ((list: View[]) => void) | null = null;
let version = 1;
const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'Content-Type': 'application/json' } });

globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
  const url = new URL(String(input), 'https://aura-shell.test');
  const path = url.pathname;
  if (path === '/api/auth/password-policy') return json({ policy: { minLength: 8, requiredClasses: 0, differFromUsername: false } });
  if (path === '/api/approvals') {
    // The long poll: the first answer is the empty list, the next waits for the test.
    if (!url.searchParams.has('seen')) return json({ version, pending: [] });
    const list = await new Promise<View[]>((r) => { release = r; });
    return json({ version: ++version, pending: list });
  }
  const m = path.match(/^\/api\/approvals\/([^/]+)(?:\/(approve|deny|hold))?$/);
  if (m) {
    const view = views.get(decodeURIComponent(m[1]!));
    if (!view) return json({ error: 'not-found' }, 404);
    if (init?.method === 'POST') {
      decisions.push({ id: view.id, decision: m[2]!, body: JSON.parse(init.body ?? '{}') });
      if (m[2] === 'hold') {
        if (view['class'] !== 'deferrable') return json({ error: 'not-deferrable' }, 409);
        view['heldAt'] = Date.now();
        view['expiresAt'] = Date.now() + 86_400_000;
        return json({ ok: true, state: 'pending', heldAt: view['heldAt'], expiresAt: view['expiresAt'] });
      }
      view.state = m[2] === 'approve' ? 'approved' : 'denied';
      return json({ ok: true });
    }
    return json(view);
  }
  return json({ error: 'not-found' }, 404);
}) as typeof fetch;

const { initOwnerDialog } = await import('../src/lib/approvals/ownerDialog.ts');
const { APPROVE_DELAY_MS } = await import('../src/lib/approvals/dialogClient.ts');
initOwnerDialog();

const $ = <T extends HTMLElement = HTMLElement>(id: string) => dom.document.getElementById(id) as unknown as T;
const dlg = $<HTMLDialogElement>('aura-owner-password');
const current = $<HTMLInputElement>('aura-owner-password-current');
const cancel = $<HTMLButtonElement>('aura-owner-password-cancel');
const block = $<HTMLButtonElement>('aura-owner-password-block');
const approve = $<HTMLButtonElement>('aura-owner-password-submit');
const later = $<HTMLButtonElement>('aura-owner-password-later');
const feedback = $<HTMLTextAreaElement>('aura-owner-password-feedback');
const focused = () => dom.document.activeElement as unknown as HTMLElement | null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, what: string, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(5);
  }
}

/**
 * A key on the focused element; true when the dialog took it (default prevented).
 * The owner's own key by default (`isTrusted`, which happy-dom never sets);
 * `trusted: false` is a script's or an agent's synthetic key.
 */
function key(k: string, opts: { shiftKey?: boolean; repeat?: boolean; trusted?: boolean } = {}): boolean {
  const { trusted = true, ...init } = opts;
  const target = (dom.document.activeElement ?? dom.document.body) as unknown as EventTarget;
  const ev = new dom.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  if (trusted) Object.defineProperty(ev, 'isTrusted', { value: true });
  target.dispatchEvent(ev as unknown as Event);
  return ev.defaultPrevented;
}

let n = 0;
function approval(over: Record<string, unknown> = {}): View {
  const id = `apr_${String(++n).padStart(22, 'A')}`;
  const view: View = {
    id, action: 'apps.install', level: 'session', state: 'pending', expiresAt: Date.now() + 60_000,
    display: { title: 'INSTALL AN APP', details: ['com.example.notes'], requestedBy: 'Terminal agent' },
    appId: null, blockable: null, ...over,
  };
  views.set(id, view);
  return view;
}

/** Hand the poll a pending list and wait until the dialog shows it. */
async function serve(view: View): Promise<void> {
  await until(() => !!release, 'poll waiting');
  const r = release!;
  release = null;
  r([view]);
  await until(() => dlg.open, 'dialog open');
}

async function closed(): Promise<void> {
  await until(() => !dlg.open, 'dialog closed');
}

// ── an app window, as the shell knows it (lib/appFrame.ts data attributes) ──

const APP_ORIGIN = 'https://notes1a2b3c4d--aura-shell.test';
const posts: unknown[] = [];
const appWindow = { postMessage: (m: unknown) => posts.push(m), parent: dom, closed: false };
{
  const slot = dom.document.createElement('div');
  slot.className = 'app-slot';
  const f = dom.document.createElement('iframe');
  Object.assign(f.dataset, { auraHostFrame: '1', auraAppId: 'com.example.notes', auraFrameOrigin: APP_ORIGIN });
  Object.defineProperty(f, 'contentWindow', { value: appWindow });
  slot.appendChild(f);
  dom.document.body.appendChild(slot);
}
function fromApp(data: Record<string, unknown>): void {
  dom.dispatchEvent(new dom.MessageEvent('message', { data, origin: APP_ORIGIN, source: appWindow as never }));
}

// ── tests ────────────────────────────────────────────────────────────────

test('the dialog is centred over the global reset, scrolls inside when short, and is a labelled modal', () => {
  const cs = dom.getComputedStyle(dlg as never);
  assert.equal(cs.position, 'fixed');
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    assert.equal(cs.getPropertyValue(`margin-${side}`), 'auto', `margin-${side} wins over the reset`);
  }
  assert.equal(cs.overflowY, 'auto');
  assert.match(styles, /#aura-owner-password \{[^}]*\binset:\s*0;/);
  assert.match(styles, /max-height:\s*calc\(100dvh - 32px\)/);
  assert.match(styles, /width:\s*min\(460px, calc\(100vw - 32px\)\)/);
  assert.match(styles, /:is\(button, input, textarea\):focus\s*\{\s*outline:\s*2px solid/);
  assert.equal(dlg.getAttribute('role'), 'dialog');
  assert.equal(dlg.getAttribute('aria-modal'), 'true');
  assert.equal(dlg.getAttribute('aria-labelledby'), 'aura-owner-password-title');
});

test('an approval opens focused on Deny, with Approve inert; Esc denies', async () => {
  const view = approval();
  await serve(view);
  assert.equal(focused()?.id, cancel.id, 'Deny has the first focus');
  assert.equal(approve.disabled, true);
  assert.notEqual(focused()?.id, approve.id);
  // Before the delay: neither Enter nor a click on Approve nor an arrow to it approves.
  approve.click();
  assert.equal(key('ArrowRight'), true);
  assert.equal(focused()?.id, cancel.id, 'a disabled Approve cannot take focus');
  approve.focus();
  assert.equal(focused()?.id, cancel.id, 'nor can a script focus it');
  await sleep(20);
  assert.equal(decisions.length, 0, 'nothing decided before the delay');
  assert.equal(key('Escape'), true, 'Esc is taken, not left to the browser');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'deny']]);
});

test('Tab and Shift+Tab cycle inside the dialog; arrows move between the answers', async () => {
  const view = approval({ blockable: 'com.example.notes' });
  await serve(view);
  assert.equal(focused()?.id, cancel.id);
  key('Tab');
  assert.equal(focused()?.id, feedback.id, 'Approve is still disabled: Tab wraps to the first control (the feedback box)');
  key('Tab', { shiftKey: true });
  assert.equal(focused()?.id, cancel.id);
  await until(() => !approve.disabled, 'approve wakes', APPROVE_DELAY_MS + 500);
  assert.equal(focused()?.id, cancel.id, 'waking does not move the focus');
  key('Tab');
  assert.equal(focused()?.id, approve.id);
  key('Tab');
  assert.equal(focused()?.id, feedback.id, 'from the last control back to the first');
  key('Tab', { shiftKey: true });
  assert.equal(focused()?.id, approve.id, 'and backwards');
  key('ArrowLeft');
  assert.equal(focused()?.id, cancel.id);
  key('ArrowUp');
  assert.equal(focused()?.id, block.id);
  key('ArrowLeft');
  assert.equal(focused()?.id, block.id, 'no wrap');
  key('ArrowDown');
  key('ArrowRight');
  assert.equal(focused()?.id, approve.id);
  key('Escape');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => d.decision), ['deny'], 'Esc denies even with Approve focused');
});

test('Approve only by an explicit move to it plus Enter after the delay', async () => {
  const view = approval();
  await serve(view);
  await until(() => !approve.disabled, 'approve wakes', APPROVE_DELAY_MS + 500);
  key('Enter', { repeat: true });
  await sleep(20);
  assert.equal(dlg.open, true, 'a held Enter answers nothing');
  key('ArrowRight');
  assert.equal(focused()?.id, approve.id);
  key('Enter');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'approve']]);
});

test('Enter on the focused Deny denies', async () => {
  const view = approval();
  await serve(view);
  assert.equal(key('Enter'), true);
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'deny']]);
});

test('a fresh approval focuses the password; Enter there waits for the delay; Esc denies', async () => {
  const view = approval({ level: 'fresh' });
  await serve(view);
  assert.equal(focused()?.id, current.id);
  current.value = 'pw';
  key('Enter');
  await sleep(20);
  assert.equal(decisions.length, 0, 'Enter in the field cannot approve before the delay');
  await until(() => !approve.disabled, 'approve wakes', APPROVE_DELAY_MS + 500);
  current.focus();
  key('Escape');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.decision, d.body['password']]), [['deny', undefined]], 'Esc denies, no password sent');
});

test('an app\'s confirm answered with Esc gets back {confirmed: false} only', async () => {
  const view = approval({ action: 'user.confirm', appId: 'com.example.notes', display: { title: 'CONFIRM', details: [], requestedBy: 'Notes' } });
  fromApp({ type: 'aura.user.confirm.request', requestId: 'r1', approvalId: view.id });
  await until(() => dlg.open, 'dialog open');
  assert.equal(focused()?.id, cancel.id);
  key('Escape');
  await closed();
  assert.deepEqual(posts.splice(0), [{ type: 'aura.user.confirm.result', requestId: 'r1', confirmed: false }]);
  assert.deepEqual(decisions.splice(0).map((d) => d.decision), ['deny']);
});

test('the browser\'s own close request denies too, never approves', async () => {
  const view = approval();
  await serve(view);
  dlg.dispatchEvent(new dom.Event('cancel', { cancelable: true }) as unknown as Event);
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'deny']]);
});

test('a close the browser does on its own (no cancel event) ends the approval as a deny', async () => {
  const view = approval();
  await serve(view);
  dlg.close();
  await until(() => decisions.length > 0, 'decided');
  assert.deepEqual(decisions.splice(0).map((d) => [d.id, d.decision]), [[view.id, 'deny']]);
});

test('the password dialog: focus on the field, Enter submits there, Esc cancels', async () => {
  const settings = dom.document.createElement('iframe');
  const settingsOrigin = 'https://settings1a2b3c4d--aura-shell.test';
  const settingsPosts: unknown[] = [];
  const settingsWindow = { postMessage: (m: unknown) => settingsPosts.push(m), parent: dom, closed: false };
  Object.assign(settings.dataset, { auraHostFrame: '1', auraAppId: 'com.aura.settings', auraFrameOrigin: settingsOrigin, auraSystemApp: '1' });
  Object.defineProperty(settings, 'contentWindow', { value: settingsWindow });
  dom.document.querySelector('.app-slot')!.appendChild(settings);
  dom.dispatchEvent(new dom.MessageEvent('message', {
    data: { type: 'aura.account.password.request', requestId: 'p1' }, origin: settingsOrigin, source: settingsWindow as never,
  }));
  await until(() => dlg.open, 'dialog open');
  assert.equal(focused()?.id, current.id);
  key('Enter');
  assert.equal($('aura-owner-password-error').textContent, 'Enter your current password.', 'Enter in a field is the primary action');
  key('Tab', { shiftKey: true });
  assert.equal(focused()?.id, approve.id, 'Shift+Tab from the first field wraps to the last button');
  key('Escape');
  await closed();
  assert.deepEqual(settingsPosts, [{ type: 'aura.account.password.result', requestId: 'p1', ok: false, error: 'cancelled' }]);
});

// ── D102: Later, Review, feedback ──────────────────────────────────────────

const openApproval = (id: string) => (dom as unknown as { auraOpenApproval: (id: string) => Promise<string> }).auraOpenApproval(id);

test('D102: a forced request has no Later; a deferrable one does', async () => {
  const forced = approval();
  await serve(forced);
  assert.equal(later.closest('[hidden]') !== null || later.hidden, true, 'forced: no Later');
  key('Escape');
  await closed();
  decisions.splice(0);
  const deferrable = approval({ action: 'app.source.open', class: 'deferrable' });
  await serve(deferrable);
  assert.equal(later.hidden, false);
  assert.notEqual(focused(), later, 'Later never has the first focus');
  key('Escape');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => d.decision), ['deny'], 'Esc is Deny for deferrable requests too');
});

test('D102: Later holds it, answers no app, and it does not pop up again; Review reopens it with Approve inert again', async () => {
  const view = approval({ action: 'app.source.open', class: 'deferrable', appId: 'com.example.notes' });
  fromApp({ type: 'aura.approval.request', requestId: 'r-hold', approvalId: view.id });
  await until(() => dlg.open, 'dialog open');
  await until(() => !approve.disabled, 'approve wakes', APPROVE_DELAY_MS + 500);
  later.click();
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => d.decision), ['hold']);
  assert.deepEqual(posts.splice(0), [], 'the waiting app gets no answer: still pending');
  // The poll lists it again, held: it stays closed.
  await until(() => !!release, 'poll waiting');
  const r = release!;
  release = null;
  r([view]);
  await sleep(50);
  assert.equal(dlg.open, false, 'a held request comes back only through Review');
  // Review.
  assert.equal(await openApproval(view.id), 'opened');
  await until(() => dlg.open, 'reopened');
  assert.equal(approve.disabled, true, 'the Approve delay starts again');
  assert.equal(focused(), cancel);
  await until(() => !approve.disabled, 'approve wakes', APPROVE_DELAY_MS + 500);
  key('ArrowRight');
  key('ArrowRight');
  assert.equal(focused(), approve);
  key('Enter');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => d.decision), ['approve']);
  assert.deepEqual(posts.splice(0), [{ type: 'aura.approval.result', requestId: 'r-hold', approvalId: view.id, ok: true }], 'the app gets its one answer now');
});

test('D102: Review of a request decided meanwhile opens nothing', async () => {
  const view = approval({ class: 'deferrable', state: 'denied' });
  assert.equal(await openApproval(view.id), 'denied');
  await sleep(20);
  assert.equal(dlg.open, false);
  assert.equal(await openApproval('apr_not-a-real-id'), 'unavailable');
});

test('D102: Deny carries the owner\'s feedback to the server and the waiting app', async () => {
  const view = approval({ action: 'user.confirm', appId: 'com.example.notes', class: 'forced', display: { title: 'CONFIRM', details: [], requestedBy: 'Notes' } });
  fromApp({ type: 'aura.user.confirm.request', requestId: 'r-fb', approvalId: view.id });
  await until(() => dlg.open, 'dialog open');
  feedback.value = '  Not the production board.  ';
  cancel.click();
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.decision, d.body['feedback']]), [['deny', 'Not the production board.']]);
  assert.deepEqual(posts.splice(0), [{ type: 'aura.user.confirm.result', requestId: 'r-fb', confirmed: false, feedback: 'Not the production board.' }]);
  assert.equal(feedback.value, '', 'cleared');
});

test('D102: Later on a credential request clears the typed secret; Review starts empty', async () => {
  const secret = $<HTMLInputElement>('aura-owner-password-secret');
  const view = approval({ action: 'credential.store', class: 'deferrable', display: { title: 'STORE GITHUB_TOKEN', details: [], requestedBy: 'Terminal' } });
  await serve(view);
  secret.value = 'CANARY-secret';
  later.click();
  await closed();
  const sent = decisions.splice(0);
  assert.deepEqual(sent.map((d) => d.decision), ['hold']);
  assert.ok(!JSON.stringify(sent).includes('CANARY'), 'Later never sends the secret');
  assert.equal(secret.value, '');
  await openApproval(view.id);
  await until(() => dlg.open, 'reopened');
  assert.equal(secret.value, '', 'nothing cached between hold and resume');
  key('Escape');
  await closed();
  decisions.splice(0);
});

test('D109 AF2: the requester\'s summary is safe Markdown in its own box below the facts; nothing in it runs, links or loads', async () => {
  const corpus = [
    '# Plan', 'A **notes** app with `astro` and [docs](https://docs.example/x).',
    '<script>window.__pwned = 1</script>', '<img src=x onerror="window.__pwned=2">',
    '[click](javascript:window.__pwned=3)', '![beacon](https://evil.example/t.png)',
    '<iframe src="https://evil.example"></iframe>', 'safe\u202eexe.txt and zero\u200bwidth',
    '- one', '- two', '', '```', 'rm -rf /', '```',
    ...Array.from({ length: 200 }, (_, i) => `line ${i} of a very long summary`),
  ].join('\n\n');
  const view = approval({
    action: 'app.create', class: 'forced',
    display: { title: 'CREATE THE APP NOTES', details: ['App: com.example.notes'], requestedBy: 'Terminal', explanation: { format: 'markdown', text: corpus } },
  });
  await serve(view);
  const box = $('aura-owner-password-explanation');
  const body = $('aura-owner-password-explanation-body');
  assert.equal(box.hidden, false);
  assert.match($('aura-owner-password-explanation-label').textContent ?? '', /Not checked by AuraOS/);
  // Nothing executable, followable or loadable was created.
  for (const sel of ['script', 'img', 'iframe', 'a', 'style', 'object', 'embed', 'link', '[onerror]', '[href]', '[src]']) {
    assert.equal(body.querySelectorAll(sel).length, 0, sel);
  }
  assert.equal((globalThis as Record<string, unknown>)['__pwned'], undefined);
  const text = body.textContent ?? '';
  assert.match(text, /<script>window.__pwned = 1<\/script>/, 'raw HTML is shown as text');
  assert.match(text, /docs <https:\/\/docs\.example\/x>/, 'a link is text with its address visible');
  assert.match(text, /beacon, not loaded\] <https:\/\/evil\.example\/t\.png>/);
  assert.doesNotMatch(text, /[\u202e\u200b]/, 'bidi and zero-width characters are gone');
  assert.ok(body.querySelector('h1') && body.querySelector('strong') && body.querySelector('ul') && body.querySelector('pre'), 'the Markdown is rendered');
  // Apart from the facts: after the details list, never containing the answers; bounded and scrolling inside.
  const changes = $('aura-owner-password-changes');
  assert.ok(changes.compareDocumentPosition(box as never) & 4, 'below the facts');
  assert.equal(box.contains(approve as never) || box.contains(cancel as never), false);
  assert.match(styles, /#aura-owner-password-explanation-body \{[^}]*max-height: 12em; overflow: auto;/);
  key('Escape');
  await closed();
  decisions.splice(0);
  // The next request without one hides the box and clears it.
  const plain = approval();
  await serve(plain);
  assert.equal(box.hidden, true);
  assert.equal(body.childNodes.length, 0);
  key('Escape');
  await closed();
  decisions.splice(0);
});

// ── D17: only the owner's own keys answer (sendKey self-approval hotfix) ─────

test('synthetic keys (isTrusted false) neither move the focus nor answer: no Tab to Approve, no Enter, no Esc', async () => {
  const view = approval();
  await serve(view);
  await until(() => !approve.disabled, 'approve wakes', APPROVE_DELAY_MS + 500);
  assert.equal(focused()?.id, cancel.id);
  for (const k of ['Tab', 'ArrowRight', 'ArrowDown']) {
    assert.equal(key(k, { trusted: false }), true, `a synthetic ${k} is swallowed`);
    assert.equal(focused()?.id, cancel.id, `a synthetic ${k} does not move the focus`);
  }
  key('Tab'); // the owner moves to Approve
  assert.equal(focused()?.id, approve.id);
  assert.equal(key('Enter', { trusted: false }), true, 'a synthetic Enter is swallowed');
  assert.equal(key(' ', { trusted: false }), true, 'a synthetic Space is swallowed');
  assert.equal(key('Escape', { trusted: false }), true, 'a synthetic Esc is swallowed');
  await sleep(20);
  assert.equal(dlg.open, true, 'nothing was answered');
  assert.equal(decisions.length, 0);
  key('Escape');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => d.decision), ['deny']);
});

const { SYNTHETIC_RECEIVER_JS } = await import('../src/lib/keyboard/receiverScript.ts');
(0, eval)(SYNTHETIC_RECEIVER_JS);
/** What the shell's input manager posts to itself for one key (AuraInputManager.deliver). */
function synthetic(action: 'keydown' | 'keyup' | 'text', k: { key?: string; text?: string } = {}): void {
  dom.dispatchEvent(new dom.MessageEvent('message', {
    data: { type: 'aura.key.synthetic', action, key: k.key, code: k.key, keyCode: 0, text: k.text, repeat: false, ctrl: false, alt: false, shift: false, meta: false },
    origin: 'https://aura-shell.test', source: dom as never,
  }));
}
const press = (k: string) => { synthetic('keydown', { key: k }); synthetic('keyup', { key: k }); };

test('the self-approval sequence through the shell receiver (wait, Tab, Enter) approves nothing', async () => {
  const view = approval();
  await serve(view);
  await until(() => !approve.disabled, 'approve wakes', APPROVE_DELAY_MS + 500);
  press('Tab');
  assert.equal(focused()?.id, cancel.id, 'Tab did not reach the dialog');
  key('Tab'); // even with Approve focused by the owner
  press('Enter');
  await sleep(20);
  assert.equal(dlg.open, true);
  assert.equal(decisions.length, 0, 'the requester cannot approve (D17)');
  key('Escape');
  await closed();
  decisions.splice(0);
});

test('a credential.store: agent-typed text never lands in the secret field and cannot submit it', async () => {
  const view = approval({ action: 'credential.store', display: { title: 'STORE A SECRET', details: ['GITHUB_TOKEN'], requestedBy: 'Terminal agent' } });
  await serve(view);
  const secret = $<HTMLInputElement>('aura-owner-password-secret');
  assert.equal(focused()?.id, secret.id);
  await until(() => !approve.disabled, 'approve wakes', APPROVE_DELAY_MS + 500);
  synthetic('text', { text: 'agent-chosen' });
  for (const ch of 'xyz') press(ch);
  assert.equal(secret.value, '', 'no synthetic text in the secret field');
  press('Enter');
  press('Tab'); press('Tab'); press('Enter');
  await sleep(20);
  assert.equal(dlg.open, true);
  assert.equal(decisions.length, 0);
  key('Escape');
  await closed();
  assert.deepEqual(decisions.splice(0).map((d) => [d.decision, d.body['secret']]), [['deny', undefined]]);
});

test('with no dialog open the shell receiver still types into a shell field', () => {
  assert.equal(dlg.open, false);
  const field = dom.document.createElement('input');
  dom.document.body.appendChild(field);
  field.focus();
  synthetic('text', { text: 'hi' });
  press('!');
  assert.equal(field.value, 'hi!');
  field.remove();
});
