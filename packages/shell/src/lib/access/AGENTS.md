# shell/src/lib/access: access enforcement (Identity & Security, server side)

This is the transport-side enforcement point for every `/api` request, plus the WS and App Host surfaces through `server/access-bridge.mjs`. The policy decision is pure. It imports only core and this directory, and it stays that way.

## Contract

| Part | File | Rules |
|---|---|---|
| Route manifest | `routeManifest.ts` | **Deny by default:** a route without a rule is refused in `enforce` mode. Every new or changed route needs its row in the same commit. `pnpm security` (routes) and `access-enforce.test.ts` check this |
| Decision | `decide.ts` | Pure. Don't add I/O to it |
| Principal | `identify.ts` | One verified principal per request, including the D28 network caller and the workload token (D89). Never trust the client's address alone |
| Modes | `enforce.ts`, `server/access-mode.mjs`, `policyMode.ts` | `enforce` (default, fail-closed) / `report` / `off`, from the owner's sealed policy (`access-enforce`); the host variable only tightens. report/off turn authorization off, never authentication: anonymous is 401 outside `public` rules in every mode (`enforce.ts` authentication floor, owner Q5; `authenticationFloor` dep for a later own control). Security options, approvals, password and user routes are `guard`ed (every mode) |
| Interface grants (D112) | `interfaceGrants.ts` | The one resolver for `interface.use` grants (`interfaceGrantFor`: decide's proxy-upstream exception, the proxy's MCP filter, relay notes), the in-flight table of relayed calls to a deputy (P2), and the delegated principal's UI and listing rules (P3/P4). It gathers live facts only; core `interfaceGrantState` gives the verdict. No decision cache |
| Observer | `observer.ts` | Counts in `report` mode, decided before the route runs (`decideBefore`). A 503 before the decision is a counter `undecided\|…`, no row. Registered at the first request today (Phase 6 K: at boot). **Before it is registered, the surfaces fail closed** |

## Invariants

- **No bypass by header, Referer or body flag** (`autoApprove` is gone).
- **The caller's credential never reaches an app:** `X-Aura-Authorization` is the canonical AuraOS credential header (`identify.ts` `bearerToken`), a lone `Authorization` the legacy one; beside `X-Aura-Authorization`, `Authorization` is the called app's own and is never read as the caller. Both naming an AuraOS credential is `credential-ambiguous` (401); a repeated header is refused at the shell edge (`server/app-hosts.mjs`, 400). `server/shell-credentials.mjs` removes both AuraOS headers and every caller-sent shell identity header on every surface. Tests: `test/proxy-auth-isolation.test.ts`.
- **An owner action goes through approvals.** A missing client never auto-approves.
- **App Host gateway calls are decided once** (`gatewayCaller.ts`), never twice and never skipped.
- **D113 `access: grant` (inv.interface-access-grant, -relay-mandatory, -delegation-chain):** a grant interface is reached by another app only through a live grant (exact address); a protected provider's other paths only at the exact address of an `open` interface, and never for the owner agents, the Console, the session hosts or a trusted deputy (`openInterfaceAt`); a granted call always carries the relay note (no note, no forward); a relay note on `/api/proxy` (`relay-delegation`) is only a grant chain, never an open upstream. Tests: `test/interface-access-grant.test.ts`.
- **D112 deputies fail closed (P2):** an app that offers an interface for `delegation` has no owner-agent level by its bare token; an onward call is judged by its relay note (identify.ts): as the provider for an owner-level caller, as the consumer under a live grant, else 401. A delegated principal takes `owner` only on a `delegable` rule (pinned in `test/interface-grant-onward.test.ts`) and never on a protected app (OWNER_AGENT_APPS).

## Tests

- `node tools/run-tests.mjs --only=shell`: `access-enforce`, `access-report`, `gateway-owner-ui`, `nexus-catalog-access` (RP35-P1: the Nexus scoped catalog read), `auth-*`;
- `pnpm security`;
- e2e: `diagnose/approvals-unbypassable` and `access-policy`.

**Changes here are security-critical.** They need L5 validation (D95) and a review.
