# core/src/interfaces (Communication)

**Responsibility:** the Interface Registry, the OS's phone book: what apps provide (`provides[]`: MCP, REST/HTTP, WebSocket, event topics, KV prefixes) and consume (`consumes[]`), with a dialable address, a status (`live`, `catalog`, `down`) and the resolution report for consumers. **Registry, not bus:** never in the data path (no broker, no transform); provider and consumer talk directly. **A projection, not a store:** the catalog layer comes from manifests on disk (`reload()`), the live layer from the instance table; both can be rebuilt at any time. The one persisted layer is the owner's custom interfaces (external endpoints), `custom.ts`.

## Public contract
`types.ts` (contract leaf, type-only imports): `InterfaceCatalog`, the read-only contract every consumer gets (`AppManager.interfaces` is typed to it); `InterfaceRegistryWriter` / `InterfaceWrites`, handed by `bootSystem()` only to the lifecycle (spawn/stop), the custom-interface store and the facade; the view types (`InterfaceView`, `ConsumerView`, `InterfaceRef`, `InterfaceStatus`, `InterfaceSource`, `InterfaceSnapshot`, `InterfaceFilter`). `index.ts`: the `InterfaceRegistry` class, `loadCustomInterfaces`, `CUSTOM_INTERFACES_KEY`.
Ids: `<appId>/<name>`, unique on one system only; across systems the key is `(systemId, id)` (docs: app-contract "References that last", interfaces "Ids and open values"). Kinds and statuses are open enums: consumers keep unknown values.

## Allowed dependencies
Foundation (`types` for the manifest schema, `system` for `localSystemId()`), catalog manifests, the instance lookup port. No runtime import of a kernel sector beyond those.

## State it owns
KV `os/interfaces` (the custom layer; `custom.ts` is its only writer, hydrated by `bootSystem()` and refreshed after every write). Everything else is derived and never persisted.

## Rules
`interface-registry-readonly` (dep-check): outside this module, the composition root and the facade, no file imports the class or uses the custom key literal; the shell writes custom interfaces through `saveCustomInterfaces` on the facade. Permission to call an interface is the owner's interface grant (core/auth, `aura grant iface`), not decided here.

## Tests
`core/test/contracts/interfaces.contract.test.mjs` (the built-in registry over a fake instance table) and `interfaces-static.contract.test.mjs` (the static-file alternative `contracts/alt/static-catalog.mjs`: the read group only), both with `contracts/interfaces/suite.mjs`. e2e: `diagnose/cli-get-iface`, `diagnose/interface-grants`, `hardening/phase5/interface-grant-*`.

## Decisions
D98/D99 (read-only registry contract, R1/R2), interface-registry-review R1/R7, D97 (module contract).
