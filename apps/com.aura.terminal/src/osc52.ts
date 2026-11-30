// OSC 52 — a program puts text on the clipboard: `ESC ] 52 ; Pc ; Pd BEL`,
// Pd = base64 of the text. Full-screen TUIs with mouse tracking own the
// selection (xterm's own selection is off then), so this is how their "copy"
// reaches the browser. tmux forwards it (`set-clipboard on`, tmux.conf);
// xterm.js has no handler of its own, index.astro registers one with this.
//
// Write only: a query (`Pd = ?`) would hand the clipboard to whatever runs in
// the terminal, so it is never answered.
//
// Node builtins only: the tests import this file under --experimental-strip-types.

/** Larger payloads are dropped (base64 chars; ~1.5 MB of text). */
export const OSC52_MAX = 2 * 1024 * 1024;

/**
 * The text an OSC 52 payload (`Pc;Pd`, what xterm's OSC handler receives)
 * sets, or null: a query, a clear (empty Pd), malformed or oversized data.
 */
export function osc52Text(data: string): string | null {
  const semi = data.indexOf(';');
  if (semi < 0) return null;
  const pd = data.slice(semi + 1).replace(/\s+/g, '');
  if (!pd || pd === '?' || pd.length > OSC52_MAX) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(pd)) return null;
  try {
    const bin = atob(pd);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
