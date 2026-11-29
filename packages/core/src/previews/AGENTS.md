# core/src/previews (Execution)

**Responsibility:** preview instances of patch workspaces (`aura dev patch preview`): start (replacing the user's previous one), stop (and remove its data copy), list, reap idle ones. Status: Stage 0 contract only; stream D3 moves the region and `app-manager/preview.ts`.

## Public contract
`types.ts`: `PreviewService` (the four AppManager members), `PreviewPorts`, `PREVIEW_ERROR_CODES`. `index.ts`: `CreatePreviewService`.

## Allowed dependencies
Ports: lifecycle (`spawnPreview`, `stop`, `forceKill`, `claimHostSlot`, lookups, exits), activities (`getActivitiesByInstance` for the idle clock), catalog (manifest, app data dir).

## State it owns
The preview marker on instances (label `aura.preview`, set at spawn) and the idle clock per preview (in memory).

## Events
None.

## Tests
`core/test/app-preview.test.mjs` (moves along); `core/test/contracts/previews/`.

## Decisions
D97; Track P (previews never install, never touch the running app's data).
