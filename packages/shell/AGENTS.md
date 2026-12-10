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
- **The access policy for every `/api` route** lives in `src/lib/access` (see its `AGENTS.md`). A new route needs a manifest row, or it is denied.
- **Native hosts are optional.** `lib/nativeSurface.ts` (Capacitor) and `lib/nativeConnectors.ts` (Aura Native: the ANDI and ASI providers through `window.auraNativeQuery`, contracts in `@aura/core/andi` and `@aura/core/asi`) only act when their host bridge exists; in an ordinary browser they request and render nothing. The host authorizes every native request; the Shell never treats a provider's capability as a permission, and ANDI, ASI and ARI permissions never imply each other. **Apps reach ASI only through a kernel ticket (ADR 0043):** `POST /api/os/asi/ticket/<operation>` through the App Host gateway (permission from the leaf's `ASI_PERMISSION_OF_OPERATION`, core `DecisionTickets`), then AuraChannel `aura.asi.request`; `lib/asiChannel.ts` redeems it from the desktop session (`/api/os/asi/redeem`, naming the sending frame's app and instance and the operation: spent only on a match), and within a 5.5 s budget calls `nativeConnectors.asiCall` (interface fixed to `asi`). The Shell's own About dialog sends each operation at its introducing version.
- **A device host session signs in like an OS login.** In a native desktop host (its bridge `window.auraNativeQuery` in the main frame, injected before any script) `login.astro` hides "Stay signed in for 30 days" with an inline script right after it (before the first paint) and always requests an ordinary session; in an ordinary browser the page is unchanged (`test/login-device-host.test.ts`).
- **A lost sign-in leaves the desktop for `/login`** (all clients). `lib/sessionWatch.ts` (installed by `OSLayout.astro`) treats a 401 on the page's own same-origin `/api` calls (not `/api/auth/*`), an event-stream refusal or server-ended socket (`osEvents.onTrouble`; the client then reconnects through the handshake), a reconnect and the page becoming visible as suspicions only; `GET /api/auth/session` decides (401 or `authenticated: false`; 5xx and offline never do; one probe at a time, at most one per 3 s), and the page replaces itself with `/login?next=<page with fragment>`. A plain navigation: pagehide cleans up as on a reload, native windows stay mapped and are replayed after the sign-in.
- **Native appearance (ANDI 4).** Only when the ANDI provider declares `appearance`, `lib/nativeAppearance.ts` (started by `pages/index.astro`) sends `appearance.apply`: the Theme Manager's selection (the page's `aura-theme-id-*`/`aura-color-mode` meta tags, then every `theme:changed`/`mode:changed` event), resolved through `ThemeManager` (`auto` by `prefers-color-scheme`), as both tones' palettes, the scheme, the accent and `windowControls: 'host'`; full state each time, never twice the same, retried with back-off, again after a socket reconnect. It keeps no theme of its own; no fonts (the Theme Manager has no font preference).
- **App icons and availability in the catalog.** Launcher (`LauncherOverlay.astro`, `launcher/AppIcon.astro`) and dock draw a manifest's `iconImage` (a PNG data URL the kernel validated) in an `<img>` through `lib/appIcon.ts`, the glyph `icon` as the fallback; nothing but a `data:image/png;base64,` URL is ever used. `GET /api/apps` adds `availability` for apps whose start depends on an owner approval or a provider (`lib/appAvailability.ts`: `needs-owner-approval` for an unapproved host-account app, ADR 0078; `unavailable` with the runtime's reason); the Launcher shows it on the tile (dimmed, a short state line, the reason in the title) and keeps it current: it reads `/api/apps` again on every open and on `app:installationChanged` (core app-hosts: an approval given or revoked) and updates the tiles in place (`lib/launcherAvailability.ts`). A display hint only: the kernel decides at start.
- **A launch that starts nothing says why and leaves no window.** `window.auraLaunchApp` opens an activity only after a successful start (`lib/launchFlow.ts`): it reuses an instance only when it can host one (never `error`, a pool member or one going away; a reused instance the kernel answers `instance-not-running` for is replaced by one start), and a refused start drops the placeholder. Desktop launches call `POST /api/apps/<id>/start?notify=refusal`: every refusal answers the structured error (`lib/startRefusal.ts`: 409 with the kernel's code, e.g. `host-account-not-approved` with the approval command as the fix; else 500 `start-failed`) and, with that flag, a toast (AuraOS's own notification) with the reason.
- **Native activities (ANDI presentation, experimental).** An activity of an app whose manifest names `nativeApp`, or a `runtimeEntry` (an app a runtime provider supplies to the catalog; its runtime starts its window, so it is never dev-launched), is an ordinary kernel activity. Only when the ANDI provider supports `presentation.scene` does the desktop (`pages/index.astro`) render its slot without iframe (`.slot-body[data-native-body]`) and hand it to `lib/presentation/`: `nativePresentation.ts` closes the native window per activity id and starts it only through the TEMPORARY `devLauncher.ts` (bridge interface `aura-native-dev`, deliberately not ANDI and not in `@aura/core`: execution is ARI, ADR 0024, decision D5; without it the slot says "native application not running") (windows survive a Shell reload: the provider replays its mapped surfaces on subscribe and `reattach.ts` adopts them, or closes those whose activity is gone) and publishes the scene (`scene.ts`, pure: z ranks and clipped patches; `occlusion.ts`: elements above a native body DISCOVERED by hit testing plus a small overlay registry, dimming backdrops excluded, only after structural DOM changes, debounced and never during a gesture; `frame.ts`: the per-frame pass reads only bounding rects of the cached candidates, the window slots and the native bodies, budget < 2 ms). The scene is a projection of the rendered DOM, coalesced to one per frame and sent only on change (always one explicit, possibly empty, scene once the replay settled, and an empty one on pagehide); nothing native is persisted. Provider events reuse the desktop's paths: `focus-requested` → `focusView_`, `unmapped` → `closeView_` (kernel `closeActivity`, D101). **ANDI 3** (only when `describe` declares `presentation.windows`; an ANDI 2 provider gets exactly the ANDI 2 behaviour): a surface keeps its full rect and the shown part travels as `clip` (a window dragged past the desktop edge moves its content out; patches stay inside the clip); the Layout Manager stays authoritative for every window request: `size-hints` → the activity's `sizeLimits` (layout SDK; Free Window enlarges to the minimum and clamps resizes, grid layouts ignore them and clip), `move-requested`/`resize-requested` → the strategy's `beginPointerGesture` (Free Window: like its own title-bar drag / resize grip, following document-level motion until the release or `pointer-drag-ended`; ignored while maximized and in grid layouts), `maximize-`/`minimize-`/`fullscreen-requested` → `maximizeView_`/`minimizeView_`/full size, confirmed with `presentation.windowState` (also sent for every surface once mapped, e.g. after a reload); `window-opened` → a new activity on the owner's instance (`openActivityOnInstance` with `presents: 'existing-window'`, so the app's runtime starts no second launch for it), then `presentation.bindWindow` (no native start while it is opened; a window closed first, or a refused bind, closes the activity again); `window-menu-requested` is ignored for now. **ANDI 4 hierarchy** (only when `describe` declares `presentation.hierarchy`, additive; Aura Native ADR 0076): `child-surfaces` (where an activity's dialogs and popups are drawn, and whether a modal dialog blocks it) makes those extents part of the activity's native area: discovery also samples them (`occlusion.ts discoverAboveRects`), Shell UI stacked above the activity (slots above, overlays) is patched over its dialogs, overlays (dock, top bar, Shell menus, toasts) stay above popups while window slots and own grips are never patched under any popup (the provider draws popups above every native surface), and own chrome never over own children (`scene.ts`); the modal state (kept only in `nativePresentation.ts`, `isModal`) sets `data-native-modal` on the slot (`applyModalHint`) (dimmed chrome, close titled "asks the application"); a user close of a native activity (title bar, `LayoutHost.close`) asks the app (`requestClose` → `presentation.close`) and keeps the activity until `unmapped` (focused while modal; a second close while the app neither closed nor asks, or after 10 s, closes it as before); `window-opened`'s `opener` becomes `LayoutViewInfo.openerViewId`, and Free Window places such an activity one cascade step from its opener once (`geometry.ts nearRect`, then stored), grid layouts ignore it. Free Window never limits a move or resize by the desktop edge (EDGE_MARGIN keeps the title bar reachable). Everywhere else the app's web page loads. Native content is not dimmed under modal backdrops, and translucent Shell elements above native windows are not supported (composition model C).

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
