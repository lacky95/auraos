// Owner R-2 K1: the key-set audit (os/release/activate.mjs keyAuditPlan) and the host key commands
// (trustKey / revokeKey, used by os/release-ctl.sh trust-key|revoke-key). Every change of the trust set
// (the running release's os/release-keys/, the operator's aura/release/trusted-keys/) yields an audit
// event naming the keys; a change by hand is detected like one by the command; nothing invalid is written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import { ROOT, throwawayKey, tmp, write } from './release-fixtures.mjs';

const A = await import(join(ROOT, 'os/release/activate.mjs'));
const LAYOUT = await import(join(ROOT, 'os/release/layout.mjs'));

/** Runs the plan and commits it (what the shell does after recording the events). */
const audit = (data, o) => { const p = A.keyAuditPlan(data, o); A.writeKeyAuditRecord(data, p.record); return p.events; };

function setup() {
  const data = tmp('keyaudit-data-');
  const tree = tmp('keyaudit-tree-');
  const k1 = throwawayKey();
  write(tree, `os/release-keys/aura-${k1.keyId}.pub`, k1.pem);
  return { data, tree, k1 };
}

test('the first run records a baseline (release.keys-baseline), the next run with no change records nothing', () => {
  const { data, tree, k1 } = setup();
  const ev = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.deepEqual(ev.map((e) => e.action), ['release.keys-baseline']);
  assert.deepEqual(ev[0].detail.releaseKeys.keys, [k1.keyId]);
  assert.deepEqual(ev[0].detail.operatorKeys.keys, []);
  assert.ok(existsSync(LAYOUT.layout(data).keyAudit));
  assert.deepEqual(audit(data, { trustedTree: tree, releaseId: 'r1' }), []);
});

test('a release that adds a successor key: release.keys-changed names it and both releases', () => {
  const { data, tree, k1 } = setup();
  audit(data, { trustedTree: tree, releaseId: 'r1' });
  const tree2 = tmp('keyaudit-tree2-');
  const k2 = throwawayKey();
  write(tree2, `os/release-keys/aura-${k1.keyId}.pub`, k1.pem);
  write(tree2, `os/release-keys/e2e-${k2.keyId}.pub`, k2.pem);
  const ev = audit(data, { trustedTree: tree2, releaseId: 'r2' });
  assert.deepEqual(ev.map((e) => e.action), ['release.keys-changed']);
  assert.deepEqual(ev[0].detail.added.map((k) => k.keyId), [k2.keyId]);
  assert.equal(ev[0].detail.release, 'r2');
  assert.equal(ev[0].detail.previousRelease, 'r1');
  assert.deepEqual(ev[0].detail.removed, []);
  // the rollback to r1 removes it again: audited too
  const back = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.deepEqual(back.map((e) => e.action), ['release.keys-changed']);
  assert.deepEqual(back[0].detail.removed.map((k) => k.keyId), [k2.keyId]);
});

test('a key revoked by a release (os/release-keys/revoked.txt) is audited as revoked', () => {
  const { data, tree, k1 } = setup();
  audit(data, { trustedTree: tree, releaseId: 'r1' });
  write(tree, 'os/release-keys/revoked.txt', `# compromised\n${k1.keyId}\n`);
  const ev = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.deepEqual(ev[0].action, 'release.keys-changed');
  assert.deepEqual(ev[0].detail.revoked, [k1.keyId]);
});

test('a key written into trusted-keys BY HAND (no command) is audited as release.trusted-keys', () => {
  const { data, tree } = setup();
  audit(data, { trustedTree: tree, releaseId: 'r1' });
  const kc = throwawayKey();
  write(LAYOUT.layout(data).trustedKeys, `e2e-${kc.keyId}.pub`, kc.pem);
  const ev = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.deepEqual(ev.map((e) => e.action), ['release.trusted-keys']);
  assert.deepEqual(ev[0].detail.added.map((k) => k.keyId), [kc.keyId]);
  assert.deepEqual(ev[0].detail.hostCommands, []);
  // then revoked by hand (echo id >> revoked.txt, as the e2e harness does)
  writeFileSync(join(LAYOUT.layout(data).trustedKeys, 'revoked.txt'), `${kc.keyId}\n`);
  const ev2 = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.deepEqual(ev2.map((e) => e.action), ['release.trusted-keys']);
  assert.deepEqual(ev2[0].detail.revoked, [kc.keyId]);
  assert.deepEqual(ev2[0].detail.revokedNow, [kc.keyId]);
  // removing the revocation is audited as unrevoked
  rmSync(join(LAYOUT.layout(data).trustedKeys, 'revoked.txt'));
  const ev3 = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.deepEqual(ev3[0].detail.unrevoked, [kc.keyId]);
});

test('the host commands: trustKey/revokeKey write the files and keys.log; the audit names the operator and reason', () => {
  const { data, tree } = setup();
  audit(data, { trustedTree: tree, releaseId: 'r1' });
  const kc = throwawayKey();
  const t = A.trustKey(data, { pem: kc.pem, by: 'alice', reason: 'internal signer' });
  assert.equal(t.keyId, kc.keyId);
  const ev = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.deepEqual(ev[0].detail.added.map((k) => k.keyId), [kc.keyId]);
  assert.equal(ev[0].detail.hostCommands.length, 1);
  assert.deepEqual([ev[0].detail.hostCommands[0].op, ev[0].detail.hostCommands[0].by, ev[0].detail.hostCommands[0].reason], ['trust-key', 'alice', 'internal signer']);
  const r = A.revokeKey(data, { ref: kc.fingerprint.toUpperCase(), by: 'alice', reason: 'lost\nlaptop' });
  assert.deepEqual(r, { keyId: kc.keyId, already: false });
  assert.match(readFileSync(join(LAYOUT.layout(data).trustedKeys, 'revoked.txt'), 'utf8'), new RegExp(`^${kc.keyId} # lost laptop\\n$`));
  const ev2 = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.deepEqual(ev2[0].detail.revoked, [kc.keyId]);
  assert.equal(ev2[0].detail.hostCommands.length, 1, 'only the commands since the last audit');
  assert.equal(ev2[0].detail.hostCommands[0].op, 'revoke-key');
  // a second revoke changes no file but is still a host command: audited (already: true)
  assert.equal(A.revokeKey(data, { ref: kc.keyId }).already, true);
  const ev3 = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.deepEqual(ev3.map((e) => e.action), ['release.trusted-keys']);
  assert.equal(ev3[0].detail.hostCommands[0].already, true);
  // a revoked key is never trusted again; nothing is written
  assert.throws(() => A.trustKey(data, { pem: kc.pem }), /revoked/);
  assert.deepEqual(audit(data, { trustedTree: tree, releaseId: 'r1' }), []);
});

test('trustKey refuses what is not an Ed25519 public key and writes nothing; revokeKey refuses a bad id', () => {
  const { data } = setup();
  assert.throws(() => A.trustKey(data, { pem: 'not a key' }), /PEM/);
  assert.equal(existsSync(LAYOUT.layout(data).trustedKeys), false);
  assert.equal(existsSync(LAYOUT.layout(data).keysLog), false);
  assert.throws(() => A.revokeKey(data, { ref: 'zz' }), /not a key id/);
});

test('a file that does not parse is listed as invalid (never skipped silently), and its removal is a change', () => {
  const { data, tree } = setup();
  audit(data, { trustedTree: tree, releaseId: 'r1' });
  write(LAYOUT.layout(data).trustedKeys, 'broken.pub', 'garbage');
  const ev = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.deepEqual(ev[0].detail.invalid.map((x) => x.file), ['broken.pub']);
  rmSync(join(LAYOUT.layout(data).trustedKeys, 'broken.pub'));
  assert.deepEqual(audit(data, { trustedTree: tree, releaseId: 'r1' }).map((e) => e.action), ['release.trusted-keys']);
});

test('the record is written only by writeKeyAuditRecord: a plan alone (the rows not yet recorded) re-audits next time', () => {
  const { data, tree } = setup();
  audit(data, { trustedTree: tree, releaseId: 'r1' });
  const kc = throwawayKey();
  write(LAYOUT.layout(data).trustedKeys, `x-${kc.keyId}.pub`, kc.pem);
  assert.equal(A.keyAuditPlan(data, { trustedTree: tree, releaseId: 'r1' }).events.length, 1);
  assert.equal(A.keyAuditPlan(data, { trustedTree: tree, releaseId: 'r1' }).events.length, 1, 'still pending');
});

test('a shrunk keys.log is read from the start and flagged', () => {
  const { data, tree } = setup();
  const kc = throwawayKey();
  A.trustKey(data, { pem: kc.pem });
  audit(data, { trustedTree: tree, releaseId: 'r1' });
  writeFileSync(LAYOUT.layout(data).keysLog, '');
  const ev = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.equal(ev[0].action, 'release.trusted-keys');
  assert.equal(ev[0].detail.logTruncated, true);
});

test('trustKey never stores a private key, and writes the canonical public key (not the text as given)', () => {
  const { data } = setup();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.throws(() => A.trustKey(data, { pem: priv }), /PRIVATE/);
  assert.equal(existsSync(LAYOUT.layout(data).trustedKeys), false);
  const pub = publicKey.export({ type: 'spki', format: 'pem' });
  const t = A.trustKey(data, { pem: `junk before\n${pub}junk after\n` });
  assert.equal(readFileSync(join(LAYOUT.layout(data).trustedKeys, t.file), 'utf8'), pub);
});

test('trustKey refuses a key the running release revoked (os/release-keys/revoked.txt)', () => {
  const { data, tree } = setup();
  const kc = throwawayKey();
  write(tree, 'os/release-keys/revoked.txt', `${kc.keyId}\n`);
  assert.throws(() => A.trustKey(data, { pem: kc.pem, trustedTree: tree }), /revoked/);
});

test('keys.log: only whole lines, known fields, at most 50 entries per row (the rest counted)', () => {
  const { data, tree } = setup();
  audit(data, { trustedTree: tree, releaseId: 'r1' });
  const f = LAYOUT.layout(data).keysLog;
  let text = '';
  for (let i = 0; i < 60; i++) text += `${JSON.stringify({ at: 'x', op: 'trust-key', by: 'h'.repeat(500), nested: { a: { b: { c: 1 } } } })}\n`;
  writeFileSync(f, `${text}{"op":"partial`);
  const ev = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.equal(ev[0].detail.hostCommands.length, 50);
  assert.equal(ev[0].detail.moreHostCommands, 10);
  assert.equal(ev[0].detail.hostCommands[0].by.length, 200);
  assert.equal('nested' in ev[0].detail.hostCommands[0], false);
  appendFileSync(f, '"}\n');
  const ev2 = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.equal(ev2[0].detail.hostCommands.length, 1, 'the partial line is read once it is complete');
});

test('the record keeps the recent events (they survive a data restore of the audit stream)', () => {
  const { data, tree } = setup();
  audit(data, { trustedTree: tree, releaseId: 'r1' });
  const kc = throwawayKey();
  A.trustKey(data, { pem: kc.pem });
  audit(data, { trustedTree: tree, releaseId: 'r1' });
  const rec = JSON.parse(readFileSync(LAYOUT.layout(data).keyAudit, 'utf8'));
  assert.deepEqual(rec.recent.map((e) => e.action), ['release.keys-baseline', 'release.trusted-keys']);
});

test('the plan id comes from the input, not the clock: a retry (record not advanced) repeats it; a change makes a new one', () => {
  const { data, tree } = setup();
  audit(data, { trustedTree: tree, releaseId: 'r1' });
  const kc = throwawayKey();
  write(LAYOUT.layout(data).trustedKeys, `x-${kc.keyId}.pub`, kc.pem);
  const p1 = A.keyAuditPlan(data, { trustedTree: tree, releaseId: 'r1', now: new Date('2026-01-01T00:00:00Z') });
  const p2 = A.keyAuditPlan(data, { trustedTree: tree, releaseId: 'r1', now: new Date('2026-06-01T00:00:00Z') });
  assert.match(p1.planId, /^[0-9a-f]{16}$/);
  assert.equal(p2.planId, p1.planId, 'the retry writes the same plan id');
  A.writeKeyAuditRecord(data, p2.record);
  A.trustKey(data, { pem: throwawayKey().pem });
  assert.notEqual(A.keyAuditPlan(data, { trustedTree: tree, releaseId: 'r1' }).planId, p1.planId);
});

test('nothing changed: the plan has no record and the record file is not rewritten; a rename alone (no event) is recorded', () => {
  const { data, tree, k1 } = setup();
  audit(data, { trustedTree: tree, releaseId: 'r1' });
  const f = LAYOUT.layout(data).keyAudit;
  const before = readFileSync(f, 'utf8');
  const p = A.keyAuditPlan(data, { trustedTree: tree, releaseId: 'r1', now: new Date('2030-01-01T00:00:00Z') });
  assert.deepEqual([p.events, p.record], [[], null]);
  A.writeKeyAuditRecord(data, p.record);
  assert.equal(readFileSync(f, 'utf8'), before, 'not rewritten');
  rmSync(join(tree, `os/release-keys/aura-${k1.keyId}.pub`));
  write(tree, `os/release-keys/renamed-${k1.keyId}.pub`, k1.pem);
  const r = A.keyAuditPlan(data, { trustedTree: tree, releaseId: 'r1' });
  assert.deepEqual(r.events, [], 'same key: no event');
  assert.ok(r.record, 'but the record follows the file name');
});

test('trustKey refuses while a revoked.txt (operator or release) does not parse: the revoked ids are unknown', () => {
  const { data, tree } = setup();
  write(LAYOUT.layout(data).trustedKeys, 'revoked.txt', 'not-a-key-id\n');
  assert.throws(() => A.trustKey(data, { pem: throwawayKey().pem, trustedTree: tree }), (e) => e.code === 'bad-revoked' && /operator/.test(e.message));
  assert.equal(existsSync(LAYOUT.layout(data).keysLog), false, 'nothing written');
  rmSync(join(LAYOUT.layout(data).trustedKeys, 'revoked.txt'));
  write(tree, 'os/release-keys/revoked.txt', 'zz\n');
  assert.throws(() => A.trustKey(data, { pem: throwawayKey().pem, trustedTree: tree }), (e) => e.code === 'bad-revoked' && /release-keys/.test(e.message));
  assert.equal(existsSync(LAYOUT.layout(data).keysLog), false, 'nothing written');
});

test('a private key placed by hand as *.pub: listed invalid by the audit, and the trust set fails closed', () => {
  const { data, tree } = setup();
  audit(data, { trustedTree: tree, releaseId: 'r1' });
  const priv = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  write(LAYOUT.layout(data).trustedKeys, 'oops.pub', priv);
  const ev = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.deepEqual(ev[0].detail.invalid.map((x) => [x.file, /PRIVATE/.test(x.reason)]), [['oops.pub', true]]);
  assert.deepEqual(ev[0].detail.added, []);
  assert.throws(() => A.currentTrust(data, tree), (e) => e.code === 'bad-key', 'verification refuses, never derives the public key');
});

test('keys.log left without a trailing newline (hand edit): the next command starts a new line', () => {
  const { data, tree } = setup();
  audit(data, { trustedTree: tree, releaseId: 'r1' });
  writeFileSync(LAYOUT.layout(data).keysLog, '{"op":"hand","by":"bob"}');
  A.trustKey(data, { pem: throwawayKey().pem, by: 'alice' });
  const ev = audit(data, { trustedTree: tree, releaseId: 'r1' });
  assert.deepEqual(ev[0].detail.hostCommands.map((c) => c.by), ['bob', 'alice']);
});
