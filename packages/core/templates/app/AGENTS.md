# {{APP_NAME}} — AuraOS app

> Identity: `{{APP_ID}}` · scaffolded by `aura dev new`.

This file primes any coding agent working on this app. Read it once before
changing code. It is a primer, not the reference: the **Aura Docs** have the full
guides (see "Finding out more").

## Build and test

```sh
pnpm install          # once (user/global apps: `aura sdk install` adds @aura/*)
pnpm dev              # astro dev on $APP_PORT (default 4001)
pnpm build            # production build -> dist/
aura dev validate .   # manifest schema + App Host contract checks
aura run {{APP_ID}}   # start it in AuraOS (prints the instance id)
```

**Builds in a release (Normal Mode).** A release is read-only and builds every
app it ships once, offline. An Astro app with no dev-server hooks needs
nothing. An app with its own `entrypoint.sh` or a dev-only Astro config
declares `"build": { "release": { "command": [...], "cwd": "...", "outputs":
[...] } }` (argv, no shell), or `{ "release": {} }` when it runs from its
sources as is. Never write into the app dir at runtime (Docs: "App serve
modes").

Add your own test command as `scripts.test` in `package.json` and list it
here, so whoever patches an installed copy can run it in the workspace.

## Source changes

There are two kinds of source, and the rule differs:

- **This repository (the author's checkout)** is always writable. Commit
  here as usual. `aura dev publish --repo <url>` sets `origin`, pushes the
  history (main and tags), records `repository` in the manifest and publishes
  a release.
- **An installed copy** follows `source.defaultMode` in `app.manifest.json`
  (`closed` unless you change it; the owner can override it per install).
  A closed install's source is read-only: never write into it, never copy
  it elsewhere to run it, and never use Docker or another app's mount to get
  around the read-only rule. Change it as a patch instead:

  ```sh
  aura dev status {{APP_ID}}            # source path (read-only), mode, base, patches, next step
  aura dev patch start {{APP_ID}}       # writable workspace at /mnt/aura/work/<app>
  # edit and test in the workspace, then:
  aura dev patch save -m "What changed"  # patches/NNNN-*.patch + aura-patches.json in the patch repo
  aura dev patch preview                # optional: run the workspace as a separate Preview window (copy of the data)
  aura dev patch activate               # build + install it (the owner approves)
  aura dev patch list                   # the series, the active revision
  ```

  Upstream updates keep the patches: `aura dev update {{APP_ID}}` applies the
  series to the new upstream. If a patch no longer applies, it is named, the
  installed app keeps running, and you repair it with
  `aura dev patch start {{APP_ID}} --base <new commit>`, fix, save, activate.
  `aura dev patch clean` deletes old workspaces.
- **Open installs** (the owner ran `aura dev open {{APP_ID}}`) are a writable
  developer checkout; `aura dev status` prints its path. Opening is the
  owner's decision, never an agent's.

If a write fails with "Read-only file system", that is the rule above, not a
bug: run `aura dev status {{APP_ID}}` and follow the next step it prints.

## AuraOS in one screen

AuraOS is an open system platform with a desktop in the browser. **The shell** (`packages/shell`,
`:3000`) draws the desktop and hosts the OS API: lifecycle, App Hosts, the
content-provider router at `/api/data/<authority>/<path>`, the event bus, the
Interface Registry. **Each app** is its own server with an
`app.manifest.json`, started by the OS in its own sandbox (the manifest's
`sandbox` names the runtime: `container` or `proot`). The OS calls the app's
lifecycle endpoints and shows its UI in windows.

**Runtimes.** An app that names no `sandbox` runs on the default runtime,
`container` unless the owner changed it (Settings → Runtimes, `aura runtime
default`). An unknown or disabled runtime is a clear error at start, never
replaced by another one, and no installation changes runtime without a
recorded decision. PRoot is cheap but weak isolation: it needs the host
option `proot-host`, and closed apps cannot run on it. Every app runs as its
own non-root app identity with no capabilities (Docs: "Runtimes").

## Where your window lives: the App Host

Each app window is an iframe on an **App Host**: an origin of its own,
`<label>--<desktop host>` (e.g. `http://notesabcd1234--10-0-0-2.nip.io:3000`).
The shell forwards it, requests and WebSockets alike, to the port your
server listens on. Your app is **served from `/`, with nothing rewritten and
nothing injected into your HTML**. So:

- **No base path.** Root-absolute URLs (`/assets/app.js`, `/api/save`,
  `/ws`) reach your own server. There is no `<base href>` and no
  `getAppBasePath()`.
- **`/api/…` on your origin is yours.** The shell is at `/_aura/os/`: reach
  it through `OsClient` or `osUrl('/api/…')` from `@aura/app-sdk`, never with
  a bare `/api/…` from the browser.
- **Identity and theme come from `window.AuraRuntimeBootstrap`**, which
  `/_aura/runtime.js` sets (`auraAppIntegration()` loads it on every page).
  Read it with `appHostRuntime()` (`appId`, `instanceId`, `activityId`,
  `theme.resolvedMode`). There are no `aura-*` `<meta>` tags and no
  `AURA_APP_ID` / `AURA_INSTANCE_ID` / `AURA_APP_BASE_PATH` globals.
- **Talk to the shell** with `postToShell()` / `isFromShell()`, never
  `window.parent.postMessage(…, '*')`.
- **`/api/proxy/<appId>/…` is for machines only** (agents, other apps'
  servers): browser pages and frames get a 403 there.
- **Browser storage is per App Host** and starts empty; keep anything that
  matters on the server.

Docs: "Building an app for App Hosts" (`building-for-app-hosts`).
`aura dev validate .` checks this app against it (removed SDK imports,
`aura-*` meta reads, `/api/proxy` URLs in pages, stale manifest keys).

## What an "Aura app" is

An Astro app with `app.manifest.json` and lifecycle HTTP endpoints under
`src/pages/api/lifecycle/`. The OS calls them when it spawns, pauses,
resumes or stops your instance. You **don't need to ship `entrypoint.sh` or
`health.ts`**: the runtime synthesises the entrypoint, and
`auraAppIntegration()` (in `astro.config.mjs`) injects
`/api/lifecycle/health`. Ship your own file only if you really need to.

| Path                                          | Purpose                                                          |
|-----------------------------------------------|------------------------------------------------------------------|
| `app.manifest.json`                           | Identity, modes, tools, permissions, viewConfig, declarations    |
| `astro.config.mjs`                            | Must include `auraAppIntegration()`                              |
| `src/pages/api/lifecycle/onCreate.ts`         | `POST` — first hook after spawn                                  |
| `src/pages/api/lifecycle/onStart.ts`          | `POST` — after `onCreate`                                        |
| `src/pages/api/lifecycle/onResume.ts`         | `POST` — every time the instance becomes the foreground          |
| `src/pages/api/lifecycle/onPause.ts`          | `POST` — when the user backgrounds the app                       |
| `src/pages/api/lifecycle/onStop.ts`           | `POST` — before destroy                                          |
| `src/pages/api/lifecycle/onDestroy.ts`        | `POST` — final shutdown hook                                     |
| `src/pages/api/lifecycle/onActivityCreate.ts` | (Optional) `POST` returning `{ path, title? }` for activity apps |
| `src/pages/api/lifecycle/onUpdate.ts`         | (Optional) `POST {fromVersion, toVersion}`, once in the new version before it gets traffic |

**Only the OS may call them.** At each spawn the kernel puts a random
`AURA_LIFECYCLE_TOKEN` in your env and sends it on every lifecycle call; the
SDK middleware answers any other caller with 401 before a route runs (your
own hook files included). Don't call your hooks yourself, and don't remove
`auraAppIntegration()`.

The scaffold ships every hook as a one-liner over the SDK factories. Add
behaviour by passing an `impl`:

```ts
// src/pages/api/lifecycle/onDestroy.ts
import { createLifecycleHandler } from '@aura/app-sdk';
export const POST = createLifecycleHandler('onDestroy', async () => {
  await flushPendingWrites();
});
```

Stop hooks get `ctx.reason`: `user`, `restart` or `update` (drain: finish
writes). After an update that changed `version`, the OS starts the new
version without traffic and calls `onUpdate` first
(`createUpdateHandler(async ({ fromVersion, toVersion }) => …)`, 2-minute
timeout); a thrown error fails the update, and a store update puts the
previous version back.

Activity apps use `createActivityCreateHandler(({ activityId }) => ({ path: '/' }))`
and `createActivityDestroyHandler((activityId) => …)` (route
`onActivityDestroy/[activityId].ts`).

## Manifest fields

The scaffold writes only the fields you picked; everything else has a schema
default (`aura dev clean-manifest` strips default-valued fields).

```jsonc
{
  "id": "com.example.foo",         // reverse-domain; equals dir name
  "name": "Foo",
  "version": "0.1.0",
  "auraContract": 1,
  "category": "utility",            // also: productivity, media, communication, system, game, developer
  "permissions": [],
  "tools": ["bash", "node"],        // capabilities, visible at /aura/my-tools
  "instanceMode": "single",         // 'single' | 'multi'
  "activityMode": "none"            // 'none' | 'multi'
}
```

Optional: `sandbox`, `environmentScope`, `maxInstances`,
`maxActivitiesPerInstance`, `defaultLaunch`, `backgroundService`,
`keepRunningOnBuild`, `warmPool`, `viewConfig`,
`preferredLayout`, `themeStrategy`, `theme`, `keymapActions`,
`dataProvider`, `provides`, `consumes`, `context`, `services`, `serverPort`,
`icon`, `entrypoint`.

- `repository: { url, branch?, commit? }`: where the app is developed.
  Bundles never ship `.git`; publish fills in `branch` + `commit` (keep
  `"commit": ""` in your repo), and `aura dev checkout <id>` turns an
  installed copy into a git checkout at that commit.
- `source: { defaultMode: "closed" | "open" }`: what an installed copy starts
  as (see "Source changes"). The owner's choice per install wins.
- `execution: { runAs: "root", reason }` only REQUESTS root for the app
  process. Avoid it: the owner must approve it with their password (high
  risk), and without the approval the app installs but does not start. It is
  root inside the container only: no capabilities, no Docker socket, no host
  access; PRoot refuses it.
- *Instance* = one backend process (one server, one port); *Activity* = one
  window. Activities can share an instance, each with its own `activityId`.

## The app contract (`auraContract: 1`)

The manifest declares everything the app uses: `permissions[]`, the Context
keys it reads (`context[]`), its sidecars (`services[]`), what it offers
(`provides[]`) and other apps' interfaces it uses (`consumes[]`). A
declaration only **requests**: privileged access is granted by the owner,
never by the manifest alone. No app gets the Docker socket, whatever it
declares; use OS sidecars (below). `"consumes": ["*"]` declares every
provider (an aggregator may then ask for any grant interface), but grants
nothing; prefer pinned entries (Docs: Interfaces, "What `consumes[]` means").

- **Data** goes in `getAppContext().dataDir` (`/data`), never in `~` or the
  app folder. In the user and global scopes that data is stored inside this
  folder (`{{APP_ID}}/`, sidecar volumes in `.sidecars/`, with logins and
  databases): keep the runtime-data lines of `.gitignore`; `aura dev
  publish` refuses while any of it is tracked.
- **Home**: `~` (`/home/aura`) is the app's own **App Home**, per
  installation (`environmentScope`: `global`, the default, one for everyone;
  `user`, one per user). It starts empty and is for the tools' config and
  logins, not app data. No app sees a user's Private Home unless it lists
  `private` in `homeEnvironments.supported` and the owner chooses a profile
  with `homeEnvironment: private` and grants `home.private` (Docs: "Core
  concepts", Homes).
- **Context** (OS-managed settings and secrets): only keys declared in
  `context[]` **and** granted by the owner (`context.read:<KEY>`, with the
  install approval or `aura admin grant`) reach the app: on the server
  through `osClient.context.get('KEY')` and in its env. Otherwise 403
  `context-undeclared` / `context-not-granted`. There is no `/run/context`;
  a page never sees a value.
- **Errors:** every SDK call throws `OsError`: `status`, a closed `code`,
  and for a refusal `category` (`missing-declaration`, `missing-permission`,
  `needs-approval`, …), the fix in `hint` and the `manifestField` or
  `permission` involved. Branch on `code`/`category`, show the `hint`; the
  CLI prints the same facts.

- **Contract version:** an app built for a newer `auraContract` than this
  AuraOS is refused (422 `contract-unsupported`, listed `incompatible`).
- **Setup and profiles** (optional, D108): `setup` (typed fields,
  requirements, init) and `profiles` (named operating configurations, e.g.
  personal or team). An app with either is configured by its owner (its own
  window, or `aura app setup|config|profile`) and starts only once every
  mandatory requirement holds: AuraOS never runs a weaker configuration.
  Read the result with `osClient.setup.config()`. An app with neither starts
  as before (Docs: "App setup and profiles").
- **Creating an app** from a sandbox (`aura dev new`, `aura dev clone`, by
  you or an agent) asks the owner first (`app.create`); declaring `docker`,
  `*` or privileged sidecars needs their password. `--agent` is reserved:
  every command answers it with a usage error for now.

`aura dev validate <dir>` checks all of it; Docs: "The Aura app contract"
(`app-contract`) has the checklist.

## Runtime context the app sees

| Env var                | Meaning                                                         |
|------------------------|-----------------------------------------------------------------|
| `APP_ID`               | Manifest `id`                                                   |
| `APP_INSTANCE_ID`      | `appId` (single) or `appId-N` (multi)                           |
| `APP_PORT`             | The port to bind your server to                                 |
| `OS_API_BASE`          | The shell's API base for server-side calls                      |
| `AURA_INSTANCE_TOKEN`  | This instance's bearer for OS calls; server side only, never sent to a page or logged |

Use the SDK instead of `process.env`: `getAppContext()` (`appId`,
`instanceId`, `appPort`, `osApiBase`, `dataDir`); `OsClient` and the SDK
modules send the instance token themselves. Forwarded requests carry
`x-aura-app-id`, `x-aura-instance-id` and (activity apps)
`x-aura-activity-id`: read them with `readIdentityHeaders(request)`.

## Common patterns

**Live updates**: an SSE route in your app (`src/pages/api/events.ts`),
`new EventSource('/api/events')` in the page. The runtime multiplexes
same-origin streams over one socket.

**WebSockets**: hook `astro:server:setup` in `astro.config.mjs` and handle
`upgrade` on `server.httpServer`; the App Host forwards the upgrade. **Check
the path and return early for anything else** (leave Vite's sockets alone):

```js
server.httpServer?.on('upgrade', (req, socket, head) => {
  if (new URL(req.url ?? '/', 'http://localhost').pathname !== '/ws') return;
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});
```

**Cross-app data**: declare a `dataProvider` and serve `/api/data/<...>`;
others reach it at `/api/data/<authority>/<path>` on the shell (permission
checked). Read with `OsClient` (`queryProvider`, `writeProvider`,
`watchProvider`).

**Reading another app** (`apps.view`): declare the permission; your server
calls `osClient.apps.view({ appId, desktop })` and `.fetch(path)` (GET/HEAD,
as the user) once the owner grants it for that target (Docs: "App
composition").

**Interfaces** (MCP, HTTP, WebSocket): declare them in `provides[]` and they
appear in the Interface Registry (Docs: "Interfaces").

**Console**: every page's `console.*`, uncaught errors and failed requests
are relayed to the Console app. No setup needed.

**Keyboard, Back, system actions**: declare `keymapActions` in the manifest,
then `osClient.keymap.on('save', …)`, `osClient.nav.onBack((e) => …)`,
`osClient.system.openLauncher()`. The user can remap in Settings → Keyboard;
apps that claim nothing keep every native key (Docs: "Keymap dispatcher").

**Sidecars (a database, an agent, any foreign image)**: use
`"sandbox": "container"`, declare the image as a template in `services[]`,
add the `sidecars.spawn` permission, and let the OS start it:

```ts
import { osSidecars } from '@aura/app-sdk/os-sidecars';   // server-side only
const sc = osSidecars();
const { sidecar } = await sc.spawn({ template: 'db', wait: { port: true } });
// reach it at http://${sidecar.host}:<port>; sc.exec / sc.logs / sc.remove
```

Same name + same spec is adopted, a changed spec recreated: calling `spawn`
on every start is fine. Docs: "Sidecars".

## UI: theme, icons, pitfalls

- **Theme**: leave `themeStrategy` at `inherit` and use the closed token set
  `--aura-color-{primary,secondary,danger,info,warning,success,bg,surface,surface-2,text,text-dim,border}`
  and `--aura-glow-{primary,secondary,danger,subtle}`, without literal
  fallbacks (an invented token silently uses the fallback). `themed` and
  `override` own their palettes (`appHostRuntime()?.theme`,
  `osClient.onThemeChange()`). Docs: "Theme pipeline".
- **Icons**: don't bundle an icon library. Lucide is served OS-wide:
  `<svg class="aura-icon"><use href="/_aura/os/api/os/icons.svg#lucide-settings"/></svg>`,
  one icon at `osUrl('/api/os/icons/<name>.svg')`, or `<Icon name="…" />`
  from `@aura/ui`. Docs: "Icons".
- **Pitfalls that fail silently** (Docs: "UI pitfalls", `ui-pitfalls`):
  style by class, select by `data-*`, delegate listeners; rows built with
  `innerHTML` need `<style is:global>`; Tailwind only sees files it scans;
  never let the UI wait on a write forever (pending state first, a
  `setTimeout` deadline, re-read the list while the write is in flight).

## CLI cheatsheet

```sh
aura ps                                       # running instances (= aura get inst)
aura run      com.example.foo                 # start it (prints the instance id)
aura jump     com.example.foo                 # a session inside it (no target: picker)
aura jump     com.example.foo --home app      # ... as the app, with its App Home (also: private, ephemeral)
aura jump     com.example.foo --sidecar <id>  # ... inside one of its sidecars
aura get apps -o wide                         # any resource: -o wide|json|yaml|name
aura describe app com.example.foo             # full YAML of one resource
aura logs inst com.example.foo [-c <id>] -f   # its (or a sidecar's) logs
aura events -f 'app:*'                        # live OS state changes
aura restart app com.example.foo              # all instances -> one fresh
aura exec inst com.example.foo -- ls          # one-off command in the sandbox
aura mount add <otherAppId>                   # mount another app's files (read-only)
aura port expose com.example.foo:5173 --into <appId>   # share a TCP port
aura install cap <name>                       # install a capability (the owner approves)
aura grant cap   com.example.foo <cap>        # grant it to the app (/aura/my-tools)
aura grant perm  com.example.foo <perm>       # grant a manifest permission
aura dev validate | status | patch | update | publish | checkout
aura --help                                   # every command, by task
```

## Project conventions

- TypeScript strict, ES modules; reverse-domain ids, dir name = `manifest.id`.
- Don't import server-only Node modules into client-rendered pages.
- HMR is off in the scaffold (`hmr: false`): a reload picks up changes. If
  you turn it on, keep your own `upgrade` handlers path-checked.
- After a write, render from the response you have; treat the follow-up list
  GET as reconciliation and never swallow its failure.
- Apps never change `/os/` or the shell; only `/data` is the app's to write.
  Expose state to others through a content provider or `provides[]`.

## Finding out more

- **Aura Docs** (`com.aura.docs`): users open it from the launcher. Agents
  use its MCP server at `$OS_API_BASE/api/proxy/com.aura.docs/mcp`
  (`list_docs`, `search_docs`, `get_doc`): search there before guessing.
  Pages to start with: `develop-an-app`, `app-contract`,
  `building-for-app-hosts`, `sidecars`, `interfaces`, `sdk-reference`,
  `cli-reference`, `troubleshooting`.
- **The Interface Registry**: what other apps offer right now,
  `curl -s "$OS_API_BASE/api/interfaces"`.
- **`aura <command> --help`** is always current; this file is only a map.
- Reference apps: Terminal (WebSocket + PTY), Notepad (multi-activity shared
  state), Counter (multi-instance + activities), Settings (MCP + theme),
  Console (WebSocket persistence). `aura dev status <app>` prints where their
  source is readable.
