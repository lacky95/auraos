// D163: what the user menu's Shell section shows (lib/shellMenu.ts): the
// brief's exact labels, a shell's name, the mode line, which rows can be
// deleted, the limit and the texts of the confirm, the notice and errors.
//
//   node_modules/.bin/tsx --test test/shell-menu.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SHELLS, MAX_SHELL_NAME, SHELL_MODES, atShellLimit, attachedTabs, canDeleteShell, deleteConfirmText, effectiveMode,
  fallbackShellName, modeLine, noticeText, shellDisplayName, shellErrorText,
} from '../src/lib/shellMenu.ts';
import { ShellSessionsError } from '../src/lib/shellSessionsClient.ts';
// A leaf contract without runtime imports: the browser copy must match it.
import { MAX_SHELL_SESSIONS_PER_USER, MAX_SHELL_SESSION_NAME_LENGTH } from '../../core/src/auth/shellSessionContracts.ts';

const A = 'sh-AAAAAAAAAAAAAAAA';
const B = 'sh-BBBBBBBBBBBBBBBB';
const LIST = [{ id: 'default' }, { id: A }, { id: B }];

test('the limits match the core contract', () => {
  assert.equal(MAX_SHELLS, MAX_SHELL_SESSIONS_PER_USER);
  assert.equal(MAX_SHELL_NAME, MAX_SHELL_SESSION_NAME_LENGTH);
});

test('mode rows: the owner brief\'s exact labels and descriptions, in order', () => {
  assert.deepEqual(SHELL_MODES.map((m) => [m.id, m.label, m.desc]), [
    ['mirrored', 'Mirrored', 'Continue with the same session and synchronized Shell.'],
    ['independent', 'Independent', 'Use the same AuraOS session with a separate Shell.'],
    ['new', 'New Session', 'Start a new AuraOS session and Shell.'],
  ]);
});

test('display name: own name, else Main for the default shell, else Shell N by list position', () => {
  assert.equal(shellDisplayName({ id: 'default' }, LIST), 'Main');
  assert.equal(shellDisplayName({ id: 'default', name: 'Desk' }, LIST), 'Desk');
  assert.equal(shellDisplayName({ id: A }, LIST), 'Shell 2');
  assert.equal(shellDisplayName({ id: B, name: 'iPad' }, LIST), 'iPad');
  assert.equal(fallbackShellName(B, LIST), 'Shell 3');
  assert.equal(fallbackShellName(B, []), 'Shell', 'not listed (yet): no number');
  assert.equal(fallbackShellName('default', []), 'Main');
});

test('mode line: mode and attached tabs; this tab counts even before it registered', () => {
  assert.equal(modeLine('mirrored', 2), 'Mirrored · 2 tabs attached');
  assert.equal(modeLine('mirrored', 1), 'Mirrored · 1 tab attached');
  assert.equal(modeLine('mirrored', 0), 'Mirrored · 1 tab attached');
  assert.equal(modeLine('independent', undefined), 'Independent · 1 tab attached');
  assert.equal(attachedTabs(undefined), 1);
  assert.equal(attachedTabs(3), 3);
});

test('an independent shell another tab is attached to shows as Mirrored', () => {
  assert.equal(effectiveMode('independent', 1), 'independent');
  assert.equal(effectiveMode('independent', 2), 'mirrored');
  assert.equal(effectiveMode('mirrored', 1), 'mirrored');
  assert.equal(modeLine('independent', 2), 'Mirrored · 2 tabs attached');
});

test('delete: never the default shell, never the tab\'s own', () => {
  assert.equal(canDeleteShell('default', A), false);
  assert.equal(canDeleteShell(A, A), false);
  assert.equal(canDeleteShell(B, A), true);
  assert.equal(canDeleteShell(A, 'default'), true);
});

test('limit: no new shell at 16 (the default one included)', () => {
  assert.equal(atShellLimit(15), false);
  assert.equal(atShellLimit(16), true);
  assert.equal(atShellLimit(17), true);
});

test('delete confirm: the mock\'s text, plus the attached tabs line', () => {
  assert.deepEqual(deleteConfirmText('Review', 0), { question: 'Delete shell "Review"?', detail: ' Its windows move to Main. No app is stopped.' });
  assert.equal(deleteConfirmText('iPad', 1).detail, ' Its windows move to Main. No app is stopped. 1 tab attached goes back to Main.');
  assert.equal(deleteConfirmText('iPad', 2).detail, ' Its windows move to Main. No app is stopped. 2 tabs attached go back to Main.');
});

test('notice: deleted and not found read differently; none is null', () => {
  assert.equal(noticeText(null), null);
  assert.match(noticeText({ kind: 'deleted', shellSessionId: A })!, /was deleted/);
  assert.match(noticeText({ kind: 'not-found', shellSessionId: A })!, /not available/);
});

test('errors: our codes in words, anything else with the server\'s message', () => {
  assert.equal(shellErrorText(new ShellSessionsError(409, 'SHELL_SESSION_LIMIT', 'at most 16')), 'At most 16 shells. Delete one first.');
  assert.equal(shellErrorText(new ShellSessionsError(404, 'SHELL_SESSION_NOT_FOUND', 'x')), 'That shell no longer exists.');
  assert.equal(shellErrorText(new ShellSessionsError(500, undefined, 'boom')), 'boom');
  assert.equal(shellErrorText(new ShellSessionsError(502, undefined, '')), 'Request failed (HTTP 502).');
  assert.equal(shellErrorText(new TypeError('Failed to fetch')), 'Failed to fetch');
  assert.equal(shellErrorText('?'), 'Request failed.');
});

test('no long dashes in the section\'s texts', () => {
  const texts = [
    ...SHELL_MODES.flatMap((m) => [m.label, m.desc]),
    noticeText({ kind: 'deleted', shellSessionId: A })!, noticeText({ kind: 'not-found', shellSessionId: A })!,
    deleteConfirmText('x', 2).detail, modeLine('mirrored', 2),
  ];
  for (const t of texts) assert.doesNotMatch(t, /[\u2013\u2014]/, t);
});
