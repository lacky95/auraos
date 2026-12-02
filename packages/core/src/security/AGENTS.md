# security: the Central Security Registry (D64, D117)

Read `packages/core/AGENTS.md` first. This module is the one list of AuraOS's security switches and boundaries (`options.ts`) and the sealed records that store the owner's choices (`SecurityPolicyStore.ts`, `SealedPolicyRecord.ts`).

## The registry (`options.ts`)

- **One list, one resolver.** Settings, the API (`/api/admin/security-options`), the CLI (`aura admin security`), the docs page "Security options" and diagnose read `SECURITY_OPTIONS`; none keeps its own copy. No standalone env flag or config file for security behaviour (D64/D92).
- **A leaf.** It imports no other core module at runtime, and no domain registers anything into it at runtime.
- **Every entry has a `class`** (D117): `control`, `deployment` (host-decided, read-only here), `invariant` (`source: 'fixed'`, never writable), `domain-policy` (indexed, never copied: the domain service owns the records; `index` names it). Operational limits are not entries.
- **Baselines:** `secure` (the Zero Trust value; anything else is weakened), `order` (enums, weakest to strictest; an env value may only move right where `envStricterOnly`), `failClosed` (what a missing-after-setup, tampered or unreadable configuration means, Q3; `failClosedValue()`), `openByDecision` (an intentionally open default, with its owner decision, Q1).
- **Reserved:** `scopes` accepts only `['system']`; `lockedBy` is typed `never` (Q11). A reader that meets an unknown lock treats the entry as locked.
- **Stable ids.** An id is a key in the sealed record and the audit: never renamed or reused. A rename adds the old id to `aliases`. New ids: `deploy.*`, `inv.*`, `<domain>.*`; grammar `SECURITY_CONTROL_ID`. The golden list in `test/security-options.test.mjs` fails on a removed id.

## The policy record's states (D117.5, owner Q3, RQ1, RQ2)

`SecurityPolicyStore.state()`: `uninitialized` (fresh, before owner setup: defaults), `ok`, or failed closed: `missing` (after setup), `tampered`, `unreadable`. Failed closed means `failClosedPolicy()` (every policy option with a `failClosed`/`secure` value at it). Setup and the one-time boot migration (owner exists, marker absent) call `initialize()`: validate first, keep a valid record byte for byte or write `{}`, then the marker beside identity.key (never in Valkey); a bad record gets no marker and stays failed closed. `set` is refused while failed closed; `reconfirm()` keeps the bad bytes (quarantine dir) and writes the fail-closed values; `reset()` (D117.9) removes ids (default) or writes the `secure` baselines, refused while failed closed like `set`. Never write the record any other way.

**Rollback compatibility (R4):** a release reads the record with the ids it knows and calls any other id tampering. So the main record `user:policy:security` holds only `SECURITY_POLICY_MAIN_IDS` (the R3 release's ids, FROZEN); every policy option added since (`lifecycle-strict`, `app-private-home`, and every future one) lives in `user:policy:security-ext` (same seal; own marker `security-policy-ext.initialized` from its first write, after which a missing record fails closed). The extension record tolerates ids/values it does not know (sealed, written back unchanged; an unknown value of a known id runs at its fail-closed value). Never add an id to the main set; ext values stay scalars or string lists. Test: `security-policy-failclosed.test.mjs` "rollback compatibility".

## Installation execution seal (R4, `installationSeal.ts`, `inv.runas-sealed`)

runAs, the approved root request and typeReview are sealed on the installation record (purpose `installation-execution`, generation high-water beside identity.key). Only AppHostRegistry writes it (port from `system/compose.ts`, same CAS as the fields); only `sessions/ExecutionContexts.installationRunAs` checks it (refusal `app-identity-unsealed`, D105). Recovery = the owner's `aura admin apps run-as`. Built-in system apps (owner 2026-12-02 §1): `systemIdentity.ts` — the shipped manifest's system-only `systemIdentity` is sealed once for a verified system installation (scope + source `system`); none declared = refused (`undeclared`); a later different declaration = `identity-transition-required`, seal kept; any other scope declaring it is refused (`system-identity-not-allowed`: catalog load, installer, `aura dev validate`).

## Annotations (linking the registry to code and tests)

- At every enforcement point (the line or function that decides): `// @security-control <id>`.
- In unit tests, in the file's header comment: `// @security-test <id>`.
- In auraos-e2e, in the check's `meta`: `controls: ['<id>', …]`.

`pnpm security` (check `controls`, `tools/security-check.mjs`) fails on an unknown id, on a `@security-test` outside a test file (or a `@security-control` inside one), and on a non-reserved control, deployment or invariant entry without both. Gaps are debt in `tools/security-baseline.json` (reason and owner), zero by the alpha gate. `--controls-out=<file>` writes the join (id → enforcement files, test files).

## Adding or changing an entry

1. Add it to `SECURITY_OPTIONS` with its class, `secure`, `order`/`failClosed` where they apply, and the docs row (same order) in `apps/com.aura.docs/.../security-options.mdx`.
2. Add its id to `GOLDEN_IDS`.
3. Annotate its enforcement point and its unit test.
