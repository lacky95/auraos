/**
 * The quick commands in the user's own home, read and written AS the session
 * user. Under the session launcher (stream T2: this server is the service uid
 * and can't open the Private Home) through the one filesystem executor,
 * `aura-fs` (session-fs.ts, D115 Q9: the former user-files.mjs transport is
 * retired); a server started by hand as the user uses the store directly.
 * The file and its format: quick-commands-store.ts.
 */
import { STORE_REL, load, sanitize, save, storeFile, type QuickCommand } from './quick-commands-store.ts';
import { runFs, type FsAnswer } from './session-fs.ts';
import { sessionLauncher } from './tmux-control.ts';

const FILE = `~/${STORE_REL}`;
const DIR = FILE.slice(0, FILE.lastIndexOf('/'));

const failed = (a: FsAnswer, what: string): Error =>
  new Error(`${what}: ${a.ok ? 'unexpected answer' : `${a.error}${a.message ? ` (${a.message})` : ''}`}`);

export async function quickGet(): Promise<{ commands: QuickCommand[]; file: string }> {
  if (!sessionLauncher()) return { commands: load(), file: storeFile() };
  const r = await runFs({ op: 'read', path: FILE });
  if (!r.ok) {
    if (r.error === 'not-found') return { commands: [], file: FILE };
    throw failed(r, 'reading the quick commands');
  }
  try {
    return { commands: sanitize((JSON.parse(String((r.value as { data?: unknown }).data)) as { commands?: unknown })?.commands), file: FILE };
  } catch {
    // A corrupt file must not take the panel down: start empty.
    console.warn('[quick-commands] the store file is not valid JSON');
    return { commands: [], file: FILE };
  }
}

export async function quickPut(value: unknown): Promise<{ commands: QuickCommand[] }> {
  const commands = sanitize(value);
  if (!sessionLauncher()) { save(commands); return { commands }; }
  const data = JSON.stringify({ commands }, null, 2);
  for (let attempt = 0; attempt < 2; attempt++) {
    const st = await runFs({ op: 'stat', path: FILE });
    if (!st.ok && st.error === 'not-found') {
      const mk = await runFs({ op: 'mkdir', path: DIR, parents: true });
      if (!mk.ok) throw failed(mk, 'creating the quick commands folder');
      const c = await runFs({ op: 'write', intent: 'create', path: FILE, data, fileMode: 0o600 });
      if (c.ok) return { commands };
      if (c.error === 'exists') continue;   // another window was first: edit its file
      throw failed(c, 'writing the quick commands');
    }
    if (!st.ok) throw failed(st, 'reading the quick commands');
    // Whole-list writes, last writer wins (the client owns the order); the revision only keeps it atomic.
    const expectedRev = (st.value as { rev?: string }).rev;
    let w = await runFs({ op: 'write', intent: 'edit', path: FILE, data, expectedRev });
    if (!w.ok && w.error === 'not-atomic') w = await runFs({ op: 'write', intent: 'edit', path: FILE, data, expectedRev, mode: 'in-place' });
    if (w.ok) return { commands };
    if (w.error === 'rev-mismatch') continue;
    throw failed(w, 'writing the quick commands');
  }
  throw new Error('writing the quick commands: the file kept changing');
}
