// D115 Stage A: the Terminal filesystem API contract (core sessions/fsContracts.ts)
// and its catalog rows (permissions, approval action, errors). Plan §4 "Core".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FS_ERRORS, FS_HELPER_ERRORS, TERMINAL_FS_PERMISSIONS, TERMINAL_FS_APPROVAL_ACTION, TERMINAL_FS_PREREQUISITE,
  destructiveClassOf, directHumanInitiation, fsApprovalPayload, fsApprovalSummary, fsPermissionsFor, isFsParseError,
  normalizeFsPath, parseFsRequest, resolveFsContext,
} from '../dist/sessions/fsContracts.js';
import { PRIVILEGED_PERMISSIONS, GRANTABLE_PERMISSIONS, appAccessTargetRefusal } from '../dist/auth/index.js';
import { ENFORCED_PERMISSIONS } from '../dist/permissions/PermissionManager.js';
import { APPROVAL_ACTIONS, APPROVAL_CLASS, approvalClassOf, payloadHash } from '../dist/approvals/index.js';

const parse = (o) => parseFsRequest(o);
const isAppAccessTargetAllowed = (permissions) => appAccessTargetRefusal('com.example.consumer', 'com.example.target', {
  manifest: { id: 'com.example.target', permissions }, scope: 'user', protectedBy: null,
}) === null;
const REV = `sha256:${'a'.repeat(64)}`;

test('the four fs permissions are privileged, enforced and grantable; the approval action is deferrable', () => {
  assert.deepEqual([...TERMINAL_FS_PERMISSIONS], ['terminal.fs.read', 'terminal.fs.write', 'terminal.fs.move', 'terminal.fs.delete']);
  for (const p of TERMINAL_FS_PERMISSIONS) {
    assert.ok(PRIVILEGED_PERMISSIONS.includes(p), `${p} privileged`);
    assert.ok(ENFORCED_PERMISSIONS.includes(p), `${p} enforced`);
    assert.ok(GRANTABLE_PERMISSIONS.includes(p), `${p} grantable`);
  }
  assert.equal(TERMINAL_FS_PREREQUISITE, 'terminal.sessions.list');
  assert.ok(APPROVAL_ACTIONS.includes(TERMINAL_FS_APPROVAL_ACTION));
  assert.equal(APPROVAL_CLASS[TERMINAL_FS_APPROVAL_ACTION], 'deferrable');
  assert.equal(approvalClassOf(TERMINAL_FS_APPROVAL_ACTION, {}), 'deferrable');
});

test('an app requesting a terminal.fs permission is never an apps.view target (C12)', () => {
  for (const p of TERMINAL_FS_PERMISSIONS) assert.equal(isAppAccessTargetAllowed([p]), false, p);
  assert.equal(isAppAccessTargetAllowed(['system.notifications']), true);
});

test('every error code has a D105 category and a status; the helper codes are a subset', () => {
  for (const [code, e] of Object.entries(FS_ERRORS)) {
    assert.equal(typeof e.category, 'string', code);
    assert.ok(e.status >= 200 && e.status < 600, code);
  }
  for (const code of FS_HELPER_ERRORS) assert.ok(Object.hasOwn(FS_ERRORS, code), code);
});

test('paths: absolute or ~, lexically normalised, never .., NUL or overlong (SR-FS-2)', () => {
  assert.equal(normalizeFsPath('/a//b/./c/'), '/a/b/c');
  assert.equal(normalizeFsPath('~'), '~');
  assert.equal(normalizeFsPath('~/x/./y'), '~/x/y');
  for (const bad of ['', 'rel', '~user/x', '/a/../b', '/a/..', '/a\0b', `/${'x'.repeat(4096)}`, 7, null]) {
    assert.equal(normalizeFsPath(bad), null, String(bad).slice(0, 20));
  }
});

test('security review H1: /proc, /sys and /dev are refused at the gate too (aura-fs refuses by fstatfs whatever the path)', () => {
  for (const path of ['/proc/self/environ', '/proc', '//proc/1/environ', '/sys/kernel', '/dev/shm/x', '/proc/./self/environ']) {
    assert.equal(parseFsRequest({ op: 'read', path }).error, 'pseudo-filesystem', path);
  }
  assert.equal(parseFsRequest({ op: 'move', from: '~/a', to: '/proc/self/x' }).error, 'pseudo-filesystem');
  for (const path of ['/processes', '/system', '/devices/x', '~/proc/x']) assert.equal(isFsParseError(parseFsRequest({ op: 'read', path })), false, path);
  assert.ok(FS_HELPER_ERRORS.has('pseudo-filesystem'));
});

test('requests: closed fields, explicit intents; an edit needs expectedRev and an empty edit is a truncate (Q2)', () => {
  assert.equal(parse({ op: 'read', path: '/x', bogus: 1 }).error, 'bad-request');
  assert.equal(parse({ op: 'nope' }).error, 'bad-request');
  assert.equal(parse({ op: 'write', path: '/x', data: 'a' }).error, 'missing-input');
  const edit = parse({ op: 'write', intent: 'edit', path: '/x', data: 'a' });
  assert.equal(edit.error, 'missing-input'); assert.deepEqual(edit.missing, ['expectedRev']);
  const empty = parse({ op: 'write', intent: 'edit', path: '/x', data: '', expectedRev: REV });
  assert.deepEqual(empty, { op: 'write', intent: 'truncate', path: '/x', length: 0, expectedRev: REV });
  assert.equal(parse({ op: 'write', intent: 'create', path: '/x', data: 'a', fileMode: 0o4755 }).error, 'bad-request');
  assert.equal(parse({ op: 'write', intent: 'create', path: '/x', data: '!!', encoding: 'base64' }).error, 'bad-request');
  assert.equal(parse({ op: 'write', intent: 'create', path: '/x', data: 'a'.repeat(4 * 1024 * 1024 + 1) }).error, 'too-large');
  assert.equal(parse({ op: 'read', path: '/x', length: 4 * 1024 * 1024 + 1 }).error, 'too-large');
  assert.equal(parse({ op: 'list', path: '/x', limit: 1001 }).error, 'bad-request');
  assert.equal(parse({ op: 'read', path: '/a/../b' }).error, 'invalid-path');
  assert.equal(parse({ op: 'read', path: '/x', expectContext: 'other' }).error, 'bad-request');
  assert.equal(isFsParseError(parse({ op: 'stat', path: '/x', expectContext: 'terminal' })), false);
});

test('destructive classes are explicit; a matching revision never makes one non-destructive (Q2, SR-FS-12)', () => {
  const cls = (o) => destructiveClassOf(parse(o));
  assert.equal(cls({ op: 'delete', path: '/x' }), 'delete');
  assert.equal(cls({ op: 'delete', path: '/x', recursive: true }), 'delete-recursive');
  assert.equal(cls({ op: 'write', intent: 'replace', path: '/x', data: 'a', expectedRev: REV }), 'replace');
  assert.equal(cls({ op: 'write', intent: 'truncate', path: '/x', length: 3, expectedRev: REV }), 'truncate');
  assert.equal(cls({ op: 'write', intent: 'edit', path: '/x', data: '', expectedRev: REV }), 'truncate');
  assert.equal(cls({ op: 'move', from: '/a', to: '/b', replace: true, expectedRev: REV }), 'move-replace');
  assert.equal(cls({ op: 'move', from: '/a', to: '/b' }), null);
  assert.equal(cls({ op: 'write', intent: 'edit', path: '/x', data: 'a', expectedRev: REV }), null);
  assert.equal(cls({ op: 'write', intent: 'create', path: '/x', data: '' }), null);
  assert.equal(cls({ op: 'mkdir', path: '/x' }), null);
});

test('permissions per op (§3.2 table); fs never needs input, screen or embed', () => {
  const perms = (o) => fsPermissionsFor(parse(o));
  assert.deepEqual(perms({ op: 'list', path: '/' }), ['terminal.fs.read']);
  assert.deepEqual(perms({ op: 'read', path: '/x' }), ['terminal.fs.read']);
  assert.deepEqual(perms({ op: 'write', intent: 'create', path: '/x', data: '' }), ['terminal.fs.write']);
  assert.deepEqual(perms({ op: 'write', intent: 'replace', path: '/x', data: 'a' }), ['terminal.fs.write', 'terminal.fs.delete']);
  assert.deepEqual(perms({ op: 'write', intent: 'truncate', path: '/x', length: 0 }), ['terminal.fs.write', 'terminal.fs.delete']);
  assert.deepEqual(perms({ op: 'mkdir', path: '/x' }), ['terminal.fs.write']);
  assert.deepEqual(perms({ op: 'move', from: '/a', to: '/b' }), ['terminal.fs.move']);
  assert.deepEqual(perms({ op: 'move', from: '/a', to: '/b', replace: true }), ['terminal.fs.move', 'terminal.fs.delete']);
  assert.deepEqual(perms({ op: 'delete', path: '/x' }), ['terminal.fs.delete']);
});

const facts = (over = {}) => ({ path: '/h/x', type: 'file', dev: '1', ino: '2', parentDev: '1', parentIno: '3', rev: REV, ...over });
const caller = { principal: 'app:com.example.a/com.example.a-1', userId: 'u1' };
const session = { terminalInstance: 'com.aura.terminal-1', terminalSession: 's1', context: 'terminal' };

test('the approval payload binds op, target identity and revision, caller and session (Q3)', () => {
  const base = fsApprovalPayload({ class: 'delete', target: facts() }, caller, session);
  const h = payloadHash(base);
  assert.equal(payloadHash(fsApprovalPayload({ class: 'delete', target: facts() }, caller, session)), h, 'deterministic');
  const variants = [
    fsApprovalPayload({ class: 'replace', target: facts() }, caller, session),
    fsApprovalPayload({ class: 'delete', target: facts({ path: '/h/y' }) }, caller, session),
    fsApprovalPayload({ class: 'delete', target: facts({ ino: '9' }) }, caller, session),
    fsApprovalPayload({ class: 'delete', target: facts({ parentIno: '9' }) }, caller, session),
    fsApprovalPayload({ class: 'delete', target: facts({ rev: `sha256:${'b'.repeat(64)}` }) }, caller, session),
    fsApprovalPayload({ class: 'delete', target: facts() }, { ...caller, principal: 'app:com.example.b/com.example.b-1' }, session),
    fsApprovalPayload({ class: 'delete', target: facts() }, { ...caller, userId: 'u2' }, session),
    fsApprovalPayload({ class: 'delete', target: facts() }, caller, { ...session, terminalSession: 's2' }),
    fsApprovalPayload({ class: 'delete', target: facts() }, caller, { ...session, terminalInstance: 'com.aura.terminal-2' }),
  ];
  for (const v of variants) assert.notEqual(payloadHash(v), h);
  const s = fsApprovalSummary(fsApprovalPayload({ class: 'delete-recursive', target: facts({ type: 'dir', rev: undefined, treeDigest: REV, entries: 312, bytes: 41 * 1024 * 1024 }) }, caller, session));
  assert.match(s.title, /Delete 312 files and folders \(41\.0 MB\) under \/h\/x/);
  assert.ok(!JSON.stringify(s).includes('sha256'), 'the display carries no hash');
  // Stage A review F4: a "recursive" delete of a file names the file and its size, never "0 files and folders".
  const f = fsApprovalSummary(fsApprovalPayload({ class: 'delete-recursive', target: facts({ bytes: 2048 }) }, caller, session));
  assert.equal(f.title, 'Delete /h/x (2.0 KB)');
  // F8: whose files.
  assert.ok(f.details.includes(`Files of user ${caller.userId}`));
  // F3/F7: the new content and the destination are bound (the payload hash), the digest never shown.
  const content = { bytes: 5, sha256: REV };
  const r1 = fsApprovalPayload({ class: 'replace', target: facts() }, caller, session, { content });
  assert.notEqual(payloadHash(r1), payloadHash(fsApprovalPayload({ class: 'replace', target: facts() }, caller, session, { content: { ...content, sha256: `sha256:${'c'.repeat(64)}` } })));
  assert.notEqual(payloadHash(r1), payloadHash(fsApprovalPayload({ class: 'replace', target: facts() }, caller, session)));
  const rs = fsApprovalSummary(r1);
  assert.match(rs.title, /Replace the contents of \/h\/x .*with 5 B of new content/);
  assert.ok(!JSON.stringify(rs).includes('sha256'));
  const mv = (to) => payloadHash(fsApprovalPayload({ class: 'move-replace', target: facts() }, caller, session, { to }));
  assert.notEqual(mv('/h/b'), mv('/h/c'));
});

test('direct human initiation: only a cookie login, no app identity, same origin and a bound UI nonce (Q4)', () => {
  const human = { principalKind: 'user', viaLoginCookie: true, appIdentity: false, shellSameOrigin: true, userActionNonceBindsThisOp: true };
  assert.equal(directHumanInitiation(human), true);
  for (const k of Object.keys(human)) {
    const v = { ...human, [k]: k === 'principalKind' ? 'instance' : k === 'appIdentity' ? true : false };
    assert.equal(directHumanInitiation(v), false, k);
  }
  for (const kind of ['instance', 'apiKey', 'operator', 'anonymous', 'system']) assert.equal(directHumanInitiation({ ...human, principalKind: kind }), false);
  assert.equal(directHumanInitiation({}), false, 'unknown facts: approval required');
});

const view = (over = {}) => ({ sessionId: 'j1', instanceId: 'com.example.a-1', kind: 'user', home: 'private', uid: 1000, callerInstance: 'T', ...over });
const bound = (s) => ({ binding: { terminalInstance: 'T', terminalSession: s, boundAt: 1 } });

test('context rule (§3.11): bound jump, nested, root, sidecar, unbound, none — fail closed', () => {
  assert.deepEqual(resolveFsContext('T', 'A', []), { context: 'terminal' });
  assert.deepEqual(resolveFsContext('T', 'A', [view({ callerInstance: 'OTHER' })]), { context: 'terminal' }, 'another Terminal\'s sessions do not count');
  assert.equal(resolveFsContext('T', 'B', [view(bound('B'))]).refused, 'context-unsupported', 'Stage A: a jump is unsupported');
  assert.equal(resolveFsContext('T', 'B', [view(bound('B'))], { jumpSupported: true }).context, 'jump');
  assert.deepEqual(resolveFsContext('T', 'A', [view(bound('B'))]), { context: 'terminal' }, 'a jump bound to another session');
  assert.equal(resolveFsContext('T', 'B', [view(bound('B')), view({ sessionId: 'j2', ...bound('B') })], { jumpSupported: true }).refused, 'context-unsupported');
  assert.equal(resolveFsContext('T', 'B', [view({ kind: 'root', ...bound('B') })], { jumpSupported: true }).refused, 'context-unsupported');
  assert.equal(resolveFsContext('T', 'B', [view({ kind: 'sidecar', ...bound('B') })], { jumpSupported: true }).refused, 'context-unsupported');
  assert.equal(resolveFsContext('T', 'A', [view()]).refused, 'context-unknown', 'an unbound jump: any session might host it');
  assert.equal(resolveFsContext('T', 'A', [view(bound('B')), view({ sessionId: 'j2' })]).refused, 'context-unknown');
  const forged = view({ binding: { terminalInstance: 'OTHER', terminalSession: 'A', boundAt: 1 } });
  assert.equal(resolveFsContext('T', 'A', [forged]).refused, 'context-unknown', 'a binding naming another instance binds nothing here');
});
