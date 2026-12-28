/** What Settings > About says about an ended release line. Test: packages/shell/test/about-release-line.test.ts. */
interface Line { line: string; type: string; state: string | null; latest: string | null; successor: string | null; update: string | null; installedVersion: string | null }

/** `v`: GET /api/admin/release/lines?stored=1, what the last build fetched; its age is part of the text. Null: nothing to say. */
export function endedLineText(v: { installed: { line: string | null }; lines?: Line[] }): string | null {
  const own = (v.lines ?? []).find((l) => l.type === 'release' && l.line === v.installed.line);
  if (own?.state !== 'eol') return null;
  const other = own.update === 'none' && own.latest && own.installedVersion && own.installedVersion !== own.latest;
  return `Release line ${own.line}: ended (as of the last build). Final version: ${own.latest ?? 'none'}.`
    + (other ? ` You run ${own.installedVersion}, not the final version.` : '')
    + (own.successor ? ` Successor: aura update --line ${own.successor}` : '');
}
