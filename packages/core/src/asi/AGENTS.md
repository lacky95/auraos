# asi: the Aura System Interface (D141)

System Management sector. The platform contract between the kernel and a provider that integrates the host operating system. Owner decision D141 (Option B): contracts in code for the Alpha, no live integration.

- **Contract:** `contract.ts`, a contract leaf (D97): types, `ASI_VERSION`, the capability catalogue `ASI_CAPABILITIES`, availability `available | unavailable | conditional` with a reason, target/scope, the `asi-*` codes and their D105 categories. Type-only imports.
- **OS-neutral:** no term of a particular operating system, desktop stack or application in this directory (dep-check `contract-os-neutral`). Platform mapping lives in the provider, outside core.
- **Kernel side:** `service.ts`. `defaultAsiProvider()` reports every capability unavailable (`no-provider`, `reserved` for reserved ones). `selectAsiProvider()` allows only it while the registry entry `asi-provider` is `built-in-only` (reserved). `AsiService.invoke` fails closed: unknown capability, a reserved capability (`system.power`, `host-network.status`, `host-storage.status`: always unavailable, never executable), `control` access (ASI 1 executes none), the Authorizer's refusal of `admin.asi.<id>` (no app permission exists), unknown target, not `available`.
- **Domain:** host system, host network and host storage functions, separate from ADI (data, D140) and ARI (execution, workload networking). The exact host-network/host-storage boundary is open (owner question ASI-Q4): reserved only.
- **Not here:** data resources (ADI), application execution (ARI), DecisionTickets or any second authorization path (owner question ASI-Q1), desktop presentation (ANDI, `packages/shell/src/lib/andi`), release install/activation/recovery (the updater path, D80).
- **No state, no events, no routes.** Wiring a provider or exposing `describe` is a later, separately approved change.
- **Tests:** `test/asi-conformance.test.mjs` (kit + mock + fixtures under `test/asi-conformance/`), `test/asi-security.test.mjs` (real Authorizer, negative paths).
- **Docs:** product page `apps/com.aura.docs/.../deep-dive/native-interfaces.mdx` (contracts, naming guideline, what is not in the Alpha).
- **Naming note (open):** the beta docs use "ASI" provisionally for the System/Bootstrap interface (RHSE §8.3.2 P5, beta-roadmap). D141 gives ASI this meaning; that one is to be renamed, proposed **ABRI** (Aura Bootstrap and Recovery Interface: specialized, works while the kernel is down; avoids "ABI"). Owner decision; the beta docs are not edited here.
