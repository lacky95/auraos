# core/src/interfaces (Communication)

**Responsibility:** the Interface Registry, the OS's phone book: what apps provide and consume (MCP, REST, WebSocket, topics, KV prefixes) and the custom (user-registered) interfaces. A registry, not a bus: never in the data path, never probes an address (`InterfaceRegistry.ts`, `custom.ts`).

## Public contract
`types.ts` (contract leaf, `contract-data-only`): `InterfaceCatalog`, the read-only contract every consumer gets (`AppManager.interfaces`); `InterfaceRegistryWriter`, handed by `bootSystem()` only to the lifecycle, the custom-interface store and the facade. `index.ts`: the views, `loadCustomInterfaces`, `CUSTOM_INTERFACES_KEY`. Rule `interface-registry-readonly`: outside this module, the composition root and the facade, nothing imports or constructs the class or names the custom key.

## State it owns
KV `os/interfaces` (custom interfaces; the one copy, re-validated on read, written only through the store). Catalog and live layers are projections, never persisted: the catalog from manifests on disk, the live layer keyed by instanceId (dropping an instance drops its registrations).

## Access (D113 Q2(b))
Every app-provided view carries `access` (`open` | `grant`, `interfaceAccess`); custom entries and app hosts don't. `register()` refuses a runtime entry less strict than the app's declarations (`interfaceAccessDowngrade`, 409 `interface-access-downgrade`). The facade withholds `upstream` for `grant` entries. The registry describes; the shell's gate (`lib/access/interfaceGrants.ts`) authorizes.

## Events
None (the registry is fed by the lifecycle; it emits nothing).

## Tests
`core/test/interface-registry.test.mjs`, `interface-grants.test.mjs`, `interface-audit.test.mjs`.

## Decisions
D85 (qualified refs), D98/D99 (R1 read-only catalog), D97.
