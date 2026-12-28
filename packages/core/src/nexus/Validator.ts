/**
 * Manifest validator. Runs the existing Zod schema on the staged manifest
 * before anything touches `apps/`. Single throwing entry point so callers
 * (Installer, Resolver's preview path) get one shape of error.
 */
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { AppManifestSchema, type AppManifest } from '../types/manifest.js';
import type { AuraErrorBody } from '../errors/contracts.js';
import { safeParse3 } from '../types/zodCompat.js';

/** An install refused before the owner's approval and before anything was written, with its D105 body. */
export class InstallRefusedError extends Error {
  constructor(public readonly body: AuraErrorBody) {
    super(body.message);
    this.name = 'InstallRefusedError';
  }
}

export class NexusValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(`manifest validation failed:\n  - ${issues.join('\n  - ')}`);
    this.name = 'NexusValidationError';
  }
}

/** Parse + validate a manifest from a directory containing app.manifest.json. */
export function validateStagedDir(stagingDir: string): AppManifest {
  const manifestPath = join(stagingDir, 'app.manifest.json');
  if (!existsSync(manifestPath)) {
    throw new NexusValidationError([
      // The staging path is internal: the reader learns what is missing, not where (D105 Pass B).
      '<root>: no app.manifest.json at the top of the app',
    ]);
  }
  // A fifo would hang the shell.
  if (!statSync(manifestPath).isFile()) throw new NexusValidationError(['<root>: app.manifest.json is not a file']);
  const text = readFileSync(manifestPath, 'utf-8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new NexusValidationError([
      `app.manifest.json is not valid JSON: ${(err as Error).message}`,
    ]);
  }
  const result = safeParse3(AppManifestSchema, parsed);
  if (!result.success) {
    const issues = result.issues.map(
      (i) => `${i.path.join('.') || '<root>'}: ${i.message}`,
    );
    throw new NexusValidationError(issues);
  }
  return result.data;
}
