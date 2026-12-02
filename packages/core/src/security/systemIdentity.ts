/**
 * D117 R4, owner decision 2026-12-02 §1 (System App Identity, Option 1): every built-in system app
 * declares its execution identity in its trusted shipped manifest (`systemIdentity`), explicitly;
 * root only where it is required today, never an implicit fallback.
 *
 * The declaration is SYSTEM-ONLY. It counts only for a verified system installation: an
 * installation record of scope `system` whose source is the release's own system tree (source kind
 * `system`, `app-hosts/sourceFingerprint.ts`), loaded from the system scope's apps dir. An ordinary
 * app (user, global, Nexus, a clone or a shadow copy of a system app in another scope) that declares
 * it is refused (D105 `system-identity-not-allowed`): by `aura dev validate`, by the installer and
 * when the catalog loads it. The settings overlay cannot add it (it carries grants only).
 *
 * A declaration is honoured once: the R4 seal migration (`installationSeal.ts`) seals it on the
 * installation record (audited, journalled). A later release never overwrites a seal: a different
 * declaration is reported `identity-transition-required` and the sealed identity stays. The one
 * authorized transition is the owner's `aura admin apps run-as <app> app|root` (fresh password),
 * which re-seals at the next generation. Pure, a leaf: no runtime import of another core module.
 */
import { readFileSync } from 'node:fs';
import type { AuraErrorBody } from '../errors/contracts.js';

export type SystemIdentityRunAs = 'root' | 'app';

/** The manifest field (`types/manifest.ts` `systemIdentity`). */
export const SYSTEM_IDENTITY_FIELD = 'systemIdentity';

/** The only scope (and installation source kind) whose manifests may declare it. */
const SYSTEM_SCOPE = 'system';

/** The parts of a manifest the rules read (a structural subset of `AppManifest`). */
export interface SystemIdentityManifest {
  id: string;
  systemIdentity?: { runAs?: unknown; reason?: unknown } | null;
}

/** The parts of an installation record that make it a verified system installation. */
export interface SystemIdentityInstallation {
  scope?: string;
  source?: { kind?: string } | null;
}

/** Whether the record is a verified system installation (scope and source both the release's system tree). */
export function isVerifiedSystemInstallation(rec: SystemIdentityInstallation): boolean {
  return rec.scope === SYSTEM_SCOPE && rec.source?.kind === SYSTEM_SCOPE;
}

/** Whether a manifest declares a system identity at all (any value: a garbled one is a declaration too). */
export function declaresSystemIdentity(manifest: { systemIdentity?: unknown }): boolean {
  return manifest.systemIdentity !== undefined && manifest.systemIdentity !== null;
}

/**
 * The D105 refusal of a manifest that declares a system identity outside the trusted system tree,
 * or null when it may (`scope` is the scope the manifest is loaded or installed in; the installer
 * and `aura dev validate` pass the scope they target).
 */
// @security-control inv.runas-sealed
export function systemIdentityRefusal(manifest: SystemIdentityManifest, scope: string): AuraErrorBody | null {
  if (!declaresSystemIdentity(manifest) || scope === SYSTEM_SCOPE) return null;
  return {
    error: 'system-identity-not-allowed',
    category: 'not-grantable',
    target: manifest.id,
    manifestField: SYSTEM_IDENTITY_FIELD,
    message: `${manifest.id} declares \`${SYSTEM_IDENTITY_FIELD}\`, which only a built-in system app shipped with AuraOS may declare; `
      + `in the ${scope} scope it is refused.`,
    hint: `Remove \`${SYSTEM_IDENTITY_FIELD}\` from app.manifest.json. An app that needs root asks for it with \`execution: { runAs: "root", reason }\` (the owner approves it).`,
    docs: 'app-identity',
  };
}

/**
 * The execution identity a verified system installation's shipped manifest declares, or null:
 * not a verified system installation, no declaration, or an invalid one (never a default).
 */
export function declaredSystemIdentity(manifest: SystemIdentityManifest | null | undefined, rec: SystemIdentityInstallation): SystemIdentityRunAs | null {
  if (!manifest || !isVerifiedSystemInstallation(rec)) return null;
  const runAs = manifest.systemIdentity?.runAs;
  return runAs === 'root' || runAs === 'app' ? runAs : null;
}

/** Whether a value is a valid declaration (the same rule as `types/manifest.ts` SystemIdentitySchema; strict). */
export function isSystemIdentityDeclaration(v: unknown): v is { runAs: SystemIdentityRunAs; reason: string } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const reason = typeof o['reason'] === 'string' ? o['reason'].trim() : '';
  return Object.keys(o).every((k) => k === 'runAs' || k === 'reason')
    && (o['runAs'] === 'root' || o['runAs'] === 'app') && reason.length >= 1 && reason.length <= 300;
}

/**
 * The execution identity a manifest file in the system apps dir declares, or null: none, invalid or
 * unreadable (never a default). The boot migration and the catalog read the shipped file with it.
 */
export function systemIdentityAt(manifestPath: string): SystemIdentityRunAs | null {
  try {
    const m = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { systemIdentity?: unknown };
    return isSystemIdentityDeclaration(m.systemIdentity) ? m.systemIdentity.runAs : null;
  } catch { return null; }
}
