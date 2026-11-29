# core/src/catalog (System Management)

**Responsibility:** installed apps: the registry (`AppRegistry.ts` moves here), manifests and their derived projections, enable state, the trusted system copy, source mode and install origin, scope definitions. **Not here:** setup's operational state (the `setup` module, A4). Status: Stage 0 contract only; stream D5.

## Public contract
`types.ts`: `AppCatalog` (the AppManager catalog members), `InstallationBinding` (PROPOSED: the installation group the region map leaves unassigned), `CatalogPorts`, `CATALOG_ERROR_CODES`. `index.ts`: `CreateAppCatalog`.

## Allowed dependencies
Ports: the setup boundary (effective manifest), the App Host services (installation binding), the manifest projections it refreshes in order (intents, interface writer `reload`, the desktop keymap hook).

## State it owns
`os:app-enabled` (moves to `catalog/keys.ts` for `kv-owner`), the manifest cache, the scope registry handle.

## Events
`app:installed`, `app:removed`, `app:enabledChanged`.

## Tests
`core/test/contracts/catalog/`: enable state persisted only through the catalog, reload order of the projections, the trusted system copy never by id alone (D29, D45, D68).

## Decisions
D97; D29/D45/D68 (trusted system copy); D108 A4.
