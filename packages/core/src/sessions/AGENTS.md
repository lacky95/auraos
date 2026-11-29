# core/src/sessions (Execution)

**Responsibility:** execution contexts of instances: env and Context, the App Home, jump and exec sessions, root sessions, run-as. Files that move here verbatim: `SessionBroker.ts`, `ExecBridge.ts`, `rootTabs.ts`, `homeSeed.ts`, `homeSeedWorker.ts`. Status: Stage 0 contract only; stream D6.

## Public contract
`types.ts`: `ExecutionContexts` (the AppManager session members), `RunAsOwnership` (PROPOSED, unassigned), `SessionPorts`, `SESSION_ERROR_CODES`. `index.ts`: `CreateExecutionContexts`.

## Allowed dependencies
Ports: lifecycle lookups (`instanceHome`) and `start`, catalog manifests, the Home Resolver (`homes`), the spawn identity provider (`identity`), granted Context (`context`), the auth services subset.

## State it owns
Session records (broker), root-tab grants.

## Security invariants
Fail closed without isolation; D74 jumps enter the real app environment; the uid drop; D89 identity from the token, never the address. Each is a contract case on top of the L5 checks.

## Tests
`phase5-sessions`, `phase5-terminal-sessions`, `exec-bridge`, `home-seed` (move along); `core/test/contracts/sessions/`; L5 re-run.

## Decisions
D74, D89, D46 (verified user), D97.
