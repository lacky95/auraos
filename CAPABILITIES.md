# Capabilities, authorization and composition (owner decisions, binding)

Read this before you touch capabilities, grants, authorization, sessions, delegation, audit or embedding. It lives
outside the `AGENTS.md` chain because that chain has a size budget (`tools/dep-check.mjs` `agents-docs`); the root
`AGENTS.md` points here.

- **One capability definition registry** in code (D129), shared by manifest validation, the GrantStore, central authorization, discovery/docs and future permission interfaces. It defines capabilities; it never grants them. Keep **defined ≠ requested ≠ granted ≠ effective** apart (effective = after grants, context, system policy and runtime support). No second registry, permission service or authorization engine.
- **User, application and system contexts** (D125, D130) share that model and are never implicitly merged. User capabilities follow the user into personal sessions and never transfer to an app. A manifest declares requirements; it does not authorize them. Entering an app neither gives the user the app's grants nor the app the user's. System capabilities and delegations are explicit, narrow, visible and auditable; system policy is authoritative.
- **Sessions** (D132, D135): `aura jump <target> --caps <ids|none>` only restricts existing grants, never expands them; unknown, unauthorized or unsupported ids fail with an actionable error. Capability selection is independent of Linux identity, HOME, runtime, root and network; root adds no Aura capabilities. An ordinary jump never acquires the target app's capabilities or credentials; `--home app` acting as the app (D79) is a bounded alpha limitation with mandatory beta credential isolation; don't extend it.
- **No new implicit privilege** (D131). The D29 owner agent, Terminal shells inheriting the app token and the owner-equivalent API key are transitional alpha delegations: explicit, narrow, visible, auditable, revocable, with mandatory beta replacement. Never widen them; never add an Owner-equivalent delegation.
- **Network access** (D133) becomes capability families in the same model: the kernel authorizes, ARI communicates, the runtime enforces. Root or a runtime never implies network access.
- **Audit provenance** (D124): record the actual actor, app/system identity, session, requested capability, effective authorization, grant or delegation reference, target, operation and result. Never record a delegated app, agent or API caller as the Owner. No hardcoded Owner assumptions inside operations; authorization stays separate from business logic.
- **Authentication does not imply authorization** (D112, D137): an app's own instance token never authorizes another app's protected interfaces; D112 interface grants do. No app-specific permission mechanisms.
- **Presentation is not a grant** (D138): embed mode is a presentation property; embedding never authorizes MCP tools, internal APIs, credentials or protected interfaces. Keep presentation, identity, lifecycle, permissions and runtime independent; no app-specific exceptions in the shell or kernel where generic composition suffices.

## In the kernel (`packages/core`)

- **One capability model (D129–D133).** `capabilities` holds the one definition registry; grants and the authorizer stay in Identity & Security. Defined ≠ requested ≠ granted ≠ effective; user, app and system contexts are never implicitly merged; a session selection only restricts; identity, HOME, runtime, root and network never imply a capability. No second registry or authorization engine.
- **Authentication ≠ authorization; presentation ≠ grant (D112, D137, D138).** A valid instance token or an embed never authorizes a protected interface; an interface grant does. No app-specific exception in kernel code.
- **Audit names the actual actor and the authority used (D124);** a delegated app, agent or API caller is never recorded as the Owner.
