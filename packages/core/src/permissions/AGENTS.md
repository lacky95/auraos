# core/src/permissions (Identity & Security)

**Responsibility:** the manifest permission gate: does an app's manifest declare a permission (`PermissionManager.hasPermission`, `ENFORCED_PERMISSIONS`). The owner's grants (`GrantStore`), the authorizer and the privileged/grantable classes are `auth` (`../auth/AGENTS.md`); the shell enforces at the transport (`packages/shell/src/lib/access`).

## Public contract
`index.ts`. Callers ask through the authorizer path for anything an owner grants; a declaration alone never grants a privileged permission.

## State it owns
None of its own: declarations are read from the catalog; grants (`grant:*`) and the `permissions:changed` event are `auth`'s.

## Invariants
`system` callers always pass. Every name, family and class comes from the one definition registry (`capabilities/permissionDefinitions.ts`, D129); `hasPermission` and `Authorizer.authorize` share its `declarationDecision`. A name the registry does not define is refused (a structured D105 refusal), an undeclared one is refused, and a declaration alone never holds a class that needs a grant: no auto-grant, no silent fallback (D117, D9 B5).

## Events
None.

## Tests
`core/test/contracts/permissions/` (gate and grants), `permission-registry`; `node tools/run-tests.mjs --only=core`.

## Decisions
D29, D112, D117, D129.
