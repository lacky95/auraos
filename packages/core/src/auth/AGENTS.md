# core/src/auth (Identity & Security)

Sector rules: `packages/core/AGENTS.md`. Also covers `identity/` (Linux identities, root requests) and `permissions/` (manifest permissions) by pointer: their state is listed here; their code has no file of its own yet.

## Responsibility

Users, sessions and principals; grants; the authorizer; API keys; the admin audit trail. Transport-side enforcement is `packages/shell/src/lib/access`, never here.

## Contract

- **Entry point:** `index.ts`. Leaves others may import directly: `types.ts`, `keys.ts`, `identityKey.ts` (a contract leaf).
- **`services.ts`** is a composition root inside the module (constructs stores from AppManager, capabilities, security, identity): baselined, owner Phase 6 K (`bootSystem()`). Don't import it from another module; take the services as an argument (`opts.auth`, 5b K).
- **Audit:** `AdminAudit.record()` is the one writer of `audit:admin`. Action names are constants (`IDENTITY_AUDIT_ACTIONS`, `EXECUTION_AUDIT_ACTIONS`, `PATCH_AUDIT_ACTIONS` in `patches/types.ts`).

## State it owns (`keys.ts`, rule `kv-owner`)

- `usersess:`, `grant:`, `apikey:`, `audit:admin`, `user:policy:password`, `ident:owner` (D116 M1), `ident:user:alias:<legacyId>` and `ident:user-id-legacy:` (D116 M2); `<data>/aura/runtime/migration-user-id/` (M2 journal and armed run); `user:<id>:…` records (the `user:` space is shared: see the kernel file).
- **Events:** `auth:sessionsRevoked`, `permissions:changed` (rule `event-owner`).

## Invariants (and the test that proves each)

- Users are named by id, never username, in audit rows and grants (`auth.test.mjs`, `identity.test.mjs`).
- The audit drops secret-named fields at any depth (`auth.test.mjs`).
- Grants change only through `GrantStore` and are audited by the caller (`approvals.test.mjs`, `phase5-context.test.mjs`).
- No password, code, token or hash in any audit `detail`.
- **Usernames (D116 Q1-Q3, normative):** one policy, `identity/usernamePolicy.ts` (a contract leaf). Setup, member creation, a future rename and future IdP provisioning call `validateNewUsername`: Linux-compatible (`^[a-z_][a-z0-9_-]{0,31}$`), not reserved (the system/administrative/Aura list, `systemd-*`/`app-*`/`aura-*`, `user-<uid>`); a refusal is a clear error, never a suffixed name. Sign-in and recovery look existing (legacy) names up with `LEGACY_USERNAME_PATTERN`. A reservation never implies a role or privilege; display names are not usernames (`d116-username-policy.test.mjs`, `auth-surface.test.ts`).
- **Personal home path (D116 Q5/Q7, normative):** assigned once at creation (`/home/<username>`; the boot migration gives existing accounts `/home/<linux account>`), MAC-bound (`ident:user:home:<id>`), indexed (`ident:home:<segment>`), never moved by a rename, never shared: a username whose path is assigned to another account is refused (`home-path-taken`); a path is released only by an explicit authorized operation (none in the alpha). No `/home/aura` alias for personal sessions (`d116-user-identity.test.mjs`).
- **Rename (D116 Q4/Q6, normative):** `renameUser` / `renameOwnAccount` (fresh password) is the one operation behind `POST /api/auth/username` (Settings → Account via the shell's dialog, `aura user rename` from the user's own Terminal) and `aura admin user rename`. Changes the username only (so the Linux account name, passwd/group name, USER/LOGNAME of new sessions); id, uid/gid, home path, storage, role, grants, credentials, audit and refs stay; running sessions keep their environment. The old name is free at once (no cooldown, no tombstone); reusing it transfers nothing. Atomic (Lua), audited `auth.user-renamed`.
- **User ids (D116 Q0):** new users get a UUIDv7 (`generateUserId`), opaque and immutable; ids issued before keep their form (the owner's `default` until the M2 migration, members' `u…`). No privilege is derived from an id value.
- **The owner (D116 M1, normative):** the owner is the account the sealed owner index `ident:owner` (`<userId>\n<MAC>`, subkey `owner-index`) names, and its own MAC'd record says `role: 'owner'`. The index is written once at boot (`ensureOwnerId`, `bootSystem()` → `loadOwnerId`): an existing owner keeps its id (`default`, or the id of a verified owner record when the index was lost); a fresh installation reserves a UUIDv7 that `createOwner` then uses (atomically checked in the create script). Privilege checks ask the record (`getOwner`, `isOwner`, the principal's role); synchronous callers that only place or attribute the owner's state (user scope, warm pool, operator actions) use `ownerUserId()` / `isOwnerUserId()` from the leaf `auth/owner.ts`. Nothing compares against the literal `default` (`LEGACY_OWNER_ID` is data for the migration). `hasOwner` stays true when the owner's record or index fails its MAC (setup never reopens over an owner); recovery re-seals both (`phase5-identity.test.mjs`, `identity.test.mjs`).

- **User-id migration (D116 M2, owner spec §11/§12, normative):** `userIdMigration.ts` moves the owner's `default` to a UUIDv7 at its `createdAt` (M-b A); member `u…` ids stay (M-a B). Read-only dry-run report first (`liveUserIdReport`; an unclassified key or a value no owner rewrites blocks); the owner arms the reviewed digest (`armUserIdMigration`; route `POST /api/admin/identity/user-id/migrate`, fresh, D124 `system.user-id.migrate`), the soft restart stops every instance and `bootKernel` runs the journal (`runUserIdMigrationAtBoot`; a crash resumes, a failure rolls back). Steps: revoke sessions/screens/open approvals (not reverted: re-login); one Valkey transaction (renames with re-seal of the record and home entry, old keys parked under `ident:user-id-legacy:`, index rewrites, grants by `GrantStore.rekeyUserGrants`, the permanent sealed alias, subkey `user-alias`); storage renames. Audit rows are never rewritten (one row `user-id.migrated`). UID/GID 1000 stay. Exact rollback (`system.user-id.rollback`) until `aura admin user-id finalize` (`system.user-id.finalize`, fresh, only after `userIdFinalizeReport` holds; never a timer) deletes the parked keys (`d116-user-id-migration.test.mjs`). **Ordering rule (owner 2026-11-30):** while a run is armed or a journal is not finalized/rolled back, `aura system reidentify` fails closed (`userIdMigrationReidentifyRefusal`, D105 `user-id-migration-unfinalized`, naming finalize or rollback); parked records are never re-sealed (`d116-user-id-run.test.mjs`).

## Tests

`node tools/run-tests.mjs --only=core`: `auth`, `identity`, `login-session-live`, `phase5-identity`, `phase5-members`, `user-*`.

## Decisions

D50 (owner admin), D82/D83 (members, ids), D85 (systemId on records), D89 (workload identity from the token).
