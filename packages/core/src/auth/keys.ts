/**
 * Valkey keys the `auth` module owns (D97 A3, `kv-owner`): no other module
 * writes a literal with these prefixes; others call auth's services. Covers
 * `identity/` and `permissions/` by pointer (their keys are auth's). The
 * `user:<id>:…` space is shared with security, runtimes and capabilities
 * (packages/core/AGENTS.md), so only auth's own `user:` key is listed.
 * A contract leaf.
 */
export const AUTH_KV_PREFIXES = ['usersess:', 'grant:', 'apikey:', 'audit:admin', 'user:policy:password', 'ident:owner'] as const;

/** A grant record's key shape (GrantStore), as the D64 options registry names it. */
export const GRANT_KEY_DOC = 'grant:<subjectKind>:<subjectId>';

/** The audit target of one grant (`grant:<subjectId>:<permission>`), for whoever audits a grant's lifecycle. */
export const grantAuditTarget = (subjectId: string, permission: string): string => `grant:${subjectId}:${permission}`;

/** The password policy record (`passwordPolicy.ts`); named by the D64 options registry. */
export const PASSWORD_POLICY_KEY = 'user:policy:password';
