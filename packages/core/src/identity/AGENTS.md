# core/src/identity (Identity & Security)

**Responsibility:** Linux identities (D70, D84): the one registry of logical uid/gid pairs (`LinuxIdentityStore.ts`, ranges in `types.ts`), the spawn identity providers (`appIdentityProvider.ts`), passwd/group rendering (`passwd.ts`), app file ownership and the owner-approved ownership report/apply (`appOwnership.ts`, `ownershipReport.ts`, `ownershipApply.ts`), run-as migration and privilege review, the username policy leaf (`usernamePolicy.ts`). Users, sessions and grants are `auth` (`../auth/AGENTS.md`).

## Public contract
`index.ts` (named re-exports only); `types.ts` (ranges, records, `SpawnIdentity`); `usernamePolicy.ts` is a leaf.

## State it owns
`ident:linux:{user,app,uid,next}:*` (not a `/api/kv` namespace; each allocation one Lua script); `<data>/aura/identity/hwm.json` (the high-water mark, 0600); `<data>/aura/state/ownership-journal/`. `ident:owner` and the user-id keys are `auth`'s.

## Invariants
A uid is never reused (a tombstone per uid, kept forever; the high-water mark survives a Valkey restore). Identities are keyed by user or installation, never by instance (D85 A7). Logical ids only: a runtime maps them (ARI). No blanket chown: ownership changes are owner-approved, journalled and refuse `/`, `/data`, `/data/aura` (D70). gid = uid; ranges come only from `LINUX_ID_RANGES` (a new kind is a new row).

## Events
None.

## Tests
`core/test/contracts/identity/`, `identity`, `phase5-identity`, `phase5-app-identity`, `app-identity`, `system-app-identity`, `phase5-run-as-migration`, `d116-user-identity`, `d116-username-policy`.

## Decisions
D70, D84, D85, D107, D116.
