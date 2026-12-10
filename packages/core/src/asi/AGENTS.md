# core/src/asi (Platform services): ASI

The sector rules are in `packages/core/AGENTS.md`. This module is the Aura System Interface contract: operating-system integration by an external provider (outside AuraOS, e.g. Aura Native's Linux System Connector). Headless and read-only so far. A system service reached through its contract, not a kernel sector (D97 §4); the kernel does not consume it. Never execution (ARI) or desktop presentation (ANDI, ADR 0024); ANDI, ASI and ARI share no types, and no permission in one implies another.

## Rules

- **`asi.ts`** is the public entry (`@aura/core/asi`) and a contract leaf (`pnpm arch` rule `contract-leaf`): no runtime import. Plain JSON data only; refusals carry a `code` and a `category`.
- **Capability-driven (ADR 0039):** one `ASI_VERSION`, one SINCE per operation; `describe` (version 2) reports modules and per-operation availability. The types list only implemented modules and operations: a catalog entry nobody implements does not exist here.
- **Permissions (ADR 0043):** the operation → permission table names `asi.<module>.(read|control)`. Support never implies authorization.
- **Fixtures (ADR 0045):** `test/asi-conformance/fixtures/` (with `contract.json`: operations, SINCE, code → category) are replayed by the native connectors; change them with the contract.
- **Per-module files** (`core.ts` + `<module>.ts`, assembled in `asi.ts`, like `src/andi/`) come with the second ASI module, as the first commit of that wave; not earlier.
- The contract owner reserves the next version for a module before work starts, as a line here ("ASI 3: reserved for <module>, <date>"). None reserved.

## Tests

`test/asi-contract.test.mjs` (with the rules shared with ANDI in `interface-contract-suite.mjs`) and `test/asi-conformance.test.mjs`; run with `node tools/run-tests.mjs --only=core`.
