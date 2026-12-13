// D121 manifest scale run: node d121-scale-run.mjs <v1|v2> <entries> [selinux] [heapMiB]
// Runs the copy manifest (v1: trains/r4-c7 46c3dae; v2: os/release/migrate-d121.mjs) over a virtual tree of <entries>
// entries; "selinux" makes getfattr dump one security.selinux block per entry. Prints one JSON result line.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MANIFEST_SCRIPT_V1 } from './d121-manifest-v1.mjs';
import { MANIFEST_SCRIPT } from '../../../../os/release/migrate-d121.mjs';
const here = fileURLToPath(new URL('.', import.meta.url));
export function scaleRun(which, n, { selinux = false, heapMiB = 0, pad = 40, env = {} } = {}) {
  const script = which === "v1" ? MANIFEST_SCRIPT_V1 : MANIFEST_SCRIPT;
  const dir = mkdtempSync(join(tmpdir(), 'd121-scale-')); const vroot = join(dir, 'v'); const bin = join(dir, 'bin');
  mkdirSync(vroot); mkdirSync(bin);
  writeFileSync(join(bin, 'getfattr'), `#!/bin/sh\nexec "${process.execPath}" "${join(here, 'd121-getfattr-stub.cjs')}"\n`); chmodSync(join(bin, 'getfattr'), 0o755);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [...(heapMiB ? [`--max-old-space-size=${heapMiB}`] : []), '-r', join(here, 'd121-virtual-tree.cjs'), '-e', script, vroot, '[]'], {
    encoding: 'utf8', maxBuffer: 1 << 26,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, D121_VROOT: vroot, D121_N: String(n), D121_PAD: String(pad), GF_SYNTH: selinux ? String(n) : '0', GF_PATHLEN: String(pad + 10), ...env },
  });
  rmSync(dir, { recursive: true, force: true });
  const err = r.stderr ?? '';
  return { which, n, selinux, heapMiB, status: r.status, signal: r.signal, ms: Date.now() - t0, maxRSS_MiB: Number(/maxRSS_MiB=(\d+)/.exec(err)?.[1] ?? NaN),
    progress: (err.match(/d121-progress/g) ?? []).length, out: (r.stdout ?? '').trim().split('\n').pop(), error: (/(RangeError[^\n]*|FATAL ERROR[^\n]*|Error: [^\n]*)/.exec(err)?.[1] ?? '').slice(0, 300) };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [which, n, ...rest] = process.argv.slice(2);
  const r = scaleRun(which, Number(n), { selinux: rest.includes('selinux'), heapMiB: Number(rest.find((x) => /^\d+$/.test(x)) ?? 0) });
  console.log(JSON.stringify({ ...r, out: r.out.slice(0, 400) }));
}
