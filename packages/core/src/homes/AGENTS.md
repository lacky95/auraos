# core/src/homes (Resource)

**Responsibility:** the Home Resolver: which directory a process sees as its home, for every spawn, sidecar, jump and user session (`HomeResolver.ts`, rules as a pure function in `plan.ts`, shared with the report `aura admin homes plan`); the owner's explicit App Home operations (import, reset, delete: `appHomeAdmin.ts`) and the import report and markers (`importReport.ts`, `importMarkers.ts`; owner D9: composed from the generic `os/home-import/markers.json`, the tool definitions' `home` hints handed in, and the installation's `/data/aura/home-import/apps.json`; no tool or app named in code or the shipped file).

## Public contract
`index.ts`: `kernelHomeResolver`, `homeRequirements`, `installationAppHomes`. `types.ts`: `HomeRequest`, `ResolvedHome`, `HomeResolver`, `HomeDeniedError` (reasons in `HomeDeniedReason`), `APP_HOME_PATH`.

## State it owns
App Homes under `/data/aura/apphomes/<installationId>/{global,users/<userId>}`; it is the one place a home is born (lazily, empty, 0700, owned by its identity; parents root 0711). Private Homes are created here, never chowned here (only the owner-approved ownership apply, D70).

## Invariants
Fail closed, never a downgrade: an unresolved installation, identity or user, an unauthorized principal or a missing runtime capability throws; nothing falls back to the shared home or another kind of home. An App Home is never a Private Home (D84). A symlinked or non-directory home path is refused. Private Home content is personal: import copies only explicitly selected, confirmed items (D96 §7).

## Events
None.

## Tests
`core/test/phase5-homes.test.mjs`, `d116-home-path.test.mjs`, `private-home-network.test.mjs`, `setup-home.test.mjs`.

## Decisions
D65, D67, D70, D72, D74, D79, D84, D107, D116, Q15.
