// The copy manifest as of trains/r4-c7 46c3dae (lines held and joined; getfattr in one buffer): the reference the
// streaming one is checked against (D121 manifest scale tests). Kept verbatim.
export const MANIFEST_SCRIPT_V1 = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto'), cp = require('child_process');
const root = process.argv[1], skip = JSON.parse(process.argv[2]);
const lines = [], inodes = new Map(), sockets = [];
// A directory that holds a volatile entry changes while the job runs (the journal, the lock's tmp+rename): its mtime is not compared.
const volatileParents = new Set(skip.map((s) => path.dirname(s)).map((d) => (d === '.' ? '' : d)));
const hash = (f) => { const h = crypto.createHash('sha256'); const fd = fs.openSync(f, 'r'); const b = Buffer.alloc(1 << 20); let n; while ((n = fs.readSync(fd, b, 0, b.length, null)) > 0) h.update(b.subarray(0, n)); fs.closeSync(fd); return h.digest('hex'); };
const walk = (rel) => {
  const abs = path.join(root, rel); const st = fs.lstatSync(abs);
  const t = st.isFile() ? 'f' : st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : st.isFIFO() ? 'p' : st.isSocket() ? 's' : st.isCharacterDevice() ? 'c' : 'b';
  let extra = '';
  if (t === 'f') { const k = st.dev + ':' + st.ino; if (st.nlink > 1) { if (!inodes.has(k)) inodes.set(k, rel); extra = 'link=' + inodes.get(k) + ' '; } extra += hash(abs); }
  if (t === 'l') extra = 'to=' + fs.readlinkSync(abs);
  if (t === 'c' || t === 'b') extra = 'rdev=' + st.rdev;
  if (t === 's') { sockets.push(rel); return; }
  lines.push([rel || '.', t, (st.mode & 0o7777).toString(8), st.uid, st.gid, t === 'f' ? st.size : '', t === 'l' || (t === 'd' && volatileParents.has(rel)) ? '' : Math.floor(st.mtimeMs), extra].join('\t'));
  if (t === 'd') for (const n of fs.readdirSync(abs).sort()) { const r = rel ? rel + '/' + n : n; if (!skip.some((s) => r === s || r.startsWith(s + '/') || r.startsWith(s + '.'))) walk(r); }
};
walk('');
const xa = cp.spawnSync('getfattr', ['-R', '-P', '-d', '-m', '-', '-e', 'hex', '.'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 30 });
// getfattr -R reports a dangling symlink (pnpm's node_modules has many) as "No such file or directory" and exits 1 even
// with -P; Linux keeps no user xattrs on a symlink. Those lines are accepted for paths the walk saw as symlinks, every
// other error fails the verification (vm2 2026-12-02: the node-modules volume).
const links = new Set(lines.filter((l) => l.split('\t')[1] === 'l').map((l) => l.split('\t')[0]));
const xaErrors = String(xa.stderr || '').split('\n').filter((l) => l.trim()).filter((l) => { const m = /^getfattr: \.\/(.*): No such file or directory$/.exec(l); return !(m && links.has(m[1])); });
if (!xa.error && xa.status === 1 && !xaErrors.length) xa.status = 0;
if (xa.error || xa.status !== 0) { console.log(JSON.stringify({ error: 'xattrs-unverifiable: getfattr ' + (xa.error ? 'is missing' : 'failed (exit ' + xa.status + '): ' + xaErrors.slice(-2).join(' | ').slice(0, 300)) })); process.exit(0); }
const blocks = xa.stdout.split('\n\n').filter((b) => b.trim()).filter((b) => { const m = /^# file: \.\/(.*)$/m.exec(b); return !m || (!sockets.includes(m[1]) && !skip.some((s) => m[1] === s || m[1].startsWith(s + '/') || m[1].startsWith(s + '.'))); }).sort();
const digest = crypto.createHash('sha256').update(lines.join('\n')).update('\0').update(blocks.join('\n\n')).digest('hex');
// Per top-level entry (diagnosis only: a failed verification names the subtrees that differ).
const parts = {};
for (const l of lines) { const top = l.split('\t')[0].split('/')[0]; (parts[top] ??= crypto.createHash('sha256')).update(l + '\n'); }
console.log(JSON.stringify({ digest, entries: lines.length, xattrBlocks: blocks.length, sockets: sockets.length, parts: Object.fromEntries(Object.entries(parts).map(([k, h]) => [k, h.digest('hex').slice(0, 16)])) }));
`;
