// Release lines in a throwaway source repository: published versions and signed release.yaml commits
// (os/release/lines.mjs, tools/release/line.mjs), with keys generated per run.
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { ROOT, SIGN, V, commitAll, git, makeRepo, release, tmp, write } from './release-fixtures.mjs';

export const LINES = await import(join(ROOT, 'os/release/lines.mjs'));
export const TOOL = await import(join(ROOT, 'tools/release/line.mjs'));

/** The canonical YAML of a manifest object (scalars, one nested mapping, one list). */
export const yaml = (m) => Object.entries(m).map(([k, v]) => {
  if (Array.isArray(v)) return `${k}: [${v.join(', ')}]`;
  if (v && typeof v === 'object') return `${k}:\n${Object.entries(v).map(([a, b]) => `  ${a}: ${b}`).join('\n')}`;
  return `${k}: ${v}`;
}).join('\n') + '\n';

export const checkout = (dir, line) => {
  const b = LINES.branchOf(line);
  git(dir, 'checkout', '-q', ...(git(dir, 'branch', '--list', b) ? [b] : ['-b', b]));
};

/** Commits text as the branch's release.yaml. */
export function putManifest(dir, line, text) {
  checkout(dir, line);
  write(dir, 'release.yaml', typeof text === 'string' ? text : yaml(text));
  commitAll(dir, `manifest ${line}`);
  return git(dir, 'rev-parse', 'HEAD');
}

export function signManifest(dir, line, key) {
  const { bytes } = TOOL.doc({ repo: dir, line, keyId: key.keyId });
  const keys = tmp('aura-line-keys-');
  writeFileSync(join(keys, 'signer.pub'), key.pem);
  return TOOL.tag({ repo: dir, docBytes: bytes, sigBytes: SIGN.signLineBytes(bytes, key.privateKey), keys: [keys] });
}

/**
 * A source with helpers bound to one signing key:
 *   s.publish('rc10', '0.1.0-alpha.rc.10')     a signed version on the line's branch
 *   s.line('rc10', { state, latest: VERSION })  its signed manifest (serial +1), `s.main(VERSION)` that of main
 */
export function lineSource(key, dir = makeRepo([key])) {
  const serials = {};
  const s = {
    dir, key,
    manifest: (line, o = {}) => {
      const latest = o.latest ? TOOL.latestOf(dir, `v${o.latest}`) : null;
      const serial = o.serial ?? (serials[line] = (serials[line] ?? 0) + 1);
      return line === 'main'
        ? { schemaVersion: 1, line, type: 'default', serial, latest, ...o.extra }
        : { schemaVersion: 1, line, type: 'release', series: o.series ?? (line === 'rc11' ? '0.2' : '0.1'), state: o.state ?? 'tracking', serial, latest, successor: o.successor ?? null, switchFrom: o.switchFrom ?? [], ...o.extra };
    },
    publish: (line, version, opts = {}) => {
      checkout(dir, line);
      write(dir, 'CODE', `${version}\n`);
      commitAll(dir, `code of ${version}`);
      return release(dir, version, opts.key ?? key, { allowBranch: true, ...opts });
    },
    line: (line, o = {}) => { putManifest(dir, line, s.manifest(line, o)); return signManifest(dir, line, o.key ?? key); },
    main: (version, o = {}) => s.line('main', { latest: version, ...o }),
    resolve: (o = {}) => LINES.resolveLines(dir, { trust: V.addKeys(V.emptyTrust(), [{ pem: key.pem, source: 'test' }]), ...o }),
    row: (line, o) => s.resolve(o).rows.find((r) => r.line === line),
  };
  return s;
}

/** rc10 (0.1, tracking) with one candidate, recommended by main. */
export function rc10Source(key, o = {}) {
  const s = lineSource(key);
  s.publish('rc10', '0.1.0-alpha.rc.10');
  s.line('rc10', { latest: '0.1.0-alpha.rc.10', ...o });
  s.main('0.1.0-alpha.rc.10');
  return s;
}
