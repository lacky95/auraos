# lib/andi: the Aura Native Desktop Interface (D141)

The optional, Shell-facing contract between the Shell and a native desktop host. Owner decision D141 (Option B): contracts in code for the Alpha, no live integration.

- **Why here, not in core or its own package:** the Shell is ANDI's only client and keeps layout, theme and activity ownership; placing it in the Shell keeps the kernel and every headless path free of it by construction (core never imports `@aura/shell`), and dep-check `andi-optional` also forbids imports from the CLI, the SDK, kv-store and the server layer's runtime code. A native host implements the language-neutral fixtures (`test/andi-conformance/fixtures/`), not this TypeScript. A separate package becomes worthwhile only when a second TS client exists.
- **Contract:** `contract.ts`: `ANDI_VERSION`, the catalogue (`session.state`, `presentation.surface`, `input.focus`, `appearance.hints`), their version-1 schemas, availability `available | unavailable | conditional` + reason, `andi-*` codes with D105 categories. OS-neutral (dep-check `contract-os-neutral`).
- **Provider side:** `provider.ts`: `defaultAndiProvider()` (no host: all `unavailable`), `selectAndiProvider()` (registry `andi-bridge`, reserved `off`: only the default), `andiDescribe`, `andiRequest` (fails closed; checks schema of params and result).
- **Not here:** composition and input routing (the native compositor), themes (the Shell's theme pipeline; appearance hints are input only), app-facing access (none in the Alpha; a future one goes through `lib/access/decide.ts`).
- **Tests:** `test/andi-conformance.test.ts`.
