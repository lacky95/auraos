// D121 manifest scale fixture (node -r): a virtual tree under D121_VROOT (a real, empty directory: getfattr's cwd)
// of D121_N entries, D121_FAN files per directory, file names padded by D121_PAD chars (the line length). Only fs
// calls under the root are answered; the files read empty. Reports the child's peak RSS on stderr at exit.
const fs = require('fs');
const root = process.env.D121_VROOT, N = Number(process.env.D121_N), FAN = Number(process.env.D121_FAN || 5000), PAD = 'x'.repeat(Number(process.env.D121_PAD || 40));
const D = Math.max(1, Math.ceil((N - 1) / (FAN + 1)));
const FD = 1e6;
const rel = (p) => (p === root ? '' : typeof p === 'string' && p.startsWith(root + '/') ? p.slice(root.length + 1) : null);
// D121_HL=<nlink>: pnpm-like hardlinks, file j of directories 2m and 2m+1 share one inode (nlink 2: every group closes
// in the walk; 3: none does, the table only grows). D121_SALT=1 permutes the inode numbers (same structure),
// D121_SWAP=1 swaps the partners of d00001's first two files (another structure).
const HL = Number(process.env.D121_HL || 0), SALT = process.env.D121_SALT === '1', SWAP = process.env.D121_SWAP === '1';
const fileIno = (r) => {
  const d = Number(r.slice(1, 6)), j = Number(r.slice(8, 15));
  let g = (d >> 1) * FAN + j; if (SWAP && d === 1 && j < 2) g = 1 - j;
  return 1e9 + (SALT ? Math.imul(g, 0x9e3779b1) >>> 0 : g);
};
const st = (dir, ino, nlink = 1) => ({ isFile: () => !dir, isDirectory: () => dir, isSymbolicLink: () => false, isFIFO: () => false, isSocket: () => false, isCharacterDevice: () => false, mode: dir ? 0o40755 : 0o100644, uid: 1000, gid: 1000, size: dir ? 4096 : 1234, mtimeMs: 1_700_000_000_123.4, nlink, dev: 2049, ino, rdev: 0 });
let ino = 0;
const { lstatSync, readdirSync, openSync, readSync, closeSync } = fs;
fs.lstatSync = (p, ...a) => { const r = rel(p); if (r === null) return lstatSync(p, ...a); const dir = !r.includes('/'); return HL && !dir ? st(false, fileIno(r), HL) : st(dir, ++ino); };
fs.readdirSync = (p, ...a) => {
  const r = rel(p); if (r === null) return readdirSync(p, ...a);
  if (r === '') return Array.from({ length: D }, (_, i) => 'd' + String(i).padStart(5, '0'));
  const d = Number(r.slice(1)); const n = Math.min(FAN, N - 1 - D - d * FAN); // the last directory takes the rest
  return Array.from({ length: Math.max(0, n) }, (_, i) => 'f' + String(i).padStart(7, '0') + PAD);
};
fs.openSync = (p, ...a) => (rel(p) === null ? openSync(p, ...a) : FD);
fs.readSync = (fd, ...a) => (fd === FD ? 0 : readSync(fd, ...a));
fs.closeSync = (fd) => (fd === FD ? undefined : closeSync(fd));
process.on('exit', () => { try { process.stderr.write(`\nmaxRSS_MiB=${Math.round(process.resourceUsage().maxRSS / 1024)}\n`); } catch {} });
