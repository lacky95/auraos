# core/src/permissions (Identity & Security)

**Responsibility:** the manifest permission gate: does an app's manifest declare a permission (`PermissionManager.hasPermission`, `ENFORCED_PERMISSIONS`). The owner's grants (`GrantStore`), the authorizer and the privileged/grantable classes are `auth` (`../auth/AGENTS.md`); the shell enforces at the transport (`packages/shell/src/lib/access`).

## Public contract
`index.ts`. Callers ask through the authorizer path for anything an owner grants; a declaration alone never grants a privileged permission.

## State it owns
None of its own: declarations are read from the catalog; grants (`grant:*`) and the `permissions:changed` event are `auth`'s.

## Invariants
`system` callers always pass; an undeclared enforced permission is denied. D129/D117: one definition registry and no silent fallback; the open "MVP auto-grant" branch for names outside `ENFORCED_PERMISSIONS` is debt being removed (D9 B5): add no caller that relies on it.

## Events
None.

## Tests
`core/test/contracts/permissions/` (gate and grants); `node tools/run-tests.mjs --only=core`.

## Decisions
D29, D112, D117, D129.
