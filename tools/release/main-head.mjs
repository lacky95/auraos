#!/usr/bin/env node
// The head of `main` that recommends a published version (tools/release/README.md "Moving main"). Its tree is exactly
// the tree of that version with only release.yaml replaced; its parents are the old main, then the version's commit, so
// every checkout of main fast-forwards. No ref moves and nothing is pushed: the owner publishes.
//
//   main-head.mjs build --version 0.1.0-alpha.release --key-id ID [--old REV] [--keys DIR]... [--repo DIR] [--out FILE]
//       writes the commit (git commit-tree: no checkout, no hooks) and the line document to sign (sign.mjs --line)
//   main-head.mjs check --commit M [--old REV] [--keys DIR]... [--repo DIR]
//       after `line.mjs tag`: all checks again, the signature included; prints the push for the owner
//   --old: the main to replace (default: refs/heads/main). It must be the public one: fetch first.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addKeyDir, chainTrust, compareSemver, emptyTrust, extendTrust, isSemver, parseArgs, readTreeKeys, resolveCommit, tryGit, verifyTagWithChain } from '../../os/release-verify.mjs';
import { DEFAULT_LINE, LineError, MANIFEST_FILE, lineDocument, lineSerials, lineTag, manifestBytes, parseManifest, verifyLineTag } from '../../os/release/lines.mjs';
import { isMainModule } from '../../os/main-module.mjs';
import { latestOf } from './line.mjs';

const refuse = (code, message) => { throw new LineError(code, message); };
const git = (repo, args, { env = {}, input } = {}) => execFileSync('git', ['-C', repo, ...args], { env: { ...process.env, ...env }, input, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();

/** The verifying side is the main that is replaced (its keys) plus --keys, never the version or the new head alone. */
function trustOf(repo, old, keys) {
  let t = extendTrust(emptyTrust(), readTreeKeys(repo, old));
  for (const d of keys) t = addKeyDir(t, d);
  return chainTrust(repo, t).trust;
}

/** The manifest of the old main, or null when it has none yet. */
function oldManifest(repo, old) {
  const b = manifestBytes(repo, old);
  return b ? parseManifest(b, DEFAULT_LINE) : null;
}

/** What a tree has besides release.yaml: one comparable text. */
const treeWithout = (repo, rev) => git(repo, ['ls-tree', '-r', '-z', '--full-tree', rev]).split('\0').filter((l) => l && !l.endsWith(`\t${MANIFEST_FILE}`)).join('\0');

/** All conditions of a new head `commit` of main over `old`. `signed: false`: before its tag exists. */
export function checkMainHead({ repo = '.', commit: rev, old: oldRev = `refs/heads/${DEFAULT_LINE}`, keys = [], signed = true }) {
  const { commit, gitTree } = resolveCommit(repo, rev);
  const old = resolveCommit(repo, oldRev).commit;
  const trust = trustOf(repo, old, keys);
  const m = parseManifest(manifestBytes(repo, commit) ?? refuse('no-manifest', `${commit} has no ${MANIFEST_FILE}`), DEFAULT_LINE);
  if (!m.latest) refuse('no-release', 'the manifest of main recommends no version');
  // The version: its tag verifies, and the manifest says the same as the tag.
  const p = verifyTagWithChain(repo, m.latest.tag, trust);
  const want = latestOf(repo, m.latest.tag);
  for (const [k, v] of Object.entries(want)) if (m.latest[k] !== v) refuse('latest-mismatch', `the manifest says ${k} ${m.latest[k]} for ${m.latest.tag}, the signed release has ${v}`);
  if (p.commit !== want.commit) refuse('latest-mismatch', `${m.latest.tag} is ${p.commit}`);
  // The history: old main first, the version second, nothing else.
  const parents = git(repo, ['rev-list', '--parents', '-n', '1', commit]).split(' ').slice(1);
  if (parents.length !== 2 || parents[0] !== old || parents[1] !== p.commit) {
    refuse('main-parents', `the parents of ${commit.slice(0, 12)} are ${parents.map((x) => x.slice(0, 12)).join(', ') || 'none'}, not the old main ${old.slice(0, 12)} and ${m.latest.tag} ${p.commit.slice(0, 12)}`);
  }
  // The content: the version's, but for the manifest.
  if (treeWithout(repo, commit) !== treeWithout(repo, p.commit)) refuse('main-tree', `the tree of ${commit.slice(0, 12)} is not that of ${m.latest.tag} with only ${MANIFEST_FILE} replaced`);
  // Never back: neither the version nor the serial.
  const before = oldManifest(repo, old);
  let was = before?.latest?.version ?? null;
  if (!was) { try { was = JSON.parse(git(repo, ['show', `${old}:package.json`])).version; } catch { /* none */ } }
  if (!isSemver(was)) refuse('downgrade', `the version of the old main ${old.slice(0, 12)} cannot be read`);
  if (compareSemver(m.latest.version, was) < 0) refuse('downgrade', `${m.latest.version} is older than what main has now (${was})`);
  const used = Math.max(before?.serial ?? 0, ...lineSerials(repo, DEFAULT_LINE).filter((s) => !signed || s !== m.serial));
  if (m.serial <= used) refuse('serial', `serial ${m.serial} is not newer than ${used}`);
  if (signed) {
    const s = verifyLineTag(repo, DEFAULT_LINE, m.serial, trust);
    if (s.commit !== commit) refuse('manifest-mismatch', `${lineTag(DEFAULT_LINE, m.serial)} signs ${s.commit}, not ${commit}`);
  }
  return { commit, gitTree, old, version: m.latest.version, serial: m.serial };
}

const yamlOf = ({ serial, latest }) => `schemaVersion: 1\nline: main\ntype: default\nserial: ${serial}\nlatest:\n${Object.entries(latest).map(([k, v]) => `  ${k}: ${v}`).join('\n')}\n`;

/** Writes the commit object (no ref) and returns it with the document to sign. */
export function buildMainHead({ repo = '.', version, keyId, old: oldRev = `refs/heads/${DEFAULT_LINE}`, keys = [] }) {
  if (!isSemver(version)) refuse('usage', `not a version: ${version}`);
  const old = resolveCommit(repo, oldRev).commit;
  const trust = trustOf(repo, old, keys);
  const p = verifyTagWithChain(repo, `v${version}`, trust);
  const serial = Math.max(oldManifest(repo, old)?.serial ?? 0, ...lineSerials(repo, DEFAULT_LINE)) + 1;
  const dir = mkdtempSync(join(tmpdir(), 'aura-main-head-'));
  let commit;
  try {
    const env = { GIT_INDEX_FILE: join(dir, 'index') };
    const blob = git(repo, ['hash-object', '-w', '--stdin'], { input: yamlOf({ serial, latest: latestOf(repo, `v${version}`) }) });
    git(repo, ['read-tree', p.commit], { env });
    git(repo, ['update-index', '--add', '--cacheinfo', `100644,${blob},${MANIFEST_FILE}`], { env });
    const tree = git(repo, ['write-tree'], { env });
    commit = git(repo, ['commit-tree', '--no-gpg-sign', tree, '-p', old, '-p', p.commit, '-m', `main recommends v${version}`]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const r = checkMainHead({ repo, commit, old, keys, signed: false });
  return { ...r, bytes: lineDocument({ line: DEFAULT_LINE, serial, commit, gitTree: r.gitTree, keyId }) };
}

export function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv, ['keys']);
  const repo = typeof a.repo === 'string' ? a.repo : '.';
  const o = { repo, keys: a.keys, ...(typeof a.old === 'string' ? { old: a.old } : {}) };
  const out = (s) => process.stdout.write(`${s}\n`);
  try {
    if (a._[0] === 'build' && a.version && a['key-id']) {
      const r = buildMainHead({ ...o, version: a.version, keyId: a['key-id'] });
      const file = typeof a.out === 'string' ? a.out : join(mkdtempSync(join(tmpdir(), 'aura-line-')), 'line.json');
      writeFileSync(file, r.bytes);
      out(`commit ${r.commit}: the tree of v${r.version} with ${MANIFEST_FILE} ${r.serial}, on main ${r.old}\ndocument → ${file}`);
      out(`next (on the maintainer machine): node tools/release/sign.mjs --key <private.pem> --line ${file}\nthen here: node tools/release/line.mjs tag --doc ${file} --sig <line.sig>, and main-head.mjs check --commit ${r.commit}`);
      return 0;
    }
    if (a._[0] === 'check' && a.commit) {
      const r = checkMainHead({ ...o, commit: a.commit });
      out(`ok: ${r.commit} recommends ${r.version} (${lineTag(DEFAULT_LINE, r.serial)})\nthe owner publishes: git push --atomic <remote> ${r.commit}:refs/heads/main refs/tags/${lineTag(DEFAULT_LINE, r.serial)}`);
      return 0;
    }
    process.stderr.write('usage: main-head.mjs build|check … (see the file header)\n');
    return 64;
  } catch (e) {
    if (!e.code) throw e;
    process.stderr.write(`main-head: ${e.message}\n`);
    return 1;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = main();
