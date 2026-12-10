# core/src/andi (Presentation contracts): ANDI

The sector rules are in `packages/core/AGENTS.md`. This module is the Aura Desktop Interface contract: one graphical session served by a native desktop provider (outside AuraOS, e.g. Aura Native's Linux Desktop Connector). Never execution, which is ARI (ADR 0024); ANDI, ASI and ARI share no types, and no permission in one implies another. Outside the kernel boundary (relocated after the alpha); the headless kernel never needs it.

## Versions

One `ANDI_VERSION` (explicit in `core.ts`, never derived from the tables) and one SINCE per operation: each operation is sent with its introducing version, `presentation.apply` with a scene that uses `clip` at 3. No per-module versions.
- **1:** `describe`, `session.info`.
- **2:** presentation scenes and events (`presentation.apply`, `close`, `subscribe`).
- **3:** native windows: full surface rects with `clip`, independent windows bound to activities (`bindWindow`), size hints, advisory window requests, `windowState`.
- **4:** appearance: `appearance.apply`/`reset` carry the Theme Manager's resolved scheme, both tones' palettes as design tokens, accent and window-control ownership, answered with applied/restart-required/unsupported lists.

The contract owner reserves the next version for a module before work starts, as a line here ("ANDI 5: reserved for <module>, <date>"). None reserved.

## Files

- **`andi.ts`**: the public entry (`@aura/core/andi`) and the only file that names every module. It concatenates the module operation tables into one, derives `ANDI_OPERATIONS`, `ANDI_OPERATION_SINCE`, `ANDI_CAPABILITY_KEYS`, `ANDI_CAPABILITY_OF_OPERATION` from them, holds `andiRequestRefusal` and `asAndiDescribe` (they need the assembled tables), and re-exports each public name explicitly.
- **`core.ts`**: version, interface name, request envelope, `describe`, refusal codes with categories, the operation-row shape.
- **`session.ts`**, **`presentation.ts`**, **`appearance.ts`**: one module each: its capability keys, its operation table (`{ operation, since, capability }`), its shapes and validators, and a request check that `andiRequestRefusal` calls.

All five are contract leaves (`pnpm arch` rule `contract-leaf`): at runtime they import only each other; module files import `core.ts`, never another module file. Plain JSON data only; refusals carry a `code` and a `category`.

## Changing the contract

- **An operation:** one row in its module's table plus its shapes and checks; bump `ANDI_VERSION` (the reserved number) in `core.ts`.
- **A module:** a new file with its table and capabilities, assembled in `andi.ts`, added to `CONTRACT_LEAVES` in `tools/dep-check.mjs`, and a fixture folder `test/andi-conformance/fixtures/<module>/`.
- **Fixtures (ADR 0045):** `test/andi-conformance/fixtures/` is the hand-written, language-neutral copy of the contract that Aura Native's host replays (no generator): `contract.json` (operation → module, SINCE, capability; capability keys; code → category), one folder per module with request cases (an answer per operation and version from its SINCE, `unsupported-operation` one version below SINCE, `invalid-request`, `unknown-target`) and `presentation/events.json` (one example per event type). Change them with the contract; `test/andi-conformance.test.mjs` fails when they disagree with the leaf.
- **The public surface** is pinned by `test/andi-exports.test.mjs` against `andi-exports.snapshot.json`. An intentional change goes into its `CHANGES` list with the reason; per-module subpaths (`@aura/core/andi/<module>`) only when a consumer needs one.
- **Recorded changes:** `presentation.clip` (ANDI 3 capability the native host already declared, Aura Native ADR 0067); `presentation.hierarchy` (ANDI 4, additive, no version bump: no request changes and clients ignore unknown event types and fields; the `child-surfaces` event, since 4, with a surface's dialog and popup extents and its modal state, and the optional `opener` of `window-opened`; Aura Native ADR 0076, M5 H4/H5).

## Tests

`test/andi-contract.test.mjs` (core, session, the rules shared with ASI in `interface-contract-suite.mjs`), `andi-presentation.test.mjs`, `andi-appearance.test.mjs`, `andi-exports.test.mjs`, `andi-conformance.test.mjs` (the fixtures above); run with `node tools/run-tests.mjs --only=core`. The Shell's clients are in `packages/shell/src/lib/nativeConnectors.ts`, `nativeAppearance.ts`, `lib/presentation/`.
