# core/src/catalog (System Management)

**Responsibility:** installed apps: the registry (`AppRegistry.ts`, with the settings overlay `manifestOverlay.ts`, one per installed copy: scope + app id; `landOverlay` is the one rule for a new copy on an empty target), manifests and their derived projections, enable state, the trusted system copy, source mode and install origin, scope definitions. **Not here:** setup's operational state (the `setup` module, A4). Status: implemented by stream D5 (`AppCatalog.ts`, moved verbatim from AppManager.ts); the AppManager facade delegates and builds it.

## Public contract
`types.ts`: `AppCatalog` (the AppManager catalog members), `InstallationBinding` (the installation group, assigned to the catalog), `CatalogPorts`, `CATALOG_ERROR_CODES`. `index.ts`: `CreateAppCatalog`, `AppCatalogService` (the implementation; its boot steps `hydrateEnabledState`, `prepareAppHostGuard`, `recoverInstalls`, `refreshProjections`, `migrateAppHosts`, `migrateGrantInstallations` and `hostsReady` are for the facade's `init()`), `AppRegistry`, the overlay functions. `keys.ts`: `CATALOG_KV_PREFIXES`, `ENABLED_KEY`.

## Allowed dependencies
Ports (`CatalogPorts`, read at call time so they can be bound late): the setup boundary (effective manifest), the App Host services (installation binding), the manifest projections it refreshes in order (today intents, keymap, interfaces). Construction inputs (`CatalogOptions`): the scope registry, the overlay dir, the start-gate audit, install recovery and the pull-credential resolver, readers of other modules' implementation files handed in instead of imported (no app-manager import: `core-module-cycle`), and four wave-1 bridges into the facade that D7 replaces (`auth`, `settleAdoptedSlots`, `rebindMounts`, `releaseMountTarget`: an uninstall detaches every bind of the removed app).

## State it owns
`os:app-enabled` (`keys.ts`, rule `kv-owner`), the manifest cache, the scope registry handle.

## Events
`app:installed`, `app:removed`, `app:enabledChanged`.

## Tests
`core/test/contracts/catalog.contract.test.mjs`: enable state persisted only through the catalog, reload order of the projections, the trusted system copy never by id alone (D29, D45, D68).

## Decisions
D97; D29/D45/D68 (trusted system copy); D108 A4.
