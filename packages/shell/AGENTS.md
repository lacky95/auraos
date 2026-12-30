# @aura/shell: the server layer and the Web Shell

The principles are in the root `AGENTS.md`. This package holds two layers outside the kernel. `pnpm arch` computes which layer a file is in from what it imports.

| Layer | Files | Role |
|---|---|---|
| **Server** | `src/pages/api/**` (192 route files), `src/middleware.ts`, `server/*.mjs` (App Host gateway, WS proxy, socket.io `/os-events`, SSE mux), `server.mjs`, `astro.config.mjs`, and the `src/lib/**` files they reach | transport, plus enforcement at the edge. It calls the kernel; it doesn't own kernel state |
| **Web Shell** | `src/pages/*.astro` (desktop pages), `src/components/**`, `src/layouts/**`, `src/stores/**`, and the `src/lib/**` files only they reach | presentation; one client among several |

## Rules (enforced: `server-webshell`, `package-internals`, `agent-agnostic`)

- **The server layer never imports Web Shell code** (components, layouts, stores, desktop pages) or UI libraries (React, `@aura/ui`, nanostores, `socket.io-client`).
  - The one baselined exception: `astro.config.mjs` always loads `@astrojs/react`. Phase 6 W fixes it with `AURA_COMPOSITION=server`.
- **Use core only through `@aura/core` and its declared subpaths.** Never a relative path into `packages/core`, `src/` or `dist/`.
- **Kernel decisions belong in core.** A route translates HTTP into a kernel call and back. It doesn't:
  - persist kernel state with `defaultKv()`;
  - emit kernel events (`app:*`, `activity:*`) itself;
  - hold lifecycle logic.

  **Existing debt, don't extend it:**
  - `api/admin/apps/enabled.ts` and `api/apps/[id]/remove.ts` write `os:app-enabled` (Phase 6 K);
  - `api/os/lock.ts` and `unlock.ts` write `os:lockscreen` and emit `kv:changed`;
  - `lib/appRestart.ts` emits `app:restart*`.
  (The PRoot respawn left `lib/desktopSession.ts` in 5b RS: the kernel does it; the desktop maps windows only.)
- **Until Phase 6, `middleware.ts` is the kernel's init owner.** Phase 6 K moves init into core `bootSystem()`, and the middleware then waits for readiness. Don't add init steps here; register server-layer hooks instead (Phase 6, `lib/bootHooks.ts`).
- **No new `globalThis` or `Symbol.for()` state.** About 35 files already have it. Baselined: `aura.relay.sign` (5-main D89 B4; one key, `server/access-bridge.mjs` `RELAY_SIGNER_KEY`), which must exist from module load and in every access mode, unlike the `aura.access` bridge; Phase 5b folds it into one bridge set up at the composition point.
- **Agent-agnostic server layer (D96):** `src/lib` and `server/` never name or special-case an agent product; products integrate through generic contracts. Baselined debt cites its D96 finding (`tools/dep-baseline.json`).
- **Interface grants (D112):** the kernel's verdict is core `interfaceGrantState`; the proxy gate and the onward-call resolver are in `src/lib/access` (`interfaceGrants.ts`, `mcpDelegation.ts`), the request and approval flow in `lib/interfaceGrants.ts`. `api/admin/grants.ts` only shows it (`interfaceGrants`) and revokes or narrows; it never creates or widens one (POST refuses `interface.use:*`). D113: any app's `provides[].access: grant` MCP (manifest or runtime) is a grant interface (`isGrantInterface`, `providedEntries`); the Terminal's and the Console's MCP are grantable (owner decision B), never their other routes; a forwarder's relay note gets the intersection of both grants (`chainGrantCheck`); `POST /api/interfaces` makes a grant holder's runtime interfaces `grant` (`holdsInterfaceGrant`); `DELETE /api/interfaces/grants` lets an app release only its own grant (`releaseInterfaceGrant`, GrantStore `revoke`, inv.interface-grant-release). `consumes: ["*"]` only meets the declaration precondition for every provider (core `consumesInterface`, inv.consumes-declaration-only); it never authorizes.
- **Shell sessions (D163):** the kernel owns the records and their ownership (core `auth/ShellSessions.ts`, `user/<id>/shells`); the server layer owns the content, one workspaces document per shell (`user/<id>/prefs:workspaces` for the default shell, `workspaces/<shellId>` for the others). Every server-side reader or writer of those documents goes through `lib/shellWorkspaces.ts` (it emits `kv:changed`, `workspaces:changed` and `workspace:activated` with `userId` and `shellSessionId`) and covers every shell of a user, not only the default one. `/api/kv/os/workspaces?shell=<id>` is a login session's own shell only (an app: 403; unknown or another user's: 404 `SHELL_SESSION_NOT_FOUND`); no `shell` stays exactly the default shell. `/api/os/shells` (lib/shellSessionsApi.ts) lists, creates, renames and deletes; a delete never stops an instance or closes an activity. Document writes share one queue per document (`lib/kvWriteQueue.ts`, the KV route's existing pin). Phase 2, the server: `lib/shellPlacement.ts` decides which shell places a window an app opened and emits `shell:claim` (at once with only the default shell, else after a grace: stack parent's shell, newest focused tab's, default); `/api/os/clients` records the tab's `shellSessionId` and `focusedAt` (`lib/clientSessionsApi.ts`, the user's own shells only); `resolvePageShell` validates a desktop page's `?shell=`. The client: a tab's shell is `/?shell=<id>` plus sessionStorage `aura.shellSession` (`lib/shellSessionsClient.ts`; bare `/` stays the default shell), rendered as `#aura-initial-shell`; `lib/workspaceClient.ts` `configure` points every request at that shell's document; tabs refresh only on their own user's and shell's events (`isOwnShellEvent`) and claim a window an app opened only on a `shell:claim` for their shell, never on `activity:opened`. The user menu's Shell section (last, under Display) is `lib/userMenuShell.ts` over `lib/shellSessionsClient.ts`: the tab's shell (name, mode, attached tabs) and the modes Mirrored, Independent and New Session (disabled) with the brief's exact labels and descriptions (`lib/shellMenu.ts`, pure and tested); rename is a generic shell dialog (`ShellRenameDialog.astro`, `lib/shellRenameDialog.ts`); a refusal shows inline in the section, and the boot notice (`shellNotice()`) as a line there plus a dot on the user button.
- **The access policy for every `/api` route** lives in `src/lib/access` (see its `AGENTS.md`). A new route needs a manifest row, or it is denied.

## Tests

- `node tools/run-tests.mjs --only=shell` (`test/*.test.ts` under tsx);
- `astro check`;
- browser and VM checks in the auraos-e2e repo.

## Styling rules that stop silent misses (Web Shell and app UIs)

CSS that doesn't apply never errors — the element just falls back to the
browser's default chrome, which still *looks* like a deliberate design. Four
rules keep that from happening:

**1. Style by class, select by `data-*`.** A class on an element must exist
because it carries styling. When JS needs to find an element, give it a data
attribute, not a second class — a JS-only class has no rule behind it, and the
day someone reuses it for a new control it renders unstyled.

```html
<!-- WRONG: .row-del-vol is a JS hook with no rule; it renders as a UA button -->
<button class="row-del-vol" data-name="shared">DELETE</button>

<!-- RIGHT: one styled class, the hook lives in the data attribute -->
<button class="row-del" data-vol="shared">DELETE</button>
```

```js
tbody.addEventListener('click', (e) => {          // delegate, don't rebind
  const btn = e.target.closest('.row-del[data-vol]');
  if (btn) removeVolume(btn.dataset.vol);
});
```

Delegation matters for the same reason: re-rendering rows drops per-button
listeners, and rebinding after a partial update stacks a second listener on
the rows that survived.

**2. Rows built with `innerHTML` need `<style is:global>`.** Astro scopes a
plain `<style>` by stamping `data-astro-cid-*` on the markup it renders. HTML
you inject at runtime never gets that attribute, so scoped rules stop matching
the moment a row is re-rendered. Either render those elements with `is:global`
styles (say why in a comment) or keep the whole list server-rendered.

**3. Tailwind only sees files it scans.** Utilities used inside a package
outside the consumer's scan roots (e.g. `@aura/ui` components) are dropped
from the build unless that path is declared with `@source` — see
`packages/ui/src/styles/scificn-bridge.css`, which also explains why the glob
has to include `js`.

**4. Theme tokens are a closed set.** `/api/os/theme.css` defines exactly
`--aura-color-{primary,secondary,danger,info,warning,success,bg,surface,surface-2,text,text-dim,border}`
and `--aura-glow-{primary,secondary,danger,subtle}`. Any other name is not an
error — `var(--aura-color-bg-elev, #111)` silently uses the literal, so an
invented token looks correct under dark themes and renders black under light
ones. Don't give these vars literal fallbacks either: if the token exists the
fallback is dead code, and if it doesn't you want to see that. For a filled
control, `background: var(--aura-color-primary); color: var(--aura-color-bg)`
keeps the label legible in both modes.
