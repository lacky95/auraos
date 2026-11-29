# core/src/sessions (Execution)

**Responsibility:** execution contexts of instances: env and Context, the App Home, jump and exec sessions, root sessions, run-as. Files moved here verbatim (stream D6): `SessionBroker.ts`, `ExecBridge.ts`, `rootTabs.ts`, `homeSeed.ts`, `homeSeedWorker.ts`; the AppManager region in `ExecutionContexts.ts` (AppManager keeps one delegation per member).

## Public contract
`types.ts`: `ExecutionContexts` (the AppManager session members), `RunAsOwnership` (PROPOSED, unassigned), `SessionPorts`, `SESSION_ERROR_CODES`. `index.ts`: `CreateExecutionContexts`.

## Allowed dependencies
Ports: lifecycle lookups (`instanceHome`), `start`/`stop`/`resolveRuntime` and `SessionLifecyclePort` (runner, session runtimes, pool home, infra, `homeRequest`), catalog manifests and `SessionCatalogPort`, the Home Resolver (`homes`), the spawn identity provider (`identity`), granted Context (`context`), the auth services subset, `dataDir`. AppManager serves them until D7.

## State it owns
Session records (broker), root-tab grants.

## Security invariants
Fail closed without isolation; D74 jumps enter the real app environment; the uid drop; D89 identity from the token, never the address. Each is a contract case on top of the L5 checks.

## Tests
`phase5-sessions`, `phase5-terminal-sessions`, `exec-bridge`, `home-seed` (move along); `core/test/contracts/sessions/`; L5 re-run.

## Decisions
D74, D89, D46 (verified user), D97.
