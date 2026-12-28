import type { APIRoute } from 'astro';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sessionBootInfo } from '../../../lib/desktopSession';
import { runningRelease } from '../../../lib/systemMode';

/**
 * GET /api/os/about — the single source of truth for the About panel.
 *
 * Everything is read DYNAMICALLY at request time so it always reflects the
 * running system:
 *   • version — repo root package.json
 *   • git     — current HEAD commit / branch of the AuraOS checkout at /workspace
 *   • host    — OS / hostname / IPs / node / uptime via node:os
 *   • session — boot id + desktop restore state (lib/desktopSession.ts): a
 *               reconnecting shell tab reloads once the new boot has restored
 *
 * Consumed by BOTH the shell's About dialog (logo click) and the Settings app's
 * About page, so the two never drift.
 */

const WORKSPACE = process.env['AURA_APPS_DIR']
  ? join(process.env['AURA_APPS_DIR'], '..')
  : '/workspace';

interface GitInfo {
  commit: string | null;
  commitFull: string | null;
  branch: string | null;
  subject: string | null;
  committedAt: string | null;
}

function resolveVersion(): string {
  // Normal layout: the active release's release.json (the same record `aura status` shows).
  const rel = releaseIdentity();
  if (rel?.version) return rel.version;
  try {
    const pkg = JSON.parse(readFileSync(join(WORKSPACE, 'package.json'), 'utf-8')) as { version?: string };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** version + commit of the running release (Normal layout, no .git), from its release.json; null in a checkout. */
function releaseIdentity(): { version: string | null; commit: string | null } | null {
  try {
    const r = runningRelease();
    return r ? { version: r.version, commit: r.commit } : null;
  } catch {
    return null;
  }
}

function git(args: string[]): string | null {
  try {
    const out = execFileSync('git', ['-C', WORKSPACE, ...args], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

function resolveGit(): GitInfo {
  // One call for the commit fields (unit-separated), one for the branch.
  const line = git(['log', '-1', '--format=%h%x1f%H%x1f%cI%x1f%s']);
  const [commit, commitFull, committedAt, subject] = line ? line.split('\x1f') : [];
  if (!commit) {
    // No git (release layout): the release record identifies the build.
    const full = releaseIdentity()?.commit ?? null;
    if (full) return { commit: full.slice(0, 7), commitFull: full, branch: null, subject: null, committedAt: null };
  }
  return {
    commit: commit ?? null,
    commitFull: commitFull ?? null,
    branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
    subject: subject ?? null,
    committedAt: committedAt ?? null,
  };
}

function resolveHost() {
  const ips: Array<{ iface: string; address: string; family: string }> = [];
  for (const [iface, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.internal) continue;
      ips.push({ iface, address: a.address, family: String(a.family) });
    }
  }
  return {
    os: `${os.type()} ${os.release()}`,
    platform: os.platform(),
    arch: os.arch(),
    hostname: os.hostname(),
    node: process.version,
    uptimeSec: Math.round(os.uptime()),
    cpus: os.cpus().length,
    memTotalBytes: os.totalmem(),
    ips,
  };
}

export const GET: APIRoute = () => {
  const body = {
    name: 'AuraOS',
    tagline: 'COMPLEX SYSTEMS. CLEAR FOUNDATIONS.',
    // The two lines under the tagline (Settings > About shows all three).
    subtitle: 'An Open, Composable System Platform.',
    motto: 'Simple by default. Extensible by design.',
    version: resolveVersion(),
    git: resolveGit(),
    host: resolveHost(),
    session: sessionBootInfo(),
  };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};
