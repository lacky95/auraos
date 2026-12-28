import type { Command } from 'commander';
import { api, EXIT, type ShellError } from '../lib/client.js';
import { color, ok, table } from '../lib/format.js';
import { parseOutput, renderDocument, type OutputFormat } from '../lib/output.js';

/**
 * `aura update`: AuraOS itself, inside the release line this Normal-mode
 * install follows (shell lib/release/releaseUpdate.ts). Exact versions and the
 * way back stay with `aura release`; apps update with `aura nexus app update`.
 *
 *   aura update                    the newest version the line announces (one approval, then build and switch)
 *   aura update --list [-o …]      every release line, read from the source now; changes nothing
 *   aura update --line <name>      switch to another line (rc11), or to the one main recommends (password)
 */
export interface LineView {
  line: string; type: 'default' | 'release'; state: string | null; latest: string | null; qualification: string | null; tag: string | null;
  originLine: string | null; successor: string | null; latestCandidate: string | null; latestRelease: string | null; notAnnounced: string | null;
  installed: boolean; installedVersion: string | null; update: 'available' | 'none' | 'switch' | 'refused' | null; updateVersion: string | null;
  reason: { code: string; message: string } | null;
}
export interface LinesView {
  source: string | null; readAt: string | null;
  installed: { line: string | null; saved: boolean; version: string | null; signed: boolean; releaseId: string | null };
  lines: LineView[];
}

const UNKNOWN = 'unknown';

function updateText(l: LineView): string {
  switch (l.update) {
    case 'available': return `${l.updateVersion} available`;
    case 'switch': return `switch to ${l.updateVersion}`;
    case 'none': return l.latest === null ? 'nothing published' : l.installed || l.type === 'default' ? 'up to date' : 'none';
    case 'refused': return `refused (${l.reason?.code ?? UNKNOWN})`;
    default: return UNKNOWN;
  }
}

function latestText(l: LineView): string {
  if (l.latest === null) return l.update === 'none' ? 'none' : UNKNOWN;
  // A second version only where the newest candidate and the newest release differ and the reader would miss one.
  return l.qualification === 'candidate' && l.latestRelease ? `${l.latest} (release: ${l.latestRelease})` : l.latest;
}

/** An ended line: its final version (`latest` of its signed manifest), and the way on, which is always the owner's explicit choice. */
const endedText = (line: string, final: string | null, successor: string | null | undefined, installed = true): string =>
  `${line} has ended${final ? `: ${final} is its final version` : ''}.${!installed ? '' : successor ? ` Continue with aura update --line ${successor}` : ' aura update --list shows the other lines, aura update --line <name> switches to one'}`;

/** An installation past the final version of its ended line (an exact version, or the line ended with an earlier one). */
const notFinal = (running: string | null, final: string | null | undefined): string[] =>
  running && final && running !== final ? [`You run ${running}, not the final version ${final}. An update never goes back; aura release rollback returns to the previous release`] : [];

/** The table and the notes below it. */
export function renderLines(v: LinesView, output: OutputFormat): string {
  if (output === 'json' || output === 'yaml') return renderDocument(v, output);
  const wide = output === 'wide';
  const rows = v.lines.map((l) => ({
    LINE: l.installed ? `${l.line} *` : l.line, TYPE: l.type, STATE: l.state ?? UNKNOWN, LATEST: latestText(l), QUALIFICATION: l.qualification ?? (l.update === 'none' ? 'none' : UNKNOWN), UPDATE: updateText(l),
    ...(wide ? { ORIGIN: l.type === 'default' ? l.originLine ?? UNKNOWN : '-', SUCCESSOR: l.state === null ? UNKNOWN : l.successor ?? 'none', 'NOT ANNOUNCED': l.notAnnounced ?? '-' } : {}),
  }));
  const notes = v.lines.flatMap((l) => [
    ...(l.reason && !(l.type === 'release' && l.reason.code === 'line-eol') ? [`${l.line}: ${l.reason.message}`] : []),
    ...(l.type === 'release' && l.state === 'eol' ? [endedText(l.line, l.latest, l.successor, l.installed), ...(l.update === 'none' ? notFinal(l.installedVersion, l.latest) : [])]
      : l.installed && l.successor ? [`${l.line} has a successor: ${l.successor} (aura update --line ${l.successor})`] : []),
  ]);
  const inst = v.installed;
  return [
    `Installed: ${inst.version ?? UNKNOWN}, release line ${inst.line ?? UNKNOWN}${inst.line ? ' (*)' : ''}`,
    rows.length ? table(rows) : color.dim('No release lines found.'),
    ...new Set(notes),
  ].join('\n');
}

const refuse = (message: string, exitCode: number = EXIT.error): never => {
  const e = new Error(message) as ShellError;
  e.exitCode = exitCode;
  throw e;
};

interface UpdateAnswer {
  upToDate?: boolean; job?: string; version: string | null; line: string; fromLine?: string | null; state?: string; successor?: string | null; finalVersion?: string; needsApproval?: boolean;
}

async function run(o: { list?: boolean; line?: string; output?: string }): Promise<void> {
  if (o.list && o.line !== undefined) refuse('--list shows the release lines and --line switches to one: use one of them');
  if (o.output !== undefined && !o.list) refuse('-o, --output needs --list');
  if (o.list) {
    const output = parseOutput(o.output);
    if (output === 'name') refuse("output format 'name' does not apply here (use one of: wide, json, yaml)");
    console.log(renderLines(await api.get<LinesView>('/api/admin/release/lines'), output));
    return;
  }
  const r = await api.post<UpdateAnswer>('/api/admin/release/update', o.line === undefined ? {} : { line: o.line });
  // The source moved between the approval and its use: the server asks again for what it is now; nothing was started.
  if (r.needsApproval) refuse('the release line changed after the approval: nothing was changed. Run the command again', EXIT.notApproved);
  if (r.upToDate && r.state === 'eol') {
    ok(`Up to date: ${r.version}. Release line ${r.line} has ended.`);
    for (const n of notFinal(r.version, r.finalVersion)) console.log(color.dim(`  ${n}`));
    console.log(color.dim(`  ${r.successor ? `Its successor: aura update --line ${r.successor}` : 'Another line: aura update --line <name> (aura update --list shows them)'}`));
    return;
  }
  if (r.upToDate) {
    ok(`Nothing newer in release line ${r.line}: ${r.version} stays.`);
    if (r.successor) console.log(color.dim(`  ${r.line} has a successor: aura update --line ${r.successor}`));
    return;
  }
  ok(`${r.fromLine === r.line ? 'Update' : `Switch to release line ${r.line}`}: ${r.version} is being built (job ${r.job}). Then AuraOS restarts on it; a failure rolls back automatically.`);
  if (r.state === 'eol') console.log(color.dim(`  ${endedText(r.line, r.version, r.successor)}`));
  console.log(color.dim(`  The running version keeps working until then; \`aura release status\` shows the progress and the result.`));
}

/** The lines `--line` can take, for completion: from what the last build fetched, never a fetch. */
export async function switchableLines(): Promise<string[]> {
  const v = await api.get<LinesView>('/api/admin/release/lines?stored=1');
  return v.lines.filter((l) => l.update === 'switch' || l.update === 'available').map((l) => l.line);
}

export function registerUpdate(program: Command): void {
  program
    .command('update')
    .description('Update AuraOS itself within its release line (apps: aura nexus app update).')
    .option('--list', 'show every release line and what is available; changes nothing')
    .option('--line <name>', 'switch to another release line, e.g. rc11, or to the one main recommends (your password)')
    .option('-o, --output <format>', 'with --list: wide | json | yaml')
    .action(run);
}
