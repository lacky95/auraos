# core/src/previews (Execution)

**Responsibility:** preview instances of patch workspaces (`aura dev patch preview`): start (replacing the user's previous one), stop (and remove its data copy), list, reap idle ones. Implementation: `PreviewService.ts` and `preview.ts` (stream D3, moved verbatim from `AppManager.ts` and `app-manager/preview.ts`; the facade delegates, the supervisor's timer runs the idle reap).

## Public contract
`types.ts`: `PreviewService` (the four AppManager members), `PreviewPorts`, `PREVIEW_ERROR_CODES`. `index.ts`: `CreatePreviewService`, `createPreviewService`, `PREVIEW_IDLE_MS`, `previewTitle`.

## Allowed dependencies
Ports: lifecycle (`spawnPreview`, `stop`, `forceKill`, `claimHostSlot`, lookups; no exit subscription: the reap is polled), activities (`getActivitiesByInstance` for the idle clock), catalog (manifest, app data dir).

## State it owns
The preview marker on instances (label `aura.preview`, set at spawn) and the idle clock per preview (in memory).

## Events
None.

## Tests
`core/test/app-preview.test.mjs` (the facade path); `core/test/contracts/previews.contract.test.mjs`.

## Decisions
D97; Track P (previews never install, never touch the running app's data).
