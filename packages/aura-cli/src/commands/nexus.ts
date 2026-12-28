/**
 * `aura nexus *` — the AuraOS distribution CLI. Posts to the shell's
 * `/api/nexus/*` endpoints; never touches the filesystem except to read the
 * local manifest being published.
 *
 * Noun-group structure (v2):
 *   aura nexus app publish   [path]  [--to <name|url|repo>] [--kind oci|git]
 *                                    [--tag] [--channel] [--branch] [-y]
 *   aura nexus app install   <ref>   [-y] [--channel] [--scope global|user]
 *   aura nexus app update     [id]   [-y] [--all]
 *     Installing code needs the owner's approval of the exact artifact,
 *     scope and permissions (D31). In an app sandbox the CLI asks and waits
 *     for the desktop (or `aura approve <id>` on the host); -y is refused
 *     there. On the host, the operator confirms here (-y: without a prompt).
 *   aura nexus app uninstall <id>    [--purge]
 *   aura nexus app list              [--source git|oci|index|local]
 *   aura nexus app info      <ref>
 *   aura nexus registry add  <name> <url> --kind oci|git-index|git-app
 *                                    [--priority] [--mirror] [--ref]
 *   aura nexus registry list
 *   aura nexus registry remove <name>
 *   aura nexus search        [query] [--category] [--refresh]
 *
 * The flat v1 spellings (`aura nexus install`, `aura nexus publish`,
 * `aura nexus registries …`) are kept as HIDDEN aliases so nothing breaks.
 * Bare `aura nexus app publish` (no destination flags, on a TTY) runs an
 * interactive wizard; with flags it's fully non-interactive for CI.
 */
import type { Command } from 'commander';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { INSTALL_CEILING_MS } from '@aura/core';
import { hostShellCommand } from '@aura/core/runtime-master';
import { api, type ShellError } from '../lib/client.js';
import { inSandbox } from '../lib/identity.js';
import { askOwner, operatorCode, postJson, type ApprovalView } from '../lib/approval.js';
import { color, fail, info, ok, table, warn } from '../lib/format.js';
import {
  BACK, promptChoice, promptConfirm, promptSecret, promptText, PromptCancelled,
} from '../lib/prompts.js';

interface PermissionDiff {
  appId:               string;
  versionFrom:         string | null;
  versionTo:           string;
  toolsAdded:          string[];
  toolsRemoved:        string[];
  permissionsAdded:    string[];
  permissionsRemoved:  string[];
  dataProviderAdded:   boolean;
  dataProviderRemoved: boolean;
  intentFiltersAdded:  string[];
}

interface InstallRecord {
  id:          string;
  version:     string;
  source:      'oci' | 'git' | 'index' | 'local';
  ref:         string;
  digest:      string;
  channel:     string | null;
  installedAt: string;
  updatedAt:   string;
  scope?:      'system' | 'global' | 'user';
}

interface InstallResponse {
  ok:             boolean;
  record?:        InstallRecord;
  needsApproval?: boolean;
  diff?:          PermissionDiff;
  /** A pending owner approval to wait for (sandbox callers). */
  approvalId?:    string;
  display?:       ApprovalView['display'];
  level?:         ApprovalView['level'];
  /** No requester identity (the host): an operator code for this subject. */
  operatorOnly?:  boolean;
  operatorSubject?: string;
  /** Why a presented approval or code did not count. */
  refused?:       string;
  message?:       string;
  needsIdentityChoice?: boolean;
  conflict?:      IdentityConflict;
  error?:         string;
  /** A D105 refusal (e.g. refused-file): the fix, one line. */
  hint?:          string;
}

/** The store's answer when it did not install: the D105 message and hint, else the error code. */
function installFailure(res: InstallResponse, fallback: string): string {
  if (!res.message) return res.error ?? fallback;
  return `${res.error ? `${res.error}: ` : ''}${res.message}${res.hint ? `\n  hint: ${res.hint}` : ''}`;
}

type IdentityAction = 'update-existing' | 'install-as' | 'install-copy';
interface IdentityDecision { action: IdentityAction; appId?: string }
/** The store's question when an app shares an id or originId with an installed
 *  one (core AppIdentity: A switch-source, B id-taken, D same-origin). */
interface IdentityConflict {
  kind:     'switch-source' | 'id-taken' | 'same-origin';
  incoming: { appId: string; originId: string | null; version: string; name: string; sourceName?: string; ref: string };
  existing: { appId: string; originId: string | null; scope: string; sourceName?: string; ref?: string };
  choices:  IdentityAction[];
  suggestedAppId: string;
}
interface IdentityFlags { updateExisting?: boolean; switchSource?: boolean; as?: string; copy?: string | boolean }

interface InstalledItem {
  manifest: { id: string; name: string; version: string };
  record:   InstallRecord;
  isNexusInstalled: boolean;
}

interface CatalogEntry {
  id:           string;
  name:         string;
  description?: string;
  publisher?:   string;
  categories?:  string[];
  tags?:        string[];
  version?:     string;
  sourceName?:  string;
  sourceKind?:  string;
}

interface SourceEntry {
  kind:     'oci' | 'git-index' | 'git-app';
  name:     string;
  url:      string;
  priority: number;
  mirror?:  boolean;
  appRepoPrefix?: string;
  ref?:     string;
  /** Private oci registry: only the username — the password is sealed. */
  auth?:    { type: 'basic'; username: string; secret: string };
}

/** What a store's /.well-known/aura-store.json says (see api/nexus/sources/discover). */
interface StoreDescriptor {
  name:  string;
  title?: string;
  kind:  'oci';
  url:   string;
  auth:  'basic' | 'none';
  appRepoPrefix?: string;
}

/** `{error, detail}` of a failed shell call as one readable line. */
function shellErrorText(err: unknown): string {
  const e = err as ShellError;
  try {
    const b = JSON.parse(e.body ?? '') as { error?: string; detail?: string };
    if (b.error) return b.detail ? `${b.detail} (${b.error})` : b.error;
  } catch { /* not JSON */ }
  return e.message;
}

/** The username: the flag, or a prompt on a TTY. */
async function readRegistryUsername(flag: string | undefined, sourceName: string): Promise<string> {
  if (flag) return flag;
  if (!process.stdin.isTTY) fail('a login needs --username');
  const u = await promptText(`Username for ${sourceName}`);
  if (typeof u !== 'string' || !u.trim()) fail('cancelled');
  return u.trim();
}

/** The password for a registry login: piped in, or a hidden prompt. Never argv. */
async function readRegistryPassword(fromStdin: boolean | undefined, label: string): Promise<string> {
  if (fromStdin || !process.stdin.isTTY) {
    const p = await readStdin();
    if (!p) fail('no password on stdin');
    return p;
  }
  const p = await promptSecret(`Password for ${label} (hidden): `);
  if (!p) fail('cancelled');
  return p;
}

/** Minimal shape of a local app.manifest.json we read for publish. */
interface LocalManifest {
  id:       string;
  name:     string;
  version:  string;
  icon?:    string;
  description?: string;
  category?: string;
  publish?: { repo?: string; registry?: string; channels?: string[] };
  store?: {
    publisher?: string; homepage?: string; license?: string;
    tags?: string[]; longDescription?: string; screenshots?: string[];
  };
}

export function registerNexus(program: Command): void {
  const nexus = program
    .command('nexus')
    .description('Install, update, publish, and discover Aura apps via Nexus.');

  const app = nexus
    .command('app')
    .description('Publish, install, update, and inspect Aura apps.');

  const registry = nexus
    .command('registry')
    .alias('registries')
    .description('Manage the sources Nexus aggregates: OCI registries + git catalogs.');

  // ── app publish ───────────────────────────────────────────────────────────
  wirePublish(app);                       // aura nexus app publish
  wirePublish(nexus, { hidden: true });   // aura nexus publish (legacy alias)

  // ── app submit (open a store PR) ──────────────────────────────────────────
  wireSubmit(app);

  // ── app screenshots ───────────────────────────────────────────────────────
  wireScreenshots(app);

  // ── store credentials ─────────────────────────────────────────────────────
  wireStore(nexus);

  // ── app install / update / uninstall / list / info ────────────────────────
  wireInstall(app);
  wireInstall(nexus, { hidden: true });
  wireUpdate(app);
  wireUpdate(nexus, { hidden: true });
  wireUninstall(app);
  wireUninstall(nexus, { hidden: true });
  wireList(app);
  wireList(nexus, { hidden: true });
  wireInfo(app);
  wireInfo(nexus, { hidden: true });

  // ── search (lives directly under nexus) ───────────────────────────────────
  wireSearch(nexus);

  // ── registry management ───────────────────────────────────────────────────
  wireRegistry(registry);
}

// ─── app publish ────────────────────────────────────────────────────────────
function wirePublish(parent: Command, opts: { hidden?: boolean } = {}): void {
  parent
    .command('publish [path]', { hidden: opts.hidden })
    .description('Publish an app. Bare + interactive → wizard; with flags → non-interactive.')
    .option('--to <target>',     'destination: an OCI source name, registry URL, or git repo')
    .option('--kind <kind>',     'oci or git (default: oci when --to is a source/registry)')
    .option('--source <source>', '[legacy] alias of --kind: git | oci')
    .option('--repo <url>',      '[legacy] git target repo')
    .option('--registry <ref>',  '[legacy] oci target registry (name or URL)')
    .option('--tag <tag>',       'version tag (default: <version> for oci, v<version> for git)')
    .option('--channel <name>',  'channel label (extra tag pushed alongside)')
    .option('--branch <name>',   'git branch (default main)')
    .option('-y, --yes',         'skip the wizard; publish with resolved defaults')
    .option('--submit',          'after publishing, open a pull request listing the app in the store')
    .option('--store-repo <slug>', 'store index repo to submit to (owner/repo)')
    .option('--category <slug>',   'store category, when the manifest category has no store equivalent')
    .option('--accept-policy',     'attest namespace ownership + that you have read POLICY.md')
    .action(async (path: string | undefined, o: {
      to?: string; kind?: string; source?: string; repo?: string; registry?: string;
      tag?: string; channel?: string; branch?: string; yes?: boolean;
      submit?: boolean; storeRepo?: string; category?: string; acceptPolicy?: boolean;
    }) => {
      const appPath = resolve(path ?? '.');
      if (!existsSync(appPath) || !statSync(appPath).isDirectory()) {
        fail(`not a directory: ${appPath}`);
      }
      const manifest = readManifestAt(appPath);
      info(`app: ${color.cyan(manifest.id)} ${manifest.name} v${manifest.version}`);

      // Resolve kind + target from flags (legacy names included).
      let kind: 'oci' | 'git' | undefined =
        (o.kind as 'oci' | 'git' | undefined) ?? (o.source as 'oci' | 'git' | undefined);
      let toTarget = o.to ?? o.registry ?? o.repo;
      let tag = o.tag;
      let channel = o.channel;

      const hasDest = !!(kind || toTarget);
      const interactive = !hasDest && !o.yes && !!process.stdin.isTTY;
      // Set by the wizard's submit step; --submit is the non-interactive form.
      let wantSubmit = false;

      if (interactive) {
        try {
          const plan = await runPublishWizard(appPath, manifest);
          if (!plan) { info('publish cancelled'); return; }
          kind = plan.kind; toTarget = plan.to; tag = plan.tag; channel = plan.channel;
          wantSubmit = plan.submit === true;
        } catch (err) {
          if (err instanceof PromptCancelled) { info('publish cancelled'); return; }
          throw err;
        }
      } else {
        // Non-interactive defaults.
        kind = kind ?? 'oci';
        if (!toTarget) {
          toTarget = kind === 'oci'
            ? (manifest.publish?.registry ?? 'local')
            : (manifest.publish?.repo ?? gitOrigin(appPath) ?? undefined);
        }
        if (!toTarget) fail(`no publish target — pass --to (or set manifest.publish.${kind === 'oci' ? 'registry' : 'repo'})`);
        tag = tag ?? (kind === 'oci' ? manifest.version : `v${manifest.version}`);
        channel = channel ?? manifest.publish?.channels?.[0] ?? 'stable';
      }

      const body = {
        path: appPath, kind, to: toTarget,
        tag, channel, branch: o.branch,
      };
      const res = await api.post<{
        ok: boolean; source: 'git' | 'oci';
        result?: { ref: string; installCmd?: string };
        messages?: string[]; error?: string;
      }>('/api/nexus/publish', body);
      if (!res.ok || !res.result) fail(res.error ?? 'publish failed');
      for (const m of res.messages ?? []) info(`  ${m}`);
      ok(`published ${color.cyan(res.result!.ref)}`);

      if (o.submit || wantSubmit) {
        const r = res.result as PublishResult;
        await runSubmit({
          manifest,
          source: kind === 'git'
            ? { kind: 'git', ref: r.repoUrl ?? r.ref, defaultBranch: o.branch ?? 'main' }
            : { kind: 'oci', ref: r.ref },
          channel: channel ?? 'stable',
          tag:     tag ?? (kind === 'oci' ? manifest.version : `v${manifest.version}`),
          storeRepo:    o.storeRepo,
          category:     o.category,
          acceptPolicy: o.acceptPolicy || wantSubmit,
        });
      }
      if (kind === 'oci') {
        info(`  it will appear in the Nexus store — browse it or run ${color.cyan('aura nexus search --refresh')}`);
        info(`  install elsewhere: ${color.cyan(`aura nexus app install ${manifest.id}`)}`);
      } else if (res.result!.installCmd) {
        info(`  install elsewhere: ${color.cyan(res.result!.installCmd)}`);
      }
    });
}

interface PublishPlan { kind: 'oci' | 'git'; to: string; tag: string; channel?: string; submit?: boolean; }

/** Interactive publish wizard. Step machine with ⌃B back navigation, mirroring
 *  `aura dev new`. Returns null when the user declines at confirm. */
async function runPublishWizard(appPath: string, manifest: LocalManifest): Promise<PublishPlan | null> {
  type Step = 'kind' | 'target' | 'tag' | 'channel' | 'submit' | 'confirm';
  const order: Step[] = ['kind', 'target', 'tag', 'channel', 'submit', 'confirm'];
  let i = 0;
  let kind: 'oci' | 'git' = 'oci';
  let to = '';
  let tag = '';
  let channel: string | undefined;
  let submit = false;
  const CUSTOM = ' custom';
  const NONE = ' none';

  while (i < order.length) {
    const step = order[i]!;

    if (step === 'kind') {
      const r: 'oci' | 'git' | typeof BACK = await promptChoice<'oci' | 'git'>('Publish destination', [
        { value: 'oci', label: 'OCI registry', desc: 'self-describing — appears in the Nexus store automatically' },
        { value: 'git', label: 'Git repository', desc: 'install by repo URL; add a git-index/git-app source to list it' },
      ], kind === 'oci' ? 0 : 1);
      if (r === BACK) return null;   // nowhere to go back to
      kind = r; i++;
      continue;
    }

    if (step === 'target') {
      if (kind === 'oci') {
        const sources = await fetchOciSources();
        const choices = sources.map((s) => ({ value: s.name, label: s.name, desc: s.url }));
        choices.push({ value: CUSTOM, label: 'custom URL…', desc: 'enter a registry URL not yet registered' });
        const pick = await promptChoice<string>('Target OCI registry', choices,
          Math.max(0, choices.findIndex((c) => c.value === to)), { allowBack: true });
        if (pick === BACK) { i--; continue; }
        if (pick === CUSTOM) {
          const url = await promptText('Registry URL (http(s)://host:port)', {
            allowBack: true, validate: (v) => /^https?:\/\//.test(v) ? null : 'must start with http:// or https://',
          });
          if (url === BACK) continue;
          to = url;
        } else { to = pick; }
      } else {
        const def = manifest.publish?.repo ?? gitOrigin(appPath) ?? '';
        const url = await promptText('Target git repo (github.com/you/app or https URL)', {
          default: def || undefined, allowBack: true,
          validate: (v) => v ? null : 'a repo URL is required',
        });
        if (url === BACK) { i--; continue; }
        to = url;
      }
      i++;
      continue;
    }

    if (step === 'tag') {
      const defTag = kind === 'oci' ? manifest.version : `v${manifest.version}`;
      const t = await promptText('Tag', { default: defTag, allowBack: true });
      if (t === BACK) { i--; continue; }
      tag = t; i++;
      continue;
    }

    if (step === 'channel') {
      const chans = manifest.publish?.channels ?? ['stable'];
      const choices = [
        ...chans.map((c) => ({ value: c, label: c })),
        { value: NONE, label: 'none', desc: 'no channel tag' },
        { value: CUSTOM, label: 'custom…' },
      ];
      const ch = await promptChoice<string>('Channel', choices, 0, { allowBack: true });
      if (ch === BACK) { i--; continue; }
      if (ch === NONE) channel = undefined;
      else if (ch === CUSTOM) {
        const c = await promptText('Channel label', { allowBack: true });
        if (c === BACK) continue;
        channel = c || undefined;
      } else channel = ch;
      i++;
      continue;
    }

    if (step === 'submit') {
      // Only worth asking when what we just published is reachable by anyone
      // else. A local-registry publish is a test, not a release; offering to
      // list it would be an invitation to open a broken PR.
      if (isLocalTarget(to)) {
        info(color.dim(`  (skipping the store step — ${to} is not publicly reachable)`));
        submit = false;
        i++;
        continue;
      }
      info('');
      info('Listing it in the AuraOS store opens a pull request for a maintainer to review.');
      info(color.dim('  Answering yes attests that you control this app id and have read'));
      info(color.dim('  https://github.com/lacky95/auraos-store/blob/main/POLICY.md'));
      const want = await promptConfirm('Submit to the store?', false, { allowBack: true });
      if (want === BACK) { i--; continue; }
      submit = want === true;
      i++;
      continue;
    }

    // confirm
    reviewStoreMetadata(manifest);
    info('');
    info(color.bold('Publish plan'));
    info(`  kind:     ${kind}`);
    info(`  target:   ${to}`);
    info(`  tag:      ${tag}`);
    info(`  channel:  ${channel ?? color.dim('(none)')}`);
    info(`  submit:   ${submit ? color.cyan('yes — opens a store pull request') : color.dim('no')}`);
    const yes = await promptConfirm('Publish now?', true, { allowBack: true });
    if (yes === BACK) { i--; continue; }
    if (!yes) return null;
    return { kind, to, tag, channel, submit };
  }
  return null;
}

/** True when a publish target only this machine can reach. The store lists
 *  sources anyone can pull, so submitting one of these would produce an entry
 *  that resolves for nobody. */
function isLocalTarget(to: string): boolean {
  const t = to.trim().toLowerCase();
  return t === 'local'
    || t.startsWith('http://')
    || t.startsWith('localhost')
    || t.startsWith('127.')
    || t.includes('aura-com.aura.registry');
}

/** Print the storefront metadata and warn about anything missing — those
 *  fields render as '—' in the store. */
function reviewStoreMetadata(manifest: LocalManifest): void {
  info('');
  info(color.bold('Store metadata'));
  const s = manifest.store ?? {};
  const row = (label: string, val: string | undefined) =>
    info(`  ${label.padEnd(12)} ${val ? val : color.dim('—')}`);
  row('publisher', s.publisher);
  row('homepage', s.homepage);
  row('license', s.license);
  row('tags', s.tags?.length ? s.tags.join(', ') : undefined);
  row('screenshots', s.screenshots?.length ? `${s.screenshots.length} url(s)` : undefined);
  if (!s.publisher) warn('no store.publisher — shows as "—" in the store');
  if (!s.longDescription) warn('no store.longDescription — the detail page will be sparse');
}

async function fetchOciSources(): Promise<SourceEntry[]> {
  try {
    const cfg = await api.get<{ sources: SourceEntry[] }>('/api/nexus/sources');
    return cfg.sources.filter((s) => s.kind === 'oci');
  } catch { return []; }
}

function gitOrigin(appPath: string): string | undefined {
  try {
    const url = execFileSync('git', ['-C', appPath, 'remote', 'get-url', 'origin'],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 }).toString().trim();
    return url || undefined;
  } catch { return undefined; }
}

function readManifestAt(appPath: string): LocalManifest {
  const p = join(appPath, 'app.manifest.json');
  if (!existsSync(p)) fail(`no app.manifest.json in ${appPath}`);
  try {
    return JSON.parse(readFileSync(p, 'utf-8')) as LocalManifest;
  } catch (err) {
    return fail(`invalid app.manifest.json: ${(err as Error).message}`);
  }
}

// ─── app install ──────────────────────────────────────────────────────────
/**
 * POST and keep the server's own error message and hint.
 *
 * `api.post` throws on any non-2xx, and the store routes answer user errors
 * with a 400 whose body carries a precisely worded `error` and a `hint` for
 * fixing it. Without this the caller's error rendering never runs and the user
 * sees a raw `POST /api/... failed with 400: {"ok":false,...}` instead — the
 * information is all there, just wrapped in the wrong thing.
 */
async function postStore<T>(path: string, body: unknown): Promise<T> {
  try {
    return await api.post<T>(path, body);
  } catch (err) {
    const raw = (err as { body?: string }).body;
    if (raw) {
      try { return JSON.parse(raw) as T; } catch { /* not JSON — rethrow below */ }
    }
    throw err;
  }
}

// ─── app submit ─────────────────────────────────────────────────────────────
/** What `/api/nexus/publish` actually returns for a git publish — richer than
 *  the CLI historically typed. `repoUrl` is what a store entry needs. */
interface PublishResult { ref: string; repoUrl?: string; tag?: string; installCmd?: string }

interface SubmitArgs {
  manifest:      LocalManifest;
  source:        { kind: 'git' | 'oci'; ref: string; defaultBranch?: string };
  channel:       string;
  tag:           string;
  storeRepo?:    string;
  category?:     string;
  dryRun?:       boolean;
  updateMetadata?: boolean;
  noCodeowners?: boolean;
  force?:        boolean;
  acceptPolicy?: boolean;
}

/** POST the submission and render the outcome. Shared by `app submit` and
 *  `app publish --submit` so the two cannot drift. */
async function runSubmit(a: SubmitArgs): Promise<void> {
  const res = await postStore<{
    ok: boolean; storeRepo: string; error?: string; hint?: string;
    messages?: string[];
    result?: {
      problems: Array<{ field: string; severity: 'error' | 'warn'; message: string }>;
      entryYaml: string; change: 'create' | 'update'; branch: string;
      prUrl?: string; unchanged?: boolean; mode?: 'owner' | 'fork'; diffStat?: string;
    };
  }>('/api/nexus/submit', {
    manifest: a.manifest, source: a.source, channel: a.channel, tag: a.tag,
    storeRepo: a.storeRepo, category: a.category,
    dryRun: a.dryRun, updateMetadata: a.updateMetadata,
    noCodeowners: a.noCodeowners, force: a.force, acceptPolicy: a.acceptPolicy,
  });

  for (const m of res.messages ?? []) info(`  ${m}`);

  if (!res.ok || !res.result) {
    if (res.error) console.error(`\n${color.red('✗')} ${res.error}`);
    if (res.hint)  info(`  ${res.hint}`);
    fail('submission failed');
  }

  const r = res.result;
  for (const p of r.problems.filter((x) => x.severity === 'warn')) {
    warn(`${p.field}: ${p.message}`);
  }

  if (r.unchanged) {
    ok(`${color.cyan(res.storeRepo)} already lists this exact entry — nothing to do`);
    return;
  }
  if (a.dryRun) {
    info('');
    info(color.dim(`  would open: ${r.change === 'create' ? 'a new listing' : 'an update'} on branch ${r.branch}`));
    if (r.diffStat) for (const l of r.diffStat.split('\n')) info(`  ${l}`);
    info('');
    for (const l of r.entryYaml.trimEnd().split('\n')) info(color.dim(`  ${l}`));
    ok('dry run — nothing was pushed');
    return;
  }
  ok(`${r.change === 'create' ? 'submitted' : 'updated'} ${color.cyan(res.storeRepo)} — ${r.prUrl}`);
  info('  a maintainer reviews and merges it; the index rebuilds on merge.');
}

function wireSubmit(parent: Command): void {
  parent
    .command('submit [path]')
    .description('Open a pull request listing an already-published app in the store.')
    .option('--kind <kind>',       'how it was published: git | oci (default: git)')
    .option('--from <ref>',        'the published source: a git repo or an OCI ref')
    .option('--tag <tag>',         'the published tag (default: v<version> for git, <version> for oci)')
    .option('--channel <name>',    'channel the tag belongs to', 'stable')
    .option('--branch <name>',     'default branch of the source repo', 'main')
    .option('--store-repo <slug>', 'store index repo (owner/repo)')
    .option('--category <slug>',   'store category, when the manifest category has no store equivalent')
    .option('--dry-run',           'show the entry and the diff without touching GitHub')
    .option('--update-metadata',   'refresh the whole entry, not just the channel tag')
    .option('--no-codeowners',     'do not claim the entry in CODEOWNERS')
    .option('--force',             'overwrite a submission branch someone has edited')
    .option('--accept-policy',     'attest namespace ownership + that you have read POLICY.md')
    .action(async (path: string | undefined, o: {
      kind?: string; from?: string; tag?: string; channel: string; branch: string;
      storeRepo?: string; category?: string; dryRun?: boolean; updateMetadata?: boolean;
      codeowners?: boolean; force?: boolean; acceptPolicy?: boolean;
    }) => {
      const appPath = resolve(path ?? '.');
      if (!existsSync(appPath) || !statSync(appPath).isDirectory()) fail(`not a directory: ${appPath}`);
      const manifest = readManifestAt(appPath);
      info(`app: ${color.cyan(manifest.id)} ${manifest.name} v${manifest.version}`);

      const kind = (o.kind === 'oci' ? 'oci' : 'git') as 'git' | 'oci';
      // Fall back to what the manifest says it publishes to, then to the app
      // dir's own origin — the same resolution order publish uses.
      const from = o.from
        ?? (kind === 'git' ? (manifest.publish?.repo ?? gitOrigin(appPath)) : manifest.publish?.registry);
      if (!from) {
        fail(`no published source — pass --from (e.g. --from github.com/you/repo)`);
      }
      const tag = o.tag ?? (kind === 'oci' ? manifest.version : `v${manifest.version}`);

      await runSubmit({
        manifest,
        source: { kind, ref: from!, defaultBranch: o.branch },
        channel: o.channel, tag,
        storeRepo: o.storeRepo, category: o.category,
        dryRun: o.dryRun, updateMetadata: o.updateMetadata,
        noCodeowners: o.codeowners === false,
        force: o.force, acceptPolicy: o.acceptPolicy,
      });
    });
}


// ─── app screenshots ────────────────────────────────────────────────────────
/** Screenshots change on their own schedule — a better picture is not a new
 *  release — so they get their own command rather than riding on publish. */
function wireScreenshots(parent: Command): void {
  const shots = parent
    .command('screenshots')
    .alias('shots')
    .description('Add, replace, remove or list the screenshots on a store listing (the git store, or an OCI registry with --registry).');

  const call = async (
    appId: string,
    action: 'list' | 'add' | 'remove' | 'replace',
    o: { source?: string; index?: number; storeRepo?: string; registry?: string; dryRun?: boolean; force?: boolean },
  ) => {
    const res = await postStore<{
      ok: boolean; storeRepo: string; kind?: 'oci'; error?: string; hint?: string; messages?: string[];
      result?: {
        appId: string; screenshots: string[];
        uploaded?: { path: string; url: string; bytes: number };
        deleted?: string; prUrl?: string; unchanged?: boolean; diffStat?: string;
      };
    }>('/api/nexus/screenshots', {
      appId, action, source: o.source, index: o.index,
      storeRepo: o.storeRepo, registry: o.registry, dryRun: o.dryRun, force: o.force,
    });

    for (const m of res.messages ?? []) info(`  ${m}`);
    if (!res.ok || !res.result) {
      if (res.error) console.error(`\n${color.red('✗')} ${res.error}`);
      if (res.hint)  info(`  ${res.hint}`);
      fail('screenshots: no change made');
    }

    const r = res.result;
    if (!r.screenshots.length) info(color.dim('  (no screenshots)'));
    r.screenshots.forEach((u, i) => info(`  ${color.dim(String(i + 1) + '.')} ${u}`));

    if (action === 'list') return;
    if (r.unchanged) { ok('nothing to change'); return; }
    if (o.dryRun)    { ok('dry run — nothing was pushed'); return; }
    if (res.kind === 'oci') { ok(`${color.cyan(res.storeRepo)} — listing updated`); return; }
    ok(`${color.cyan(res.storeRepo)} — ${r.prUrl}`);
    info('  a maintainer reviews and merges it; the listing updates on merge.');
  };

  const common = (c: Command) => c
    .option('--registry <alias>',  'an OCI source: edit the listing in that registry instead of the git store')
    .option('--store-repo <slug>', 'store index repo (owner/repo)')
    .option('--dry-run',           'show the change without touching GitHub')
    .option('--force',             'overwrite a screenshot branch someone has edited');

  common(shots.command('list <appId>')
    .description('Show the screenshots currently listed, numbered.'))
    .action(async (appId: string, o: { storeRepo?: string; registry?: string }) => {
      await call(appId, 'list', o);
    });

  common(shots.command('add <appId> <image>')
    .description('Add a screenshot. <image> is a local file (uploaded to the store) or an https URL.'))
    .action(async (appId: string, image: string, o: { storeRepo?: string; registry?: string; dryRun?: boolean; force?: boolean }) => {
      await call(appId, 'add', { ...o, source: image });
    });

  common(shots.command('replace <appId> <n> <image>')
    .description('Replace screenshot <n> (as printed by `list`).'))
    .action(async (appId: string, n: string, image: string, o: { storeRepo?: string; registry?: string; dryRun?: boolean; force?: boolean }) => {
      await call(appId, 'replace', { ...o, index: Number(n), source: image });
    });

  common(shots.command('remove <appId> <n>')
    .description('Remove screenshot <n>. An image this store hosts is deleted with it.'))
    .action(async (appId: string, n: string, o: { storeRepo?: string; registry?: string; dryRun?: boolean; force?: boolean }) => {
      await call(appId, 'remove', { ...o, index: Number(n) });
    });
}

// ─── store credentials ──────────────────────────────────────────────────────
/** Read all of stdin — used for piping a secret in rather than typing it. */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}

function wireStore(parent: Command): void {
  const store = parent.command('store').description('Credentials + status for submitting to the app store.');

  store
    .command('login')
    .description('Store a GitHub token for store submissions (sealed in Aura Context, injected into no app).')
    .action(async () => {
      info('A fine-grained token needs Contents and Pull requests: read and write.');
      info('If you already use the GitHub CLI, `gh auth login` is enough — no token needed here.');
      // Read from stdin when piped, the way `gh auth login --with-token` does:
      // it keeps the value out of shell history, out of argv (where `ps` would
      // show it) and out of the terminal scrollback.
      const token = process.stdin.isTTY
        ? await promptText('GitHub token (input is visible — piping is safer: aura nexus store login < token.txt)')
        : await readStdin();
      if (!token) { info('cancelled'); return; }
      // inject: [] — sealed in the KV and handed to no app container. Both
      // other targets are broadcast to every app, which is not acceptable for
      // a credential that can write to repositories.
      await api.post('/api/os/context', {
        key: 'GITHUB_TOKEN', value: token, kind: 'secret', inject: [],
      });
      ok('stored GITHUB_TOKEN (OS only — not injected into any app)');
    });

  store
    .command('status')
    .description('Show which store submissions target, and whether a token is available.')
    .action(async () => {
      const res = await api.get<{
        storeRepo: string; tokenOrigin: string | null; login: string | null;
        mode: 'owner' | 'fork' | null; error?: string;
      }>('/api/nexus/submit');
      info(`store:  ${color.cyan(res.storeRepo)}`);
      info(`token:  ${res.tokenOrigin
        ? `${res.tokenOrigin === 'gh' ? 'gh auth' : 'Aura Context'}`
        : color.red('none')}`);
      info(`user:   ${res.login ?? color.dim('—')}`);
      // owner = can push a branch straight to the store; fork = we open the PR
      // from a fork of it. Worth surfacing, because it changes what a failure
      // later on will mean.
      info(`mode:   ${res.mode === 'owner' ? 'owner (direct branch)'
        : res.mode === 'fork' ? 'fork (PR from your fork)'
        : color.dim('—')}`);
      if (res.error) warn(res.error);
      if (!res.tokenOrigin) {
        info('  run `gh auth login`, or `aura nexus store login` to store a token');
      }
    });
}

function wireInstall(parent: Command, opts: { hidden?: boolean } = {}): void {
  identityOptions(parent
    .command('install <ref>', { hidden: opts.hidden })
    .description('Install an app. <ref> can be a git URL, OCI tag, index id, or local path.')
    .option('-y, --yes',             'host only: approve as the operator without a prompt')
    .option('--channel <name>',      'channel to install (when <ref> is an index id)', 'stable')
    .option('--scope <global|user>', 'install into this scope (default: global)', 'global')
    .option('--force',               'replace the app even if it is a dev checkout (`aura dev checkout`)'))
    .action(async (rawRef: string, o: { yes?: boolean; channel?: string; scope?: string; force?: boolean } & IdentityFlags) => {
      const ref = normaliseRef(rawRef);
      if (o.scope === 'system') fail('cannot install into system scope');
      const scope = o.scope === 'user' ? 'user' : 'global';

      const res = await installWithChoices('/api/nexus/install', { ref, scope, ...(o.force ? { force: true } : {}) }, o, 'install');
      if (!res) { info('install cancelled'); return; }
      if (!res.ok || !res.record) fail(installFailure(res, 'install failed'));
      ok(`installed ${color.cyan(res.record!.id)} (${res.record!.version}) from ${res.record!.source} → scope:${res.record!.scope ?? scope}`);
      info(`  ref:    ${res.record!.ref}`);
      if (res.record!.digest) info(`  digest: ${res.record!.digest.slice(0, 16)}`);
    });
}

/** The flags that answer an identity question without a prompt. */
function identityOptions(cmd: Command): Command {
  return cmd
    .option('--update-existing', 'if it is the same app as an installed one (originId): update that app')
    .option('--switch-source',   'alias of --update-existing: the installed app now updates from this source')
    .option('--as <appId>',      'install it under this local id (update: if its id now belongs to a different app)')
    .option('--copy [appId]',    'install an independent copy (new id + new originId, no updates from the source)');
}

function decisionFromFlags(o: IdentityFlags): IdentityDecision | undefined {
  const picked = [o.updateExisting || o.switchSource, o.as, o.copy].filter(Boolean).length;
  if (picked > 1) fail('pass only one of --update-existing / --as / --copy');
  if (o.updateExisting || o.switchSource) return { action: 'update-existing' };
  if (o.as) return { action: 'install-as', appId: o.as };
  if (o.copy) return { action: 'install-copy', ...(typeof o.copy === 'string' ? { appId: o.copy } : {}) };
  return undefined;
}

const IDENTITY_TEXT: Record<IdentityConflict['kind'], (c: IdentityConflict) => string> = {
  'switch-source': (c) => `${c.existing.appId} is already installed${c.existing.sourceName ? ` from ${c.existing.sourceName}` : ''} — the same app (originId ${c.incoming.originId}) is offered by ${c.incoming.sourceName ?? c.incoming.ref}.`,
  'id-taken':      (c) => `${c.existing.appId} is already installed and is a ${c.existing.originId && c.incoming.originId ? 'DIFFERENT app' : 'possibly different app (no originId to compare)'} — the store will not replace it silently.`,
  'same-origin':   (c) => `${c.incoming.appId} is the same app (originId ${c.incoming.originId}) as your installed ${c.existing.appId}.`,
};
const ACTION_LABEL: Record<IdentityAction, (c: IdentityConflict) => { label: string; desc: string }> = {
  'update-existing': (c) => ({ label: `update ${c.existing.appId}`, desc: `replace it with ${c.incoming.version} from this source (it keeps its id${c.kind === 'id-taken' ? '' : ' and data'})` }),
  'install-as':      (c) => ({ label: 'install under another id', desc: `keep ${c.existing.appId}; install this one as e.g. ${c.suggestedAppId}` }),
  'install-copy':    (c) => ({ label: 'install an independent copy', desc: `new id + new originId (e.g. ${c.suggestedAppId}); no updates from the source` }),
};

/** Ask how to resolve an identity conflict. null = cancelled. */
async function askIdentity(c: IdentityConflict, preset: IdentityDecision | undefined): Promise<IdentityDecision | null> {
  info('');
  warn(IDENTITY_TEXT[c.kind](c));
  if (preset) {
    if (!c.choices.includes(preset.action)) {
      fail(`${preset.action} is not possible here — choose one of: ${c.choices.map(flagFor).join(', ')}`);
    }
    return preset;
  }
  if (!process.stdin.isTTY) {
    fail(`decide how to install it: ${c.choices.map(flagFor).join(' | ')} (or run interactively)`);
  }
  try {
    const CANCEL = ' cancel';
    const pick = await promptChoice<string>('What should happen?', [
      ...c.choices.map((a) => ({ value: a, ...ACTION_LABEL[a](c) })),
      { value: CANCEL, label: 'cancel', desc: 'install nothing' },
    ], 0);
    if (pick === BACK || pick === CANCEL) return null;
    const action = pick as IdentityAction;
    if (action === 'update-existing') return { action };
    const appId = await promptText('Local app id', {
      default: c.suggestedAppId,
      validate: (v) => (/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/.test(v) ? null : 'reverse-domain id, e.g. com.example.app'),
    });
    if (appId === BACK) return null;
    return { action, appId };
  } catch (err) {
    if (err instanceof PromptCancelled) return null;
    throw err;
  }
}

function flagFor(a: IdentityAction): string {
  return a === 'update-existing' ? '--update-existing' : a === 'install-as' ? '--as <appId>' : '--copy [appId]';
}

/**
 * POST an install/update, answering the store's questions: the identity of
 * the app (A/B/D) first, then the owner's approval (D31). Each answer is a
 * re-POST: the identity decision in the body, the approval as
 * `X-Aura-Approval` (sandbox) or an operator code (host). null = cancelled
 * or not approved.
 */
export async function installWithChoices(
  path: string, body: Record<string, unknown>, o: { yes?: boolean } & IdentityFlags, verb: 'install' | 'update',
): Promise<InstallResponse | null> {
  if (o.yes && inSandbox()) {
    fail('-y is not available in an app sandbox: the owner approves installs in the desktop. Run it without -y.');
  }
  // On install, --as / --copy are sent up front: the store does not ask when
  // the same app is already installed (it would just update it), so a flag
  // held back for a question was silently ignored. The store checks them
  // against the situation and refuses what does not fit. --update-existing,
  // and every flag on update, only answer a question once the store asks.
  const preset = decisionFromFlags(o);
  let identity: IdentityDecision | undefined =
    verb === 'install' && preset && preset.action !== 'update-existing' ? preset : undefined;
  let approvalId: string | undefined;
  let operator: string | undefined;
  for (let round = 0; round < 4; round++) {
    // The kernel answers when the install is done: it may build aura-base and provision first
    // (INSTALL_CEILING_MS), longer than fetch's 300 s header timeout (run 20261207-115516-vm6).
    const res = await postJson<InstallResponse>(
      path,
      { ...body, ...(identity ? { identity } : {}), ...(operator ? { operatorCode: operator } : {}) },
      { ...(approvalId ? { approvalId } : {}), waitUpTo: INSTALL_CEILING_MS },
    );
    if (res.error === 'access-denied' || res.error === 'unauthenticated') {
      // D31: only the owner, the System Terminal and the host operator install.
      fail(`${verb} refused: only the owner may ${verb} apps. Use the Nexus app in the desktop, `
        + 'run this command in the System Terminal (the owner approves it there), '
        + `or run it on the host: ${hostShellCommand('aura …')}`);
    }
    if (res.needsIdentityChoice && res.conflict) {
      if (identity) fail('the store asked about the app identity again — giving up');
      const d = await askIdentity(res.conflict, preset);
      if (!d) return null;
      identity = d;
      continue;
    }
    if (res.needsApproval) {
      if (approvalId || operator) {
        // The artifact, scope or permissions changed since (a moved tag): approve again.
        warn(`the approval did not cover this ${verb}${res.refused ? ` (${res.refused})` : ''} — asking again`);
      }
      approvalId = undefined;
      operator = undefined;
      if (res.diff) printPermissionDiff(res.diff);
      if (res.operatorOnly && res.operatorSubject) {
        // The host: the operator stands in for the owner (D18).
        if (!o.yes) {
          if (!process.stdin.isTTY) fail(`pass -y to approve this ${verb} as the host operator`);
          try {
            if (await promptConfirm(`Approve and ${verb} as the host operator?`, false) !== true) return null;
          } catch (err) {
            if (err instanceof PromptCancelled) return null;
            throw err;
          }
        }
        operator = await operatorCode(res.operatorSubject);
        continue;
      }
      if (!res.approvalId) return res;
      const answer = await askOwner({ ...res, needsApproval: true }, { print: info });
      if ('refused' in answer) {
        warn(answer.refused);
        return null;
      }
      approvalId = answer.approvalId;
      continue;
    }
    return res;
  }
  fail(`${verb}: too many rounds of questions`);
}

// ─── app update ─────────────────────────────────────────────────────────────
function wireUpdate(parent: Command, opts: { hidden?: boolean } = {}): void {
  identityOptions(parent
    .command('update [id]', { hidden: opts.hidden })
    .description('Re-resolve an installed app and reinstall if updated.')
    .option('-y, --yes', 'host only: approve as the operator without a prompt')
    .option('--all',     'update every Nexus-installed app (dev checkouts are skipped)')
    .option('--force',   'also replace an app that is a dev checkout (`aura dev checkout`)'))
    .action(async (id: string | undefined, o: { yes?: boolean; all?: boolean; force?: boolean } & IdentityFlags) => {
      if (!id && !o.all) fail('pass an <id> or --all');
      if (o.force && !id) fail('--force replaces a dev checkout — name the one <id>, not --all');
      const ids: string[] = id
        ? [id]
        : (await api.get<InstalledItem[]>('/api/nexus/installed'))
            .filter((it) => it.isNexusInstalled && it.record.source !== 'local' && !(it.record as { detached?: boolean }).detached)
            .map((it) => it.manifest.id);
      if (ids.length === 0) { info('no Nexus-installed apps to update'); return; }
      for (const i of ids) {
        info(`updating ${i}...`);
        const res = await installWithChoices(`/api/nexus/update/${encodeURIComponent(i)}`, o.force ? { force: true } : {}, o, 'update');
        if (!res) { info(`  → ${i} skipped`); continue; }
        // A failed update (e.g. onUpdate refused it and the previous version is back) is a failure of the command:
        // non-zero exit, while --all still goes on with the next app.
        if (!res.ok) { info(`  → ${i} failed: ${installFailure(res, '<unknown>')}`); process.exitCode = 1; }
        else        ok(`  → ${i} updated to ${res.record?.version ?? '<?>'}`);
      }
    });
}

// ─── app uninstall ────────────────────────────────────────────────────────
function wireUninstall(parent: Command, opts: { hidden?: boolean } = {}): void {
  parent
    .command('uninstall <id>', { hidden: opts.hidden })
    .description('Remove an installed app. Per-app data preserved unless --purge.')
    .option('--purge', 'also remove the app\'s persistent data in /data/apps/<id>/')
    .action(async (id: string, o: { purge?: boolean }) => {
      const qs = o.purge ? '?purge=1' : '';
      const res = await api.post<{ ok: boolean; id: string; purged: boolean }>(
        `/api/nexus/uninstall/${encodeURIComponent(id)}${qs}`,
      );
      if (!res.ok) fail('uninstall failed');
      ok(`uninstalled ${id}${res.purged ? ' (data purged)' : ''}`);
    });
}

// ─── app list ───────────────────────────────────────────────────────────────
function wireList(parent: Command, opts: { hidden?: boolean } = {}): void {
  parent
    .command('list', { hidden: opts.hidden })
    .alias('ls')
    .description('List installed apps + their Nexus source.')
    .option('--source <source>', 'filter by source: git, oci, index, local')
    .action(async (o: { source?: string }) => {
      const rows = await api.get<InstalledItem[]>('/api/nexus/installed');
      const filtered = o.source ? rows.filter((r) => r.record.source === o.source) : rows;
      if (filtered.length === 0) { info('no apps installed'); return; }
      console.log(table(
        filtered.map((r) => ({
          id:      r.manifest.id,
          version: r.manifest.version,
          scope:   (r as { scope?: string }).scope ?? r.record.scope ?? 'system',
          source:  r.record.source,
          ref:     r.record.source === 'local' ? r.record.ref : shortenRef(r.record.ref),
        })),
        ['id', 'version', 'scope', 'source', 'ref'],
      ));
    });
}

// ─── app info ───────────────────────────────────────────────────────────────
function wireInfo(parent: Command, opts: { hidden?: boolean } = {}): void {
  parent
    .command('info <ref>', { hidden: opts.hidden })
    .description('Preview an install: resolve the ref, fetch into a sandbox, show the manifest + permission diff.')
    .action(async (rawRef: string) => {
      const ref = normaliseRef(rawRef);
      const res = await api.post<{
        ok: boolean;
        resolved?: { source: string; address: string; digest: string };
        manifest?: { id: string; name: string; version: string };
        diff?: PermissionDiff;
        error?: string;
      }>('/api/nexus/preview', { ref });
      if (!res.ok || !res.resolved || !res.manifest) fail(res.error ?? 'preview failed');
      ok(`${res.manifest!.id} ${res.manifest!.version}`);
      info(`  source:  ${res.resolved!.source}`);
      info(`  address: ${res.resolved!.address}`);
      if (res.resolved!.digest) info(`  digest:  ${res.resolved!.digest.slice(0, 16)}`);
      if (res.diff) printPermissionDiff(res.diff, { compact: true });
    });
}

// ─── search ─────────────────────────────────────────────────────────────────
function wireSearch(parent: Command): void {
  parent
    .command('search [query]')
    .description('Search the aggregated app catalog by id, name, description, or tag.')
    .option('--category <slug>', 'filter by category slug')
    .option('--refresh',         're-fetch every source before searching')
    .action(async (query: string | undefined, o: { category?: string; refresh?: boolean }) => {
      const qs = new URLSearchParams();
      if (query) qs.set('q', query);
      if (o.category) qs.set('category', o.category);
      if (o.refresh) qs.set('refresh', '1');
      const res = await api.get<{ results: CatalogEntry[] }>(`/api/nexus/search?${qs}`);
      if (res.results.length === 0) {
        info('no matches (no sources registered, or all offline)');
        return;
      }
      console.log(table(
        res.results.map((e) => ({
          id:          e.id,
          name:        e.name,
          version:     e.version ?? '-',
          source:      e.sourceName ?? '-',
          publisher:   e.publisher ?? '-',
          description: (e.description ?? '').slice(0, 48),
        })),
        ['id', 'name', 'version', 'source', 'publisher', 'description'],
      ));
    });
}

// ─── registry management ──────────────────────────────────────────────────
function wireRegistry(registry: Command): void {
  registry
    .command('list', { isDefault: true })
    .description('Print every registered source with its kind, priority + flags.')
    .action(async () => {
      const cfg = await api.get<{ sources: SourceEntry[] }>('/api/nexus/sources');
      if (!cfg.sources.length) { info('no sources configured.'); return; }
      const rows = [...cfg.sources]
        .sort((a, b) => a.priority - b.priority)
        .map((e) => ({
          NAME:     e.name,
          KIND:     e.kind,
          URL:      e.url,
          PRIORITY: String(e.priority),
          EXTRA:    e.kind === 'oci'
            ? [e.mirror ? 'mirror' : '', e.appRepoPrefix ? `prefix:${e.appRepoPrefix}` : '', e.auth ? `login:${e.auth.username}` : ''].filter(Boolean).join(' ')
            : (e.ref ? `ref:${e.ref}` : ''),
        }));
      console.log(table(rows));
    });

  registry
    .command('add <name-or-address> [url]')
    .description('Add a source. With ONE argument (a store address like apps.acme.com) the store describes itself via /.well-known/aura-store.json. Otherwise declare its kind — a git repo is either a catalog (git-index) or a single app (git-app).')
    .option('--kind <kind>',     'oci | git-index | git-app (default: oci)', 'oci')
    .option('--priority <n>',    'lower = checked first', '10')
    .option('--mirror',          '[oci] probe this registry for ANY ref before the canonical host')
    .option('--prefix <path>',   '[oci] repo path the apps live under (default aura-apps; a URL path sets it too: https://host/team/apps)')
    .option('--ref <ref>',       '[git-*] branch/tag/commit (default remote HEAD)')
    .option('--name <name>',     '[by address] use this source name instead of the one the store suggests')
    .option('--username <user>', '[oci] login for a private registry (the password is asked for, or piped in)')
    .option('--password-stdin',  '[oci] read the password from stdin: echo "$PW" | aura nexus registry add … --username me --password-stdin')
    .action(async (first: string, url: string | undefined, o: {
      kind?: string; priority?: string; mirror?: boolean; prefix?: string; ref?: string; name?: string;
      username?: string; passwordStdin?: boolean;
    }) => {
      let name = first;
      let kind = (o.kind ?? 'oci') as SourceEntry['kind'];
      let appRepoPrefix: string | undefined = o.prefix?.replace(/^\/+|\/+$/g, '') || undefined;
      let needsLogin = !!o.username;
      if (url === undefined) {
        // One argument: a store address — ask the store what it is.
        info(`looking up the store at ${first}…`);
        let store: StoreDescriptor;
        try {
          store = (await api.post<{ store: StoreDescriptor }>('/api/nexus/sources/discover', { address: first })).store;
        } catch (err) { fail(shellErrorText(err)); }
        name = o.name ?? store!.name;
        url = store!.url;
        kind = 'oci';
        appRepoPrefix ??= store!.appRepoPrefix;
        needsLogin ||= store!.auth === 'basic';
        info(`found ${color.cyan(store!.title ?? store!.name)} → ${url}${appRepoPrefix ? ` (apps under ${appRepoPrefix}/)` : ''}${store!.auth === 'basic' ? ' (needs a login)' : ''}`);
      }
      if (!['oci', 'git-index', 'git-app'].includes(kind)) {
        fail(`invalid --kind '${kind}' (expected oci | git-index | git-app)`);
      }
      if (kind === 'oci' && !/^https?:\/\//.test(url)) {
        fail('oci url must start with http:// or https://');
      }
      if (needsLogin && kind !== 'oci') fail('--username is only supported for oci registries');

      const body: Record<string, unknown> = { kind, name, url, priority: Number(o.priority ?? 10) };
      if (kind === 'oci' && o.mirror) body['mirror'] = true;
      if (kind !== 'oci' && o.ref)    body['ref'] = o.ref;
      if (appRepoPrefix)              body['appRepoPrefix'] = appRepoPrefix;
      if (needsLogin) {
        const username = await readRegistryUsername(o.username, name);
        body['username'] = username;
        body['password'] = await readRegistryPassword(o.passwordStdin, `${username}@${name}`);
      }

      info(kind === 'oci' ? 'checking the registry…' : 'validating source (cloning/fetching)…');
      let res: { apps?: number };
      try {
        res = await api.post<{ ok?: boolean; apps?: number }>('/api/nexus/sources', body);
      } catch (err) { fail(shellErrorText(err)); }
      const found = res!.apps !== undefined ? ` — ${res!.apps} app${res!.apps === 1 ? '' : 's'}` : '';
      ok(`added ${kind} source ${color.cyan(name)} → ${url}${needsLogin ? ' (login saved)' : ''}${found}`);
    });

  registry
    .command('login <name>')
    .description('Set or change the login of a private oci source (checked against the registry, sealed as an OS-only secret).')
    .option('--username <user>', 'username (asked for when omitted)')
    .option('--password-stdin',  'read the password from stdin')
    .action(async (name: string, o: { username?: string; passwordStdin?: boolean }) => {
      const username = await readRegistryUsername(o.username, name);
      const password = await readRegistryPassword(o.passwordStdin, `${username}@${name}`);
      try {
        const res = await api.put<{ apps?: number }>(`/api/nexus/sources/${encodeURIComponent(name)}/credentials`, { username, password });
        ok(`login for ${color.cyan(name)} saved${res.apps !== undefined ? ` — ${res.apps} app${res.apps === 1 ? '' : 's'}` : ''}`);
      } catch (err) { fail(shellErrorText(err)); }
    });

  registry
    .command('logout <name>')
    .description('Forget the login of an oci source (the source stays).')
    .action(async (name: string) => {
      try { await api.del(`/api/nexus/sources/${encodeURIComponent(name)}/credentials`); }
      catch (err) { fail(shellErrorText(err)); }
      ok(`login for ${color.cyan(name)} removed`);
    });

  registry
    .command('remove <name>')
    .description('Remove a source by name. Refuses to remove the last OCI registry.')
    .action(async (name: string) => {
      const res = await api.del<{ ok?: boolean; error?: string; detail?: string }>(
        `/api/nexus/sources/${encodeURIComponent(name)}`,
      );
      if (!res.ok) fail(`${res.error}${res.detail ? ` — ${res.detail}` : ''}`);
      ok(`removed source ${color.cyan(name)}`);
    });
}

/** Normalise a user-typed ref so the shell receives an absolute path when the
 *  user meant a local directory. Anything else passes through. */
function normaliseRef(s: string): string {
  if (s.startsWith('./') || s.startsWith('../') || s.startsWith('/')) {
    const abs = resolve(s);
    return existsSync(abs) ? abs : s;
  }
  return s;
}

function shortenRef(s: string): string {
  return s.length > 60 ? s.slice(0, 57) + '...' : s;
}

interface DiffPrintOpts { compact?: boolean; }

function printPermissionDiff(diff: PermissionDiff, opts: DiffPrintOpts = {}): void {
  const v = diff.versionFrom ? `${diff.versionFrom} → ${diff.versionTo}` : diff.versionTo;
  if (!opts.compact) {
    info('');
    info(color.bold(`Review install: ${diff.appId} (${v})`));
  }
  if (diff.toolsAdded.length)         info(`  ${color.yellow('+ tools')}        ${diff.toolsAdded.join(', ')}`);
  if (diff.toolsRemoved.length)       info(`  ${color.dim('- tools')}        ${diff.toolsRemoved.join(', ')}`);
  if (diff.permissionsAdded.length)   info(`  ${color.yellow('+ permissions')}  ${diff.permissionsAdded.join(', ')}`);
  if (diff.permissionsRemoved.length) info(`  ${color.dim('- permissions')}  ${diff.permissionsRemoved.join(', ')}`);
  if (diff.dataProviderAdded)         info(`  ${color.yellow('+ data provider')}   exposes /api/data/${diff.appId}/...`);
  if (diff.dataProviderRemoved)       info(`  ${color.dim('- data provider')}   no longer exposed`);
  if (diff.intentFiltersAdded.length) {
    info(`  ${color.yellow('+ intent filters')}:`);
    for (const f of diff.intentFiltersAdded) info(`      ${f}`);
  }
}
