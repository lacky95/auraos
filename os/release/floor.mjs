#!/usr/bin/env node
// The supported upgrade floor (owner D9 D #2 = C, option A for the alpha): ONE check for every supported upgrade
// path, so they refuse alike. A target names its floor twice at most: the signed release-meta `minFrom` (Normal
// releases, os/release-verify.mjs) and its tree's os/release/upgrade-floor.json; the higher one applies. A source
// below it is refused (code `min-from`, D105), and so is a source whose version cannot be read while a floor applies
// (fail closed). There is no bypass flag.
//
//   Normal activation      os/release/activate.mjs preflight (the target release's meta and tree)
//   Developer self-update  core updater/SelfUpdater.ts: its preflight and the updater script after the fetch, through
//                          the CLI below (`check-env`), with the target revision's floor file and both package.json
//   D121 switch            os/release/migrate-d121.mjs plan (the target release's meta and tree vs the legacy source)
//
//   node os/release/floor.mjs check-env     FROM_PKG, TO_PKG (package.json texts), TO_FLOOR (upgrade-floor.json text,
//                                           empty: none), TO_MIN_FROM (optional meta minFrom); exit 0 ok, 3 refused
//                                           (the message on stdout as one JSON line {ok, code, message})
// Dependency-free like release-verify.mjs: it runs in the updater container and the release ctl container.
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareSemver, isSemver } from '../release-verify.mjs';

/** The floor file, relative to a tree's root. */
export const FLOOR_FILE = 'os/release/upgrade-floor.json';
/** The D105 code every path refuses with. */
export const FLOOR_CODE = 'min-from';

export class FloorError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** The `minFrom` of a floor file's text; null for none (empty text). Throws `FloorError('invalid-floor')` when it is not one. */
export function parseFloor(text) {
  if (text === null || text === undefined || String(text).trim() === '') return null;
  let o;
  try { o = JSON.parse(text); } catch (e) { throw new FloorError('invalid-floor', `${FLOOR_FILE}: ${e.message}`); }
  if (!o || typeof o !== 'object' || !isSemver(o.minFrom)) throw new FloorError('invalid-floor', `${FLOOR_FILE}: minFrom is not a version`);
  return o.minFrom;
}

/** The floor file of a tree on disk (a release dir, a checkout); null when the tree has none. */
export function treeFloor(root) {
  let text;
  try { text = readFileSync(join(root, FLOOR_FILE), 'utf8'); } catch { return null; }
  return parseFloor(text);
}

/** The `version` of a package.json text; null when unreadable. */
export function packageVersion(text) {
  try { const v = JSON.parse(text)?.version; return isSemver(v) ? v : null; } catch { return null; }
}

/** The highest of the given floors (null/undefined ignored); null when none applies. */
export function effectiveFloor(...floors) {
  const valid = floors.filter((f) => f !== null && f !== undefined);
  for (const f of valid) if (!isSemver(f)) throw new FloorError('invalid-floor', `not a version: ${f}`);
  return valid.reduce((hi, f) => (hi === null || compareSemver(f, hi) > 0 ? f : hi), null);
}

/**
 * The refusal for an upgrade from `from` to `to` under `minFrom`, or null when it is supported.
 * `{ code: 'min-from', message, from, minFrom, to }`: the message names the source version, the floor and the way forward.
 */
export function floorRefusal({ from, to, minFrom }) {
  if (!minFrom) return null;
  const target = to ? `AuraOS ${to}` : 'this update';
  const way = `Update to AuraOS ${minFrom} or later first (the release that ran the one-shot migrations), then update again. Nothing was changed.`;
  if (!from || !isSemver(from)) {
    return { code: FLOOR_CODE, from: from ?? null, to: to ?? null, minFrom, message: `${target} updates only from AuraOS ${minFrom} or later, and this installation's version cannot be read: refused. ${way}` };
  }
  if (compareSemver(from, minFrom) >= 0) return null;
  return { code: FLOOR_CODE, from, to: to ?? null, minFrom, message: `This installation runs AuraOS ${from}; ${target} updates only from AuraOS ${minFrom} or later (the supported upgrade floor). ${way}` };
}

/** The CLI (`check-env`): the Developer-mode updater's check on a fetched revision. */
export function main(argv = process.argv.slice(2), env = process.env) {
  const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  if (argv[0] !== 'check-env') { process.stderr.write('usage: floor.mjs check-env (FROM_PKG, TO_PKG, TO_FLOOR, TO_MIN_FROM)\n'); return 64; }
  try {
    const minFrom = effectiveFloor(parseFloor(env.TO_FLOOR), env.TO_MIN_FROM || null);
    const r = floorRefusal({ from: packageVersion(env.FROM_PKG ?? ''), to: packageVersion(env.TO_PKG ?? ''), minFrom });
    out(r ? { ok: false, ...r } : { ok: true, minFrom });
    return r ? 3 : 0;
  } catch (e) {
    out({ ok: false, code: e.code ?? 'invalid-floor', message: `the target's upgrade floor is unreadable: ${e.message}. Refused; nothing was changed.` });
    return 3;
  }
}

const invoked = (() => { try { return process.argv[1] ? realpathSync(process.argv[1]) : null; } catch { return null; } })();
if (invoked && realpathSync(fileURLToPath(import.meta.url)) === invoked) process.exitCode = main();
