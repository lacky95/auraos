#!/usr/bin/env node
// Signs the release.yaml of a release line (os/release/lines.mjs, tools/release/README.md "Release lines").
// It reads committed objects only and never pushes.
//
//   line.mjs latest --tag vVERSION [--repo DIR]
//       prints the `latest:` block for a published release tag, ready to paste into release.yaml
//   line.mjs doc --line rc10 --key-id ID [--commit REV] [--repo DIR] [--out FILE]
//       checks the committed release.yaml (default: the head of the line's branch) and writes the document to sign
//   line.mjs tag --doc line.json --sig line.sig [--keys DIR]... [--repo DIR]
//       creates the annotated tag line/<line>/<serial>, then checks it the way an installation does
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addKeyDir, chainTrust, emptyTrust, extendTrust, metaDigest, parseArgs, readTagRelease, readTreeKeys, resolveCommit, tryGit, verifySignature } from '../../os/release-verify.mjs';
import { LINE_SIG_DOMAIN, LineError, branchOf, identityOf, lineDocument, lineSerials, lineTag, lineTagMessage, manifestBytes, parseManifest, resolveLines, verifyLineTag } from '../../os/release/lines.mjs';
import { isMainModule } from '../../os/main-module.mjs';

const refuse = (code, message) => { throw new LineError(code, message); };

/** The `latest` of a published release tag. The signature is checked when the manifest is used, not here. */
export function latestOf(repo, tag) {
  const { metaBytes, sigBytes } = readTagRelease(repo, tag);
  if (!metaBytes || !sigBytes) refuse('no-signature', `${tag} is not a signed release tag`);
  const { commit, gitTree } = resolveCommit(repo, `refs/tags/${tag}`);
  const version = tag.slice(1);
  const { qualification } = identityOf(version);
  if (!qualification) refuse('usage', `${version} is neither a candidate (rc) nor a release`);
  return { version, qualification, tag, commit, tree: gitTree, metaDigest: metaDigest(metaBytes) };
}

/** The document to sign for the committed manifest of `line` at `commit`. */
export function doc({ repo = '.', line, commit: rev, keyId }) {
  const { commit, gitTree } = resolveCommit(repo, rev ?? `refs/heads/${branchOf(line)}`);
  const bytes = manifestBytes(repo, commit) ?? refuse('no-manifest', `${commit} has no release.yaml`);
  const m = parseManifest(bytes, line);
  const last = lineSerials(repo, line)[0] ?? 0;
  if (m.serial <= last) refuse('serial', `serial ${m.serial} is used already: the newest manifest of ${line} is ${last}`);
  return { manifest: m, commit, bytes: lineDocument({ line, serial: m.serial, commit, gitTree, keyId }) };
}

/** Creates the signed tag. The keys: those shipped in the commit's own tree, plus --keys. */
export function tag({ repo = '.', docBytes, sigBytes, keys = [] }) {
  const d = JSON.parse(Buffer.from(docBytes).toString('utf8'));
  const again = doc({ repo, line: d.line, commit: d.commit, keyId: d.keyId });
  let trust = extendTrust(emptyTrust(), readTreeKeys(repo, again.commit));
  for (const k of keys) trust = addKeyDir(trust, k);
  verifySignature(docBytes, sigBytes, trust, { domain: LINE_SIG_DOMAIN, what: 'line document' });
  const name = lineTag(d.line, d.serial);
  const dir = mkdtempSync(join(tmpdir(), 'aura-line-tag-'));
  try {
    writeFileSync(join(dir, 'msg'), lineTagMessage(docBytes, sigBytes));
    execFileSync('git', ['-C', repo, 'tag', '-a', '--cleanup=verbatim', '-F', join(dir, 'msg'), name, again.commit], { stdio: ['ignore', 'pipe', 'pipe'] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  try { verifyLineTag(repo, d.line, d.serial, trust); } catch (e) {
    tryGit(repo, ['tag', '-d', name]);
    throw e;
  }
  // What an installation will say about the line now (a warning here: main may follow in its own step).
  const row = resolveLines(repo, { trust: chainTrust(repo, trust).trust }).rows.find((r) => r.line === d.line);
  return { tag: name, commit: again.commit, error: row ? row.error : { code: 'no-branch', message: `there is no branch ${branchOf(d.line)}` } };
}

export function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv, ['keys']);
  const repo = typeof a.repo === 'string' ? a.repo : '.';
  const out = (s) => process.stdout.write(`${s}\n`);
  try {
    if (a._[0] === 'latest' && a.tag) {
      out(['latest:', ...Object.entries(latestOf(repo, a.tag)).map(([k, v]) => `  ${k}: ${v}`)].join('\n'));
      return 0;
    }
    if (a._[0] === 'doc' && a.line && a['key-id']) {
      const r = doc({ repo, line: a.line, commit: a.commit, keyId: a['key-id'] });
      const file = typeof a.out === 'string' ? a.out : join(mkdtempSync(join(tmpdir(), 'aura-line-')), 'line.json');
      writeFileSync(file, r.bytes);
      out(`manifest ${r.manifest.serial} of ${a.line} at ${r.commit} → ${file}\nnext (on the maintainer machine): node tools/release/sign.mjs --key <private.pem> --line ${file}`);
      return 0;
    }
    if (a._[0] === 'tag' && a.doc && a.sig) {
      const r = tag({ repo, docBytes: readFileSync(a.doc), sigBytes: readFileSync(a.sig), keys: a.keys });
      out(`tagged ${r.tag} at ${r.commit}${r.error ? `\nnot usable yet: ${r.error.message}` : ''}\npublish the branch and the tag together: git push --atomic <remote> <branch> refs/tags/${r.tag}`);
      return 0;
    }
    process.stderr.write('usage: line.mjs latest|doc|tag … (see the file header)\n');
    return 64;
  } catch (e) {
    if (!e.code) throw e;
    process.stderr.write(`line: ${e.message}\n`);
    return 1;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = main();
