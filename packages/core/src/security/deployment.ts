/**
 * D117.9: the deployment entries of the Central Security Registry (`deploy.*`, class `deployment`,
 * source `deployment`) and the probes behind their values. The host operator decides them at
 * install or deploy time (install.sh, os/release-ctl.sh, os/developer-env.sh); AuraOS only shows
 * them, read from what the install recorded, never from what the shell was told:
 *
 *   Normal layout     <data>/aura/release/compose.env (AURA_BIND, AURA_PROOT_HOST), written by release-ctl
 *   Developer layout  the checkout's gitignored .env (same names, COMPOSE_FILE), written by developer-env.sh
 *
 * Pure: the caller (the shell's deployment probe, lib/deploymentProbes.ts) reads the files. Never a
 * secret: the Context key's origin, never the key.
 */
import type { SecurityOptionValue } from './options.js';

export const DEPLOY_PORT_BINDING = 'deploy.port-binding';
export const DEPLOY_SHELL_HARDENING = 'deploy.shell-hardening';
export const DEPLOY_COMPOSE_FILES = 'deploy.compose-files';
export const DEPLOY_CONTEXT_KEY_ORIGIN = 'deploy.context-key-origin';

/** What a deployment probe was given (each part null when it could not be read). */
export interface DeploymentFacts {
  /** Which recorded env file was read. */
  layout: 'normal' | 'developer' | 'unknown';
  /** That file's variables (KEY=VALUE lines). */
  recorded: Record<string, string> | null;
  /** Developer layout without COMPOSE_FILE: whether docker-compose.override.yml exists (compose loads it by itself). */
  overrideFilePresent?: boolean;
  /** The Context master key's origin (context/seal.ts custody; never the key). */
  contextKeyOrigin: 'env' | 'file' | 'none' | null;
  /** The shell's own AURA_USE_PROOT, when nothing was recorded (pre-D117.6). */
  shellProot?: string;
}

/** KEY=VALUE lines of a compose env file; comments and blank lines skipped, surrounding quotes dropped. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith('#')) continue;
    out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

/** The compose files a deploy uses that AuraOS does not ship (an extra override, the X1 incident's path). */
// docker-compose.ipv6.yml: the IPv6 counterpart of AURA_BIND (AURA_BIND6, os/developer-env.sh check: same exposure).
const SHIPPED_COMPOSE = new Set(['docker-compose.yml', 'docker-compose.release.yml', 'docker-compose.no-proot.yml', 'docker-compose.ipv6.yml']);

/** The class of a recorded bind address. */
export function bindClass(bind: string | undefined): 'loopback' | 'address' | 'all-interfaces' | 'unknown' {
  const b = (bind ?? '').trim().replace(/^\[|\]$/g, '');
  if (!b) return 'unknown';
  if (b === '0.0.0.0' || b === '::') return 'all-interfaces';
  if (b === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(b) || b === 'localhost') return 'loopback';
  return 'address';
}

/** Every `deploy.*` entry's value from the facts (an entry left out: its probe had nothing to read). */
// @security-control deploy.port-binding
// @security-control deploy.shell-hardening
// @security-control deploy.compose-files
// @security-control deploy.context-key-origin
export function deploymentProbeValues(f: DeploymentFacts): Record<string, SecurityOptionValue> {
  const out: Record<string, SecurityOptionValue> = {};
  const rec = f.recorded;
  out[DEPLOY_PORT_BINDING] = bindClass(rec?.['AURA_BIND']);
  const proot = rec?.['AURA_PROOT_HOST'] ?? f.shellProot;
  // PRoot on means the shell runs with SYS_PTRACE and seccomp unconfined (D75); unknown counts as relaxed.
  out[DEPLOY_SHELL_HARDENING] = proot === 'false' ? 'hardened' : 'proot-relaxed';
  if (f.layout === 'normal') out[DEPLOY_COMPOSE_FILES] = [];
  else if (f.layout === 'developer') {
    const listed = rec?.['COMPOSE_FILE'];
    const files = listed ? listed.split(/[:;]/).map((s) => s.trim()).filter(Boolean) : (f.overrideFilePresent ? ['docker-compose.override.yml'] : []);
    out[DEPLOY_COMPOSE_FILES] = files.map((p) => p.split('/').pop()!).filter((n) => !SHIPPED_COMPOSE.has(n));
  }
  if (f.contextKeyOrigin) out[DEPLOY_CONTEXT_KEY_ORIGIN] = f.contextKeyOrigin;
  return out;
}
