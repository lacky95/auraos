// The contract-suite harness (Phase 8 C, D97 A4; plan §3.5): what every module
// contract suite under test/contracts/ shares.
//
//   isolationGuard(name)   the isolation rule as a guard: from the moment it is
//                          installed, opening a socket (TCP, TLS, a Unix socket,
//                          UDP, a listening server, so also Valkey, Docker and
//                          HTTP) throws `contract-socket` and is recorded; the
//                          suite's last case fails if anything tried. A suite
//                          constructs only its module plus fakes of its ports.
//   contractCase(...)      a node:test case named `[<Module> contract] ...`;
//                          a case the caller lists in `gaps` runs as a todo
//                          (a known product gap, reported, never silently green)
//   assertPlain(value)     data-only boundary (D97 §5): JSON round-trips equal
//   keysOutside(kv, ...)   state ownership: keys a module wrote outside its own
//
// Template: test/ari-conformance/kit.mjs (5b E). Run via:
//   node tools/run-tests.mjs --only=core   (test/contracts/*.contract.test.mjs)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import net from 'node:net';

const GUARDED = [
  [net.Socket.prototype, 'connect', 'net.Socket#connect'],
  [net.Server.prototype, 'listen', 'net.Server#listen'],
  [dgram.Socket.prototype, 'bind', 'dgram.Socket#bind'],
  [dgram.Socket.prototype, 'send', 'dgram.Socket#send'],
];

/**
 * Installs the socket guard for the rest of this test process (one suite per
 * file) and registers its two cases: the guard refuses a socket (so a green
 * suite proves something), and, registered last by `finish()`, nothing in the
 * suite opened one.
 */
export function isolationGuard(name) {
  const attempts = [];
  for (const [proto, key, what] of GUARDED) {
    if (proto[key]?.__contractGuard) continue;
    const orig = proto[key];
    const guarded = function guardedSocket(...args) {
      const where = describeTarget(args);
      attempts.push(`${what}${where ? ` ${where}` : ''}`);
      const err = new Error(`contract isolation: ${what}${where ? ` to ${where}` : ''} refused (a contract suite runs its module over fakes only)`);
      err.code = 'contract-socket';
      throw err;
    };
    guarded.__contractGuard = true;
    guarded.__orig = orig;
    proto[key] = guarded;
  }
  const label = `[${name} contract]`;
  test(`${label} isolation: the harness refuses a socket (TCP and Unix)`, () => {
    const before = attempts.length;
    assert.throws(() => net.connect({ host: '127.0.0.1', port: 6379 }), (e) => e.code === 'contract-socket');
    assert.throws(() => net.connect({ path: '/var/run/docker.sock' }), (e) => e.code === 'contract-socket');
    attempts.splice(before);
  });
  return {
    attempts,
    /** Register the closing case: the whole suite opened no socket. */
    finish() {
      test(`${label} isolation: the suite opened no socket`, () => {
        assert.deepEqual(attempts, [], 'a contract suite must not reach Valkey, Docker or the network');
      });
    },
  };
}

function describeTarget(args) {
  const a = args[0];
  if (a && typeof a === 'object' && !Array.isArray(a)) return a.path ?? (a.port !== undefined ? `${a.host ?? 'localhost'}:${a.port}` : '');
  if (typeof a === 'number') return `${typeof args[1] === 'string' ? args[1] : 'localhost'}:${a}`;
  if (typeof a === 'string') return a;
  return '';
}

/**
 * A contract case. `gaps` maps a case key to the reason it is a known product
 * gap: the case still runs, as a todo, so the report shows it until it is fixed.
 */
export function caseFactory(name, gaps = {}) {
  const label = `[${name} contract]`;
  return function contractCase(key, title, fn) {
    const gap = gaps[key];
    test(`${label} ${title}${gap ? ' (known product gap)' : ''}`, gap ? { todo: gap } : {}, fn);
  };
}

/** Data-only boundary: the value survives a JSON round trip unchanged (no functions, Maps, class instances). */
export function assertPlain(value, what = 'value') {
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${what} is plain data`);
}

/** Keys the module wrote (through the KV fake) outside the given prefixes. */
export function keysOutside(kv, prefixes) {
  return [...new Set(kv.writes.map((w) => w.key))].filter((k) => !prefixes.some((p) => k.startsWith(p))).sort();
}

/** `fn` throws or rejects; the error, for further checks. Contracts promise one of the two per method. */
export async function failure(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a failure');
}
