/**
 * The readable name of this Aura (D164), e.g. `lunar-rover`: one adjective and one noun from the Aura word lists.
 *
 *   <dataDir>/aura/system-name.json   { v, name, setAt }
 *
 * A label for people, never an identity: the permanent `systemId` (systemIdentity.ts, D47) identifies the system, and
 * nothing may authorize, address or key data by this name. It is picked at random on first boot, can be picked again,
 * set or released, and two systems may carry the same one: uniqueness comes with multi-system (D90), not here.
 *
 * `name: null` is a released name: the system has none until its owner picks one, and no boot picks one for it.
 * File-only and uncached, like the identity beside it. A broken file reads as "no name" and is kept until someone sets
 * one: a label is never a reason to stop a boot.
 */
import { randomInt } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defaultDataDir } from './systemIdentity.js';
import { SYSTEM_NAME_ADJECTIVES, SYSTEM_NAME_NOUNS } from './systemNameWords.js';

export const systemNameFile = (dataDir: string = defaultDataDir()): string => join(dataDir, 'aura', 'system-name.json');

/** One adjective and one noun of the Aura lists, joined by a hyphen. */
export function isSystemName(name: unknown): name is string {
  if (typeof name !== 'string') return false;
  const [adjective, noun, ...rest] = name.split('-');
  return rest.length === 0 && SYSTEM_NAME_ADJECTIVES.includes(adjective!) && SYSTEM_NAME_NOUNS.includes(noun!);
}

/** A random name, every combination equally likely; never `not` (the name being replaced). */
export function randomSystemName(not: string | null = null): string {
  for (;;) {
    const name = `${SYSTEM_NAME_ADJECTIVES[randomInt(SYSTEM_NAME_ADJECTIVES.length)]}-${SYSTEM_NAME_NOUNS[randomInt(SYSTEM_NAME_NOUNS.length)]}`;
    if (name !== not) return name;
  }
}

function write(dataDir: string, name: string | null): void {
  const file = systemNameFile(dataDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ v: 1, name, setAt: Date.now() }, null, 2)}\n`, { mode: 0o644 });
  chmodSync(tmp, 0o644);
  renameSync(tmp, file);
}

/** This system's readable name, picked on first use; null when it was released, its file is broken, or a first pick cannot be saved. */
export function systemName(dataDir: string = defaultDataDir()): string | null {
  if (!existsSync(systemNameFile(dataDir))) {
    // A full or read-only disk: no name yet, never a failed boot or request.
    try { return pickSystemName(dataDir); } catch { return null; }
  }
  try {
    const o = JSON.parse(readFileSync(systemNameFile(dataDir), 'utf-8')) as { v?: unknown; name?: unknown };
    return o.v === 1 && isSystemName(o.name) ? o.name : null;
  } catch {
    return null;
  }
}

/** A new random name, different from the current one. */
export function pickSystemName(dataDir: string = defaultDataDir()): string {
  const name = randomSystemName(existsSync(systemNameFile(dataDir)) ? systemName(dataDir) : null);
  write(dataDir, name);
  return name;
}

/** A chosen name; false (nothing written) when it is not made of the Aura word lists. */
export function setSystemName(name: unknown, dataDir: string = defaultDataDir()): boolean {
  if (!isSystemName(name)) return false;
  write(dataDir, name);
  return true;
}

/** Gives the name up: the system has none until one is picked or set. */
export function releaseSystemName(dataDir: string = defaultDataDir()): void {
  write(dataDir, null);
}
