# core/src/permissions (Identity & Security)

**Responsibility:** the manifest permission gate: may app X use permission P, from what its manifest declares (`permissions[]`, read through the catalog's `getById`, the effective manifest after D108 profiles). `PermissionManager.hasPermission(sourceAppId, permission)`: `system` (shell-internal) always; declared: allowed; not declared and in `ENFORCED_PERMISSIONS`: denied; not declared otherwise: the MVP auto-grant with a warning, which counts only outside `AURA_ACCESS_ENFORCE=enforce` (in `enforce` the shell's route access manifest requires the declaration, `packages/shell/src/lib/access/decide.ts`).

## Public contract
`index.ts` re-exports `PermissionManager.ts`: `PermissionManager`, `ENFORCED_PERMISSIONS` (the permissions with teeth: `apps.mount`, the notification privileges, the Terminal embed/list/screen/input and filesystem permissions, `user.confirm`, `credentials.request`, `apps.view`, `apps.embed`, …). A permission moves into that list once its call sites are known and the apps that need it declare it.

## What it is not
Declaring a permission only REQUESTS what the owner must grant: the owner's grants (per app, per target, per key) are `core/auth` (`GrantStore`, the `Authorizer`); the approval dialog is `core/approvals`; transport-side enforcement is the shell (`lib/access`). The generated reference (`docs: reference/permissions`) lists every permission with its grant command.

## Allowed dependencies
The catalog port (`getById`) only. No KV, no events (the `permissions:*` events belong to `core/auth`, OsEventBus `dep-check:event-owners`).

## State it owns
None.

## Tests
`core/test/contracts/permissions.contract.test.mjs` (the gate over a fake catalog plus `GrantStore` over the in-memory KV) with `contracts/permissions/suite.mjs`. e2e: `diagnose/access-enforced`, `diagnose/app-view-delegation`, `hardening/phase6/app-embed`, `hardening/phase7/terminal-input-grant`.

## Decisions
D104 (`apps.view`, `apps.embed`), D115 (Terminal filesystem), D25/D29 (the owner's Terminal), D49, D56, D105 Pass C (refusals name the grant command). Beta: the auto-grant ends; every permission enforced.
