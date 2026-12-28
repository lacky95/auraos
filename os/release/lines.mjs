#!/usr/bin/env node
// Release lines (owner decision 2026-12-28): THE one resolver of `release.yaml`, used by install.sh (through
// os/install/installer.mjs), the release builder, the updater, the shell's routes (`aura update`, Settings) and
// tools/release. No other parser and no other selection.
//
// A line is a branch `release/rc<number>`; `main` (type default) recommends one published version. The manifest
// `release.yaml` in the root of the branch says what cannot be derived:
//
//   schemaVersion: 1             schemaVersion: 1
//   line: rc10                   line: main
//   type: release                type: default
//   series: 0.1                  serial: 7
//   state: tracking              latest: { … }      (the state and successor shown for main are its line's)
//   serial: 3
//   latest: { version: 0.1.0-alpha.rc.10, qualification: candidate, tag: v0.1.0-alpha.rc.10,
//             commit: <hash>, tree: <hash>, metaDigest: sha256:<hex> }     (or null: nothing published yet)
//   successor: null
//   switchFrom: [rc9]
//
// A manifest is a CLAIM. It counts only when
//  - an annotated tag `line/<line>/<serial>` on a commit of the branch carries a document signed for exactly that
//    commit and tree (its own signature domain; the keys, revocation and rotation of the releases), and the manifest
//    at the head of the branch is byte for byte the one of that commit;
//  - no newer signed manifest exists in the source, and none was accepted here before (aura/release/lines.json);
//  - the release tag it names as `latest` verifies as a release (os/release-verify.mjs) and has that version, commit,
//    tree, metadata digest and qualification, and belongs to the line.
// Everything else is an error with a code: shown as unknown, and refused for updates (no fallback).
//
//   node lines.mjs list --data D --trusted T --url URL                 every line, as JSON (the interface for agents)
//        --stored instead of --url: the copy the last build fetched, without the network (`readAt` null: not current)
//   node lines.mjs plan --data D --trusted T --url URL [--line L]      what an update would install; exit 3 = refused
//        --infra FILE (list, plan): the D94 inputs of core releaseBuildInfra (proxy, mirror, credentials, client
//        certificates), as the builder takes them; the caller removes their dir
//   node lines.mjs check --data D --trusted T --to R --line L          right before a switch: may this installation take release R in L?
//
// Not copied into the host recovery image (it needs os/infra/config.mjs), so activate.mjs never imports it.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseYaml } from '../infra/config.mjs';
import { isMainModule } from '../main-module.mjs';
import {
  ARMOR_SIG, ReleaseVerifyError, annotatedMessage, armor, chainTrust, compareSemver, dearmor, git, isSemver, listReleaseTags,
  maturityOfVersion, meetsMaturity, parseArgs, resolveCommit, selectRelease, seriesOf, tryGit, verifySignature, verifyTagWithChain,
  LINE_SIG_DOMAIN,
} from '../release-verify.mjs';
import { FLOOR_FILE, FloorError, effectiveFloor, floorRefusal, packageVersion, parseFloor } from './floor.mjs';
import { currentTrust, readPointer, readRelease } from './activate.mjs';
import { writeJsonDurable } from './durable.mjs';
import { LINE_NAME_RE, layout } from './layout.mjs';
import { infraGitEnv, infraInputs } from './infra-git.mjs';
import { fetchFailure, localUploadPack, plainText, run, shownUrl } from './proc.mjs';

export const MANIFEST_FILE = 'release.yaml';
export const MANIFEST_MAX_BYTES = 8192;
export { LINE_SIG_DOMAIN };
export const ARMOR_LINE = 'AURAOS RELEASE LINE';
export const DEFAULT_LINE = 'main';
export const LINE_STATES = Object.freeze(['tracking', 'frozen', 'maintenance', 'eol']);
export const QUALIFICATIONS = Object.freeze(['candidate', 'release']);
/** What every fetch of a release source takes besides the tags: main and the canonical line branches (a glob: no remote name is passed to git). */
export const SOURCE_REFSPECS = Object.freeze(['+refs/heads/main:refs/heads/main', '+refs/heads/release/rc*:refs/heads/release/rc*']);
const MAX_LINES = 200;

export class LineError extends Error { constructor(code, message) { super(message); this.code = code; } }
const refuse = (code, message) => { throw new LineError(code, message); };

const NO_LINE_YET = 'this installation follows no release line yet: aura update --list shows them, and aura update --line <name> chooses one';


/**
 * A build on an installation without a line (0.0.x, an unsigned one; also the target of a D121 migration, built on the
 * legacy volume, where no `aura update` exists): it chooses nothing, and says what to add to the same command.
 */
function noLineForBuild(res) {
  const open = res.rows.filter((r) => r.type === 'release' && !r.error && r.latest && r.state !== 'eol');
  const main = res.rows.find((r) => r.type === 'default' && !r.error && r.latest);
  const own = main && open.find((r) => r.line === main.originLine);
  const named = own ? [{ line: own.line, version: main.latest.version }] : open.map((r) => ({ line: r.line, version: r.latest.version }));
  const why = 'this installation follows no release line yet, and a build does not choose one';
  if (!named.length) return `${why}. The source has no line to choose now: ${res.rows.map((r) => `${r.line}: ${r.error?.code ?? r.state ?? 'nothing published'}`).join(', ')}`;
  return `${why}. Run the same command again with the exact version: ${named.map((n) => `--ref v${n.version} (line ${n.line}${own ? ', recommended by main' : ''})`).join(' or ')}. `
    + `In a running AuraOS with \`aura update\`: ${named.map((n) => `aura update --line ${n.line}`).join(' or ')}`;
}

const isChoice = (l) => l === DEFAULT_LINE || (typeof l === 'string' && LINE_NAME_RE.test(l));
export const branchOf = (line) => (line === DEFAULT_LINE ? DEFAULT_LINE : `release/${line}`);
export const lineTag = (line, serial) => `line/${line}/${serial}`;
const rcOf = (line) => Number(line.slice(2));

/** What a version says about itself: `{ qualification: candidate|release|null, rc: number|null }` (null: any other form). */
export function identityOf(version) {
  const pre = isSemver(version) && version.includes('-') ? version.slice(version.indexOf('-') + 1) : '';
  const rc = /^(?:[a-z]+\.)?rc\.([1-9]\d*)(?:\.(?:0|[1-9]\d*))?$/.exec(pre);
  if (rc) return { qualification: 'candidate', rc: Number(rc[1]) };
  return { qualification: /^(?:[a-z]+\.)?release$/.test(pre) ? 'release' : null, rc: null };
}

// ── the manifest ────────────────────────────────────────────────────────────

const HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FIELDS = {
  default: ['schemaVersion', 'line', 'type', 'serial', 'latest'],
  release: ['schemaVersion', 'line', 'type', 'series', 'state', 'serial', 'latest', 'successor', 'switchFrom'],
};
const LATEST_FIELDS = ['version', 'qualification', 'tag', 'commit', 'tree', 'metaDigest'];

function exactFields(o, fields, what) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) refuse('manifest-invalid', `${what} is not a mapping`);
  const extra = Object.keys(o).filter((k) => !fields.includes(k));
  if (extra.length) refuse('manifest-invalid', `${what}: unknown field ${extra.map((k) => JSON.stringify(k)).join(', ')}`);
  const missing = fields.filter((k) => !Object.hasOwn(o, k));
  if (missing.length) refuse('manifest-invalid', `${what}: missing ${missing.join(', ')}`);
}

/** Parses and validates a manifest's bytes for the branch of `line`. Throws `LineError('manifest-invalid')`. */
export function parseManifest(bytes, line) {
  const bad = (m) => refuse('manifest-invalid', `${MANIFEST_FILE} of ${line}: ${m}`);
  const text = Buffer.from(bytes).toString('utf8');
  if (Buffer.byteLength(text) > MANIFEST_MAX_BYTES) bad(`larger than ${MANIFEST_MAX_BYTES} bytes`);
  // Plain ASCII, and no key the parser's plain objects would swallow.
  if (/[^\n\x20-\x7e]/.test(text) || text.includes('__proto__')) bad('characters that are not allowed');
  let m;
  try { m = parseYaml(text); } catch (e) { bad(e.message); }
  if (!m || typeof m !== 'object' || Array.isArray(m)) bad('not a mapping');
  if (m.schemaVersion !== 1) bad(`schemaVersion ${JSON.stringify(m.schemaVersion)} is not known here`);
  const type = line === DEFAULT_LINE ? 'default' : 'release';
  if (m.type !== type) bad(`type must be ${type}`);
  exactFields(m, FIELDS[type], MANIFEST_FILE);
  if (m.line !== line) bad(`it names line ${JSON.stringify(m.line)}, the branch is ${branchOf(line)}`);
  if (!Number.isSafeInteger(m.serial) || m.serial < 1) bad('serial must be a positive number');
  if (m.latest !== null) {
    exactFields(m.latest, LATEST_FIELDS, 'latest');
    const l = m.latest;
    if (!isSemver(l.version)) bad('latest.version is not a version');
    if (!QUALIFICATIONS.includes(l.qualification)) bad(`latest.qualification must be ${QUALIFICATIONS.join(' or ')}`);
    if (l.tag !== `v${l.version}`) bad('latest.tag must be v + latest.version');
    if (!HASH.test(l.commit) || !HASH.test(l.tree)) bad('latest.commit and latest.tree must be full hashes');
    if (!/^sha256:[0-9a-f]{64}$/.test(l.metaDigest)) bad('latest.metaDigest must be sha256:<64 hex>');
  }
  if (type === 'release') {
    if (typeof m.series !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(m.series)) bad('series must be major.minor');
    if (!LINE_STATES.includes(m.state)) bad(`state must be one of ${LINE_STATES.join(', ')}`);
    if (m.successor !== null && (!LINE_NAME_RE.test(m.successor) || m.successor === line)) bad('successor must be another line or null');
    if (!Array.isArray(m.switchFrom) || !m.switchFrom.every((l) => typeof l === 'string' && LINE_NAME_RE.test(l) && l !== line)) bad('switchFrom must be a list of other lines');
  }
  return m;
}

/** The manifest bytes in a commit's root, or null. A regular file of a sane size only. */
export function manifestBytes(repo, commit) {
  const entry = git(repo, ['ls-tree', '-z', '--full-tree', commit, '--', MANIFEST_FILE]).split('\0')[0];
  if (!entry) return null;
  const [mode, type, sha] = entry.split('\t')[0].split(' ');
  if (type !== 'blob' || mode !== '100644') refuse('manifest-invalid', `${MANIFEST_FILE} is not a regular file`);
  if (Number(git(repo, ['cat-file', '-s', sha])) > MANIFEST_MAX_BYTES) refuse('manifest-invalid', `${MANIFEST_FILE} is larger than ${MANIFEST_MAX_BYTES} bytes`);
  return git(repo, ['cat-file', 'blob', sha], { buffer: true });
}

// ── the signature of a manifest commit ──────────────────────────────────────

const DOC_FIELDS = ['v', 'product', 'line', 'serial', 'commit', 'gitTree', 'signedAt', 'keyId'];

/** The document a manifest tag carries; sign it with domain LINE_SIG_DOMAIN. */
export const lineDocument = ({ line, serial, commit, gitTree, keyId, signedAt = new Date().toISOString().replace(/\.\d+Z$/, 'Z') }) =>
  Buffer.from(`${JSON.stringify({ v: 1, product: 'auraos', line, serial, commit, gitTree, signedAt, keyId })}\n`);

export const lineTagMessage = (docBytes, sigBytes) => {
  const d = JSON.parse(Buffer.from(docBytes).toString('utf8'));
  return `AuraOS release line ${d.line}, manifest ${d.serial}\n\n${armor(ARMOR_LINE, docBytes)}${armor(ARMOR_SIG, sigBytes)}`;
};

// @security-control inv.release-line-authentic (the signature of a manifest commit)
/** Verifies the tag of manifest `serial` of `line`: `{ commit, gitTree, keyId }`. */
export function verifyLineTag(repo, line, serial, trust) {
  const name = lineTag(line, serial);
  const msg = annotatedMessage(repo, `refs/tags/${name}`);
  if (msg === null) refuse('manifest-unsigned', `manifest ${serial} of ${line} has no signed tag ${name}`);
  const docBytes = dearmor(msg, ARMOR_LINE);
  if (!docBytes) refuse('manifest-unsigned', `${name} carries no signed line document`);
  const { key } = verifySignature(docBytes, dearmor(msg, ARMOR_SIG), trust, { domain: LINE_SIG_DOMAIN, what: `manifest of ${line}` });
  let d;
  try { d = JSON.parse(docBytes.toString('utf8')); } catch { refuse('manifest-mismatch', `${name}: the signed document is not JSON`); }
  exactFields(d, DOC_FIELDS, name);
  const { commit, gitTree } = resolveCommit(repo, `refs/tags/${name}`);
  const want = { v: 1, product: 'auraos', line, serial, commit, gitTree, keyId: key.keyId };
  for (const [k, v] of Object.entries(want)) if (d[k] !== v) refuse('manifest-mismatch', `${name}: the signed ${k} is ${JSON.stringify(d[k])}, not ${JSON.stringify(v)}`);
  return { commit, gitTree, keyId: key.keyId };
}

/** The serials of a line's manifest tags in the source, newest first (not verified). */
export const lineSerials = (repo, line) => (tryGit(repo, ['for-each-ref', '--format=%(refname)', `refs/tags/line/${line}/`]) ?? '').split('\n')
  .map((r) => /\/([1-9]\d{0,14})$/.exec(r)?.[1]).filter(Boolean).map(Number).sort((a, b) => b - a);

// ── the serials accepted here ───────────────────────────────────────────────

/** `aura/release/lines.json`: `{ v: 1, lines: { <line>: { serial, commit } } }`; unreadable = refused, never "none yet". */
export function readAccepted(dataRoot) {
  const file = layout(dataRoot).lines;
  if (!existsSync(file)) return {};
  try {
    const r = JSON.parse(readFileSync(file, 'utf8'));
    const ok = r?.v === 1 && r.lines && typeof r.lines === 'object' && Object.entries(r.lines).every(([l, x]) => isChoice(l) && Number.isSafeInteger(x?.serial) && HASH.test(x?.commit));
    if (ok) return r.lines;
  } catch { /* below */ }
  return refuse('lines-record', `${file} is not readable: which manifests this installation accepted is unknown`);
}

/** Remembers the manifests a selection used (serials only rise). The caller holds the activation lock. */
export function acceptManifests(dataRoot, manifests) {
  const lines = { ...readAccepted(dataRoot) };
  for (const m of manifests) if (!lines[m.line] || m.serial > lines[m.line].serial) lines[m.line] = { serial: m.serial, commit: m.commit };
  mkdirSync(join(layout(dataRoot).lines, '..'), { recursive: true });
  writeJsonDurable(layout(dataRoot).lines, { v: 1, lines });
}

// ── the resolver ────────────────────────────────────────────────────────────

const asError = (e) => {
  if (e instanceof LineError || e instanceof ReleaseVerifyError) return { code: e.code, message: plainText(e.message) };
  throw e;
};
const fits = (row, version) => {
  const { rc } = identityOf(version);
  return seriesOf(version) === row.series && (rc === null || rc === rcOf(row.line));
};

/** `latest` against its release tag: the verified version, or a named refusal. */
function verifyLatest(repo, l, trust) {
  if (tryGit(repo, ['cat-file', '-t', `refs/tags/${l.tag}`]) === null) refuse('latest-missing', `the source has no tag ${l.tag}`);
  const r = verifyTagWithChain(repo, l.tag, trust);
  const got = { commit: r.commit, tree: r.gitTree, metaDigest: r.metaDigest, qualification: identityOf(r.meta.version).qualification };
  for (const [k, v] of Object.entries(got)) if (l[k] !== v) refuse('latest-mismatch', `the manifest says ${k} ${l[k]} for ${l.tag}, the signed release has ${v ?? 'none'}`);
}

// @security-control inv.release-line-authentic (a manifest that does not count is an error, never a guess)
function readLine(repo, line, trust, accepted) {
  const row = {
    line, type: line === DEFAULT_LINE ? 'default' : 'release', series: null, state: null, serial: null, successor: null, switchFrom: null,
    latest: null, originLine: null, newest: { candidate: null, release: null }, notAnnounced: null, manifest: false, commit: null, error: null,
  };
  try {
    const head = resolveCommit(repo, `refs/heads/${branchOf(line)}`).commit;
    let bytes;
    try { bytes = manifestBytes(repo, head); } catch (e) { row.manifest = true; throw e; }
    if (!bytes) refuse('no-manifest', `branch ${branchOf(line)} has no ${MANIFEST_FILE}`);
    row.manifest = true;
    const m = parseManifest(bytes, line);
    const signed = verifyLineTag(repo, line, m.serial, trust);
    if (tryGit(repo, ['merge-base', '--is-ancestor', signed.commit, head]) === null) refuse('manifest-mismatch', `manifest ${m.serial} of ${line} was signed on a commit that is not on ${branchOf(line)}`);
    if (!manifestBytes(repo, signed.commit)?.equals(bytes)) refuse('manifest-unsigned', `the ${MANIFEST_FILE} at the head of ${branchOf(line)} is not the signed manifest ${m.serial} (unverified change)`);
    const known = Object.hasOwn(accepted, line) ? accepted[line] : null;
    const newer = lineSerials(repo, line).filter((s) => s > m.serial).find((s) => { try { return verifyLineTag(repo, line, s, trust); } catch (e) { asError(e); return false; } });
    if (newer || (known && (m.serial < known.serial || (m.serial === known.serial && signed.commit !== known.commit)))) {
      refuse('manifest-replayed', `manifest ${m.serial} of ${line} is not the newest one (${newer ? `${newer} is signed in the source` : `${known.serial} was accepted here`})`);
    }
    Object.assign(row, { series: m.series ?? null, state: m.state ?? null, serial: m.serial, successor: m.successor ?? null, switchFrom: m.switchFrom ?? null, commit: signed.commit });
    if (m.latest) {
      if (row.type === 'release' && !fits(row, m.latest.version)) refuse('latest-mismatch', `${m.latest.version} does not belong to ${line} (${m.series})`);
      verifyLatest(repo, m.latest, trust);
      row.latest = m.latest;
    }
  } catch (e) { row.error = asError(e); }
  return row;
}

/** The newest verified versions of a line up to `latest`, and the newest one its manifest does not announce. */
function readVersions(repo, row, trust) {
  for (const tag of listReleaseTags(repo)) {
    const version = tag.slice(1);
    if (!fits(row, version)) continue;
    const announced = row.latest && compareSemver(version, row.latest.version) <= 0;
    const { qualification } = identityOf(version);
    if (announced ? (!qualification || row.newest[qualification]) : row.notAnnounced) continue;
    try { verifyTagWithChain(repo, tag, trust); } catch (e) { asError(e); continue; }
    if (announced) row.newest[qualification] = version; else row.notAnnounced = version;
  }
}

/**
 * Every line of a fetched source: `{ rows, trust, anyManifest }`. A row has `error: { code, message }` when its
 * manifest does not count; nothing of it is used then. `accepted`: readAccepted (the replay floor).
 */
export function resolveLines(repo, { trust: base, accepted = {} }) {
  const { trust } = chainTrust(repo, base);
  const names = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads/']).split('\n').map((r) => r.slice('refs/heads/'.length))
    .map((b) => (b === DEFAULT_LINE ? b : b.startsWith('release/') && LINE_NAME_RE.test(b.slice(8)) ? b.slice(8) : null)).filter(Boolean)
    .sort((a, b) => (a === DEFAULT_LINE ? -1 : b === DEFAULT_LINE ? 1 : rcOf(b) - rcOf(a)));
  if (names.length > MAX_LINES) refuse('too-many-lines', `the source has ${names.length} line branches`);
  const rows = names.map((n) => readLine(repo, n, trust, accepted));
  const main = rows.find((r) => r.line === DEFAULT_LINE);
  const lines = rows.filter((r) => r !== main);
  // Two lines cannot both be the tracked one, nor own the same versions: neither counts then.
  const clash = (of, code, text) => {
    const named = lines.filter((r) => r.series !== null && of(r) !== null);
    for (const r of named) {
      const same = named.filter((x) => of(x) === of(r));
      if (same.length > 1) r.error ??= { code, message: `${same.map((x) => x.line).join(' and ')} ${text}` };
    }
  };
  clash((r) => (r.state === 'tracking' ? 'tracking' : null), 'two-tracking', 'both say they are tracking: at most one line is');
  clash((r) => r.series, 'series-conflict', 'have the same major.minor');
  for (const r of lines) if (!r.error) readVersions(repo, r, trust);
  if (main && !main.error && main.latest) {
    const origin = lines.find((r) => r.series !== null && fits(r, main.latest.version));
    if (!origin) main.error = { code: 'origin-unknown', message: `no line has a valid manifest for ${main.latest.version}, which main recommends` };
    else {
      Object.assign(main, { originLine: origin.line, state: origin.state, successor: origin.successor });
      if (origin.error) main.error = { code: origin.error.code, message: `main recommends ${main.latest.version} of ${origin.line}: ${origin.error.message}` };
      else if (!origin.latest || compareSemver(main.latest.version, origin.latest.version) > 0) {
        main.error = { code: 'main-disagrees', message: `main recommends ${main.latest.version}, but ${origin.line} announces ${origin.latest?.version ?? 'nothing'}` };
      }
    }
  }
  return { rows, trust, anyManifest: rows.some((r) => r.manifest) };
}

/** The line an installation follows: the saved one, else the one its running signed version belongs to, else null. */
export function installedLine(res, { savedLine = null, version = null, signed = false }) {
  if (savedLine) return savedLine;
  if (!signed || !version) return null;
  return res.rows.find((r) => r.series !== null && r.type === 'release' && fits(r, version))?.line ?? null;
}

/**
 * The line an update or a switch leaves, for `switchFrom`: null only for an installation that was never on a line
 * (0.0.x, an unsigned build). Any other signed version whose line cannot be told, because its manifest is missing or
 * does not count, is refused: its line exists and cannot be asked, and taking it for "no line" would open every other
 * line to it.
 */
export function lineLeft(res, installed) {
  // @security-control inv.release-line-authentic (the line left is known, or nothing moves)
  const from = installedLine(res, installed);
  const { version, signed } = installed;
  if (from !== null || !signed || !version) return from;
  const { qualification, rc } = identityOf(version);
  if (!qualification && seriesOf(version) === '0.0') return null;
  return refuse('no-line', `AuraOS runs ${version}, a version of ${rc === null ? 'a release line' : `release line rc${rc}`}, but the source has no valid manifest of that line now: nothing is updated or switched until it has one (aura update --list shows what is wrong)`);
}

/**
 * The version `choice` (a line or main) leads to, for an installation on line `from` running `current`.
 * `version`: that exact one instead of the announced one (it must belong to the line and be announced or older).
 * Throws a `LineError`; `{ upToDate: true }` when the installation has it or something newer of the same line.
 */
export function chooseTarget(res, { choice, from = null, current = null, version = null }) {
  if (!isChoice(choice)) refuse('line-unknown', `not a release line: ${JSON.stringify(choice)}`);
  const row = res.rows.find((r) => r.line === choice) ?? refuse('line-unknown', `the source has no line ${choice}`);
  if (row.error) refuse(row.error.code, row.error.message);
  if (!row.latest) refuse('no-release', `${choice} has no published version`);
  const line = row.type === 'default' ? res.rows.find((r) => r.line === row.originLine) : row;
  const target = version ?? row.latest.version;
  // An ended line (owner 2026-12-28): an installation already on it may go to its final version, the `latest` of its
  // signed manifest, and to no other; nobody enters it.
  if (line.state === 'eol' && (from !== line.line || target !== line.latest?.version)) {
    const final = line.latest ? `its final version ${line.latest.version}` : 'no version';
    refuse('line-eol', `${line.line} has reached its end of life: only an installation already on it may update, to ${final}${line.successor ? `. Its successor is ${line.successor}` : ''}`);
  }
  if (!fits(line, target)) refuse('line-mismatch', `${target} does not belong to ${line.line} (${line.series})`);
  if (compareSemver(target, row.latest.version) > 0) refuse('not-announced', `${target} is not announced by ${choice} (its latest is ${row.latest.version})`);
  // @security-control inv.release-line-authentic (the target's consent)
  if (from && from !== line.line && !line.switchFrom.includes(from)) refuse('switch-not-allowed', `${line.line} does not allow a switch from ${from}`);
  const out = {
    line: line.line, from, state: line.state, successor: line.successor, version: target, tag: `v${target}`, qualification: identityOf(target).qualification,
    ...(target === row.latest.version ? { commit: row.latest.commit, tree: row.latest.tree } : {}),
    upToDate: false, manifests: [...new Set([row, line])].map((r) => ({ line: r.line, serial: r.serial, commit: r.commit })),
  };
  if (current && compareSemver(target, current) <= 0) {
    if (from !== line.line && compareSemver(target, current) < 0) refuse('downgrade', `${target} is older than ${current}: an update never goes back (aura release rollback does)`);
    out.upToDate = true;
  }
  return out;
}

/**
 * The selection of a build or an install (install.sh, builder.mjs): `{ sel, line, manifests, notice }`, `sel` as
 * selectRelease returns it. A named ref without a line and the main channel are as before. Without a ref: the line
 * given, a first install else takes main's recommendation, an installation its own line. Only while no branch of the
 * source has a manifest at all, the newest release at the maturity floor (the behaviour before lines), with a notice.
 */
export function selectForBuild(repo, { channel = 'signed', maturity = 'alpha', ref, line, trust, firstInstall = false, accepted = {}, installed = {} }) {
  const before = (notice = null) => ({ sel: selectRelease(repo, { channel, maturity, ref, trust }), line: null, manifests: [], notice });
  if (channel === 'main') {
    if (line !== undefined) refuse('line-channel', 'release lines exist only in the signed channel');
    return before();
  }
  if (ref !== undefined && line === undefined) return before();
  const res = resolveLines(repo, { trust, accepted });
  if (line === undefined && !res.anyManifest) return before('the source has no release line manifest yet: the newest signed release is taken');
  const from = firstInstall ? null : lineLeft(res, installed);
  const choice = line ?? (firstInstall ? DEFAULT_LINE : from);
  if (!choice) refuse('no-line', noLineForBuild(res));
  if (ref !== undefined && !(ref.startsWith('v') && isSemver(ref.slice(1)))) refuse('line-mismatch', `${ref} is not a release tag: it belongs to no line`);
  const t = chooseTarget(res, { choice, from, version: ref?.slice(1) ?? null });
  if (ref === undefined && !meetsMaturity(maturityOfVersion(t.version), maturity)) refuse('no-release', `${choice} announces ${t.version}, which is below maturity ${maturity}`);
  const sel = selectRelease(repo, { channel, maturity, ref: t.tag, trust });
  if (t.commit && sel.commit !== t.commit) refuse('latest-mismatch', `${t.tag} is ${sel.commit}, the manifest says ${t.commit}`);
  return { sel, line: t.line, manifests: t.manifests, notice: null };
}

/** The installation's side: `{ savedLine, version, signed, releaseId }`. */
export function installedState(dataRoot) {
  const ptr = readPointer(dataRoot);
  const rec = ptr?.current ? readRelease(dataRoot, ptr.current) : null;
  return { savedLine: ptr?.line ?? null, version: rec?.version ?? null, signed: rec?.meta?.signed === true, releaseId: ptr?.current ?? null };
}

/**
 * The check right before a switch (the updater's script, `check`): the built release `to` is a signed version
 * that `line` still allows this installation, by the manifests in the mirror its build fetched. Null, or the refusal.
 */
export function lineCheck(dataRoot, { to, line, trust }) {
  try {
    const rec = readRelease(dataRoot, to);
    if (!rec?.version || rec.meta?.signed !== true) refuse('line-unsigned', `release ${to} is not a signed release: it belongs to no release line`);
    if (!LINE_NAME_RE.test(line)) refuse('line-unknown', `not a release line: ${JSON.stringify(line)}`);
    const mirror = layout(dataRoot).mirror;
    const res = resolveLines(mirror, { trust, accepted: readAccepted(dataRoot) });
    const inst = installedState(dataRoot);
    const t = chooseTarget(res, { choice: line, from: lineLeft(res, inst), current: inst.version, version: rec.version });
    if (t.upToDate) refuse('downgrade', `${rec.version} is not newer than ${inst.version}`);
    const { commit } = verifyTagWithChain(mirror, t.tag, res.trust);
    if (commit !== rec.commit) refuse('latest-mismatch', `${t.tag} is ${commit}, release ${to} was built from ${rec.commit}`);
    return null;
  } catch (e) { return asError(e); }
}

// ── the list ────────────────────────────────────────────────────────────────

/** The list for people and agents: every unknown is null with `reason: { code, message }`. */
export function listView(res, inst) {
  const own = installedLine(res, inst);
  const lines = res.rows.map((r) => {
    const base = {
      line: r.line, type: r.type, state: r.state, latest: r.latest?.version ?? null, qualification: r.latest?.qualification ?? null, tag: r.latest?.tag ?? null,
      originLine: r.originLine, successor: r.successor, latestCandidate: r.newest.candidate, latestRelease: r.newest.release, notAnnounced: r.notAnnounced,
      installed: r.type === 'release' && r.line === own, installedVersion: r.type === 'release' && r.line === own ? inst.version : null, update: null, updateVersion: null, reason: r.error,
    };
    // A manifest that does not count says nothing: not its state, not its version.
    if (r.error) return { ...base, state: null, latest: null, qualification: null, tag: null, originLine: null, successor: null };
    if (!r.latest) return { ...base, update: 'none', reason: { code: 'no-release', message: `${r.line} has no published version` } };
    try {
      const t = chooseTarget(res, { choice: r.line, from: lineLeft(res, inst), current: inst.version });
      return { ...base, update: t.upToDate ? 'none' : t.line === own ? 'available' : 'switch', updateVersion: t.upToDate ? null : t.version };
    } catch (e) { return { ...base, update: 'refused', reason: asError(e) }; }
  });
  return { installed: { line: own, saved: inst.savedLine !== null, version: inst.version, signed: inst.signed, releaseId: inst.releaseId }, lines };
}

// ── the source ──────────────────────────────────────────────────────────────

/** The environment of the fetch: this process's, or with D94 inputs the builder's. Nothing of them reaches argv or an error. */
function gitEnv(infraFile) {
  if (!infraFile) return process.env;
  try {
    const infra = infraInputs(JSON.parse(readFileSync(infraFile, 'utf8')));
    return infraGitEnv(infra, join(dirname(infraFile), 'git'), { ...process.env, ...infra.env });
  } catch { return refuse('infra-inputs', 'the infrastructure inputs of the fetch cannot be read'); }
}

/** Settings that describe the checkout itself, not how it reaches a source. */
const NOT_FOR_A_FETCH = /^(?:core\.(?:bare|worktree|repositoryformatversion|hookspath)|extensions\..*|include(?:if)?\..*|remotes?\..*|branch\..*)$/;

/**
 * How git works in a Developer checkout: `{ env, objects }`. `env` carries the checkout's whole effective config
 * (its own file too: credential helper, insteadOf, extra headers, proxy) to a fetch in another repository, in the
 * environment, so nothing of it reaches argv; the global and system files are in it and not read a second time.
 */
function checkoutGit(workspace) {
  const g = (...args) => {
    try { return execFileSync('git', ['-C', workspace, '-c', `safe.directory=${workspace}`, ...args], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }); }
    catch { return refuse('source-unreachable', 'the git configuration of the checkout cannot be read'); }
  };
  const config = g('config', '--list', '-z').split('\0').filter(Boolean).map((e) => {
    const i = e.indexOf('\n');
    return i < 0 ? [e, 'true'] : [e.slice(0, i), e.slice(i + 1)];
  }).filter(([k]) => !NOT_FOR_A_FETCH.test(k));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: String(config.length) };
  delete env.GIT_CONFIG_PARAMETERS;
  config.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return { env, objects: resolve(workspace, g('rev-parse', '--git-path', 'objects').trim()) };
}

/**
 * The source as it is NOW, in a throwaway bare repository (removed after `fn`): the mirror and its refs are not
 * touched, its objects are borrowed. A failed fetch throws `source-unreachable`; stored data never stands in.
 * `infraFile`: the D94 inputs, used as the builder does (infra-git.mjs).
 * `checkout: { workspace, to }` (Developer Mode): `main` is the commit `to` that the checkout fetched already, not asked
 * for again; the lines and tags come from the address that fetch used, whatever its scheme, with the checkout's own git config.
 */
export async function withSource({ url, mirror = null, infraFile = null, checkout = null, timeoutMs = 120_000 }, fn) {
  if (!checkout && !/^(https:\/\/|\/)\S+$/.test(String(url))) refuse('source-unreachable', 'the release source must be an https URL or a local path');
  const dir = mkdtempSync(join(tmpdir(), 'aura-lines-'));
  try {
    const own = checkout ? checkoutGit(checkout.workspace) : null;
    const env = { ...(own?.env ?? gitEnv(infraFile)), GIT_TERMINAL_PROMPT: '0' };
    const init = await run('git', ['init', '-q', '--bare', dir], { env });
    if (init.code) refuse('source-unreachable', `git init failed: ${init.out.trim()}`);
    if (mirror && existsSync(join(mirror, 'objects'))) writeFileSync(join(dir, 'objects/info/alternates'), `${join(mirror, 'objects')}\n`);
    if (own) {
      writeFileSync(join(dir, 'objects/info/alternates'), `${own.objects}\n`);
      if ((await run('git', ['-C', dir, 'update-ref', `refs/heads/${DEFAULT_LINE}`, checkout.to], { env })).code) refuse('latest-mismatch', `the checkout does not have the fetched commit ${checkout.to}: check again`);
    }
    const f = await run('git', ['--git-dir', dir, 'fetch', '-q', '--force', '--tags', '--no-recurse-submodules', ...localUploadPack(url), '--', url, ...SOURCE_REFSPECS.slice(checkout ? 1 : 0)], { env, timeoutMs, cwd: checkout?.workspace });
    if (f.code) refuse('source-unreachable', `the release source ${shownUrl(url)} could not be read: ${fetchFailure(f.out)}`);
    return await fn(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** What the approval of an update names besides the version, and the supported upgrade floor (floor.mjs) before anything is built. */
function targetMeta(repo, t, trust, current) {
  const { meta, commit, gitTree } = verifyTagWithChain(repo, t.tag, trust);
  const floor = floorRefusal({ from: current, to: t.version, minFrom: effectiveFloor(meta.minFrom ?? null, parseFloor(tryGit(repo, ['cat-file', 'blob', `${commit}:${FLOOR_FILE}`]))) });
  if (floor) refuse(floor.code, floor.message);
  return { commit, tree: gitTree, securityUpdate: meta.securityUpdate === true, severity: meta.severity ?? null, advisories: meta.advisories ?? [] };
}

/**
 * `list` and `plan` (the CLI below, and the shell's routes through it). It writes nothing under the data root: the
 * accepted serials, the pointer and the mirror are a build's and a switch's. (Client keys of `infraFile` go into its own
 * dir, which the caller removes.)
 */
export async function query({ dataRoot, trusted, url, choice, infraFile = null }) {
  const trust = currentTrust(dataRoot, trusted);
  const accepted = readAccepted(dataRoot);
  const inst = installedState(dataRoot);
  const mirror = layout(dataRoot).mirror;
  const read = (repo) => {
    const res = resolveLines(repo, { trust, accepted });
    const view = { source: url ? shownUrl(url) : null, readAt: url ? new Date().toISOString() : null, ...listView(res, inst) };
    if (choice === undefined) return view;
    if (!res.anyManifest) refuse('no-lines', 'the source has no release line manifest yet: name a version instead (aura release build <tag>)');
    const from = lineLeft(res, inst);
    const line = choice ?? from ?? refuse('no-line', NO_LINE_YET);
    const target = chooseTarget(res, { choice: line, from, current: inst.version });
    return { ...view, target: target.upToDate ? target : { ...target, ...targetMeta(repo, target, res.trust, inst.version) } };
  };
  if (url) return withSource({ url, mirror, infraFile }, read);
  if (!existsSync(join(mirror, 'HEAD'))) refuse('source-unreachable', 'nothing was fetched from the release source yet');
  return read(mirror);
}

/**
 * A Developer checkout's update from `main` (core SelfUpdater: its preflight and the updater script after the fetch).
 * `main` recommends a published version of one line, so its head may move to another line or name an older version:
 * neither is an update. `fromPkg` and `fromManifest` are the checkout's package.json and release.yaml texts, `to` the
 * fetched commit. Null when it may go on, `{ notice }` while the source has no manifest at all; throws the refusal.
 */
export async function developerCheck({ dataRoot, workspace, url, to, fromPkg, fromManifest }) {
  return withSource({ url, checkout: { workspace, to } }, (repo) => {
    const res = resolveLines(repo, { trust: currentTrust(dataRoot, workspace) });
    if (!res.anyManifest) return { notice: 'The source has no release line manifest yet: the head of main is taken as it is.' };
    const main = res.rows.find((r) => r.line === DEFAULT_LINE) ?? refuse('no-manifest', 'the source has no branch main');
    if (main.error) refuse(main.error.code, main.error.message);
    if (!main.latest) refuse('no-release', 'main recommends no version');
    // @security-control inv.release-line-authentic
    // Only the signed commit was checked: one on top of it may carry any tree under the same release.yaml.
    if (main.commit !== to) refuse('manifest-unsigned', `the head of main ${to.slice(0, 12)} is not signed: its manifest was signed for ${main.commit.slice(0, 12)}, and only that commit can be installed`);
    const origin = res.rows.find((r) => r.line === main.originLine);
    if (origin?.state === 'eol' && main.latest.version !== origin.latest?.version) refuse('line-eol', `${origin.line} has reached its end of life: its final version is ${origin.latest?.version}, and main recommends ${main.latest.version}`);
    let from = packageVersion(fromPkg);
    try { from = parseManifest(Buffer.from(fromManifest ?? ''), DEFAULT_LINE).latest?.version ?? from; } catch { /* a checkout from before the manifests, or on a line's branch: its package.json says it */ }
    const version = main.latest.version;
    const byHand = 'To do it anyway, merge it in the checkout with git.';
    const line = from ? res.rows.find((r) => r.type === 'release' && r.series !== null && fits(r, from))?.line : null;
    if (!line) refuse('no-line', `this checkout (${from ?? 'no version'}) belongs to no release line, and main recommends ${version} of ${main.originLine}. ${byHand}`);
    if (line !== main.originLine) refuse('switch-not-allowed', `this checkout is on release line ${line}, and main now recommends ${version} of ${main.originLine}: an update never changes the line. ${byHand}`);
    if (compareSemver(version, from) < 0) refuse('downgrade', `main recommends ${version}, which is older than this checkout (${from}): an update never goes back`);
    return null;
  });
}

export async function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv, []);
  const out = (o) => process.stdout.write(`${JSON.stringify(o, null, 2)}\n`);
  const [cmd] = a._;
  if (!['list', 'plan', 'check', 'developer'].includes(cmd) || !a.data || (cmd === 'developer' && !(a.workspace && a.url && a.to)) || (cmd === 'plan' && !a.url) || (cmd === 'list' && !a.url === !a.stored)) { process.stderr.write('usage: lines.mjs list|plan|check|developer --data D --trusted T … (see the file header)\n'); return 64; }
  try {
    if (cmd === 'developer') {
      const r = await developerCheck({ dataRoot: a.data, workspace: a.workspace, url: a.url, to: a.to, fromPkg: process.env.FROM_PKG ?? '', fromManifest: process.env.FROM_MANIFEST ?? '' });
      process.stdout.write(`${JSON.stringify({ ok: true, notice: r?.notice ?? null })}\n`);
      return 0;
    }
    if (cmd === 'check') {
      const no = lineCheck(a.data, { to: String(a.to), line: String(a.line), trust: currentTrust(a.data, a.trusted) });
      out(no ? { ok: false, ...no } : { ok: true });
      return no ? 3 : 0;
    }
    out({ ok: true, ...await query({ dataRoot: a.data, trusted: a.trusted, url: a.url, infraFile: a.infra ?? null, ...(cmd === 'plan' ? { choice: a.line ?? null } : {}) }) });
    return 0;
  } catch (e) {
    const named = e instanceof LineError || e instanceof ReleaseVerifyError || e instanceof FloorError;
    out({ ok: false, code: named ? e.code : 'lines-failed', message: named ? plainText(e.message) : 'the release lines could not be read' });
    if (!named) process.stderr.write(`${e.stack ?? e}\n`);
    return 3;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = await main();
