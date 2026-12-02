# core/src/identity (Identity & Security)

**Responsibility:** Linux identities of users and app installations, and how an app process runs. One authoritative, transactional registry (`LinuxIdentityStore`) hands out logical uid/gid pairs from fixed ranges (`LINUX_ID_RANGES` in `types.ts`; the owner is fixed at 1000, apps 200000–299999) and never reuses one. Logical ids only: a runtime maps them to host ids and says how (`RuntimeCapabilities.identity`). Also: the spawn identity providers, `execution.runAs` (a request, granted only by the owner's fresh approval), the ownership report and apply (the targeted chown the owner approved by digest), the passwd/group rendering, the username policy (D116) and the privilege review.

## Public contract
`types.ts` (contract): the identity records, ranges, `ROOT_SPAWN_IDENTITY`, the fixed service accounts. `index.ts`: `appIdentityProvider`, `sessionHostIdentityProvider`, `appOwnershipSpecs`, `applyAppOwnership`, `ownershipJournalPath`, `appAccountName`, `renderPasswd`, `renderGroup`, `runAsMigrationBlock`.

## Allowed dependencies
Foundation, catalog manifests, the account port (users). Never the network: workload identity comes from the token the kernel mints, never from an address (D89, `core/auth`).

## State it owns
KV `ident:linux:user:<userId>`, `ident:linux:app:<installationId>` (keyed by installation, never by instance: D85 A7), `ident:linux:uid:<uid>` (the tombstone, kept forever), `ident:linux:next:<range>`. `ident:` is not a KvClient namespace (`/api/kv` cannot reach it). Each allocation is one Lua script. `hwm.json` (fsync, 0600) is the high-water mark that keeps a restored older Valkey from handing a uid out twice. The ownership journal of an apply.

## Security invariants
A uid is never reused. An app runs as its own installation identity unless the owner approved `runAs: root` for that exact config. The ownership apply changes exactly the rows of the approved digest, never recursively, and refuses when the rebuilt report differs.

## Tests
`core/test/contracts/identity.contract.test.mjs` (in-memory KV, a fake clock, a temp high-water-mark file, a fake account port) with `contracts/identity/suite.mjs`; real Valkey in `identity.test.mjs`, `phase5-identity.test.mjs`. e2e: `diagnose/app-identity`, `diagnose/identity-registry`, `hardening/phase5/run-as-reversible`.

## Decisions
D70, D84, D85 A7, D116 (username policy), owner 2026-11-26 (runAs request), P5-2/P5-3. Known debt: `privilegeReview.ts` holds the one-shot migration table N1 (`no-install-data` baseline until Q-P8-2).
