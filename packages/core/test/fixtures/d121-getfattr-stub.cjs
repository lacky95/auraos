// D121 manifest fixture: a getfattr stand-in. GF_SYNTH=N writes N SELinux-shaped blocks (the real dump's shape:
// "# file: ./<path>\nsecurity.selinux=0x<label+NUL in hex>\n\n"), GF_PATHLEN pads the path; GF_DUMP=<file> writes that file.
const fs = require('fs');
if (process.env.GF_DUMP) process.stdout.write(fs.readFileSync(process.env.GF_DUMP));
const n = Number(process.env.GF_SYNTH || 0);
if (n) {
  const label = Buffer.from('system_u:object_r:container_file_t:s0:c123,c456\0').toString('hex');
  const pad = 'x'.repeat(Number(process.env.GF_PATHLEN || 50));
  let chunk = '';
  const write = (i) => { for (; i < n; i++) { chunk += `# file: ./d/${i}${pad}\nsecurity.selinux=0x${label}\n\n`; if (chunk.length > 1 << 20) { const c = chunk; chunk = ''; if (!process.stdout.write(c)) return process.stdout.once('drain', () => write(i + 1)); } } process.stdout.write(chunk); };
  write(0);
}
