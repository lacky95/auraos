# AuraOS

> **The WebOS for humans and their agents.**
> Created with agents, curated by humans.

A self-hosted WebOS where people and AI agents work side by side. Every tool
and agent runs sandboxed in its own container, installs like an app, and snaps
together like building blocks — visible in one transparent control plane.

**Start with one container — and let it grow from inside.**

**Self-hosted · Sandboxed · Open source (Apache 2.0)** —
[aura.lakner.io](https://aura.lakner.io) ·
[Docs](https://docs.aura.lakner.io) ·
[Store](https://github.com/lacky95/auraos-store)

![AuraOS](assets/aura-os.png)

> [!WARNING]
> **Pre-alpha: not for production use.**
> The desktop and its API need a sign-in: on the first visit you create the owner
> account with a one-time code from the host. AuraOS itself serves plain HTTP, so
> passwords and everything else travel unencrypted unless you put your own HTTPS
> reverse proxy in front ([how](https://docs.aura.lakner.io/docs/reaching-auraos/)).
> The quick start below runs the shell as a development server and publishes port
> 3000 on this computer only. Do **not** expose port 3000 to a public network or
> run untrusted apps inside the OS yet.

---

## What AuraOS is

AuraOS is one Docker container that becomes your whole workspace. You open it
in the browser and get a desktop — launcher, dock, windows, workspaces, a
process manager — where every window is an app running in its own sandbox.

Anything can become an app: a classic tool (Trilium, VS Code, Guacamole, a
browser), a service (Whisper, LiteLLM, Postgres, an OCI registry), or an
AI agent (Claude Code, Codex, Hermes). A thin adapter wraps the upstream image
unchanged, the OS gives it scoped capabilities and a place in the UI, and from
then on humans and agents use it side by side.

The OS doesn't sit in the middle of that traffic. It is the **phone book**:
apps declare what they *provide* and *consume* — REST, MCP, WebSocket, events,
KV — in the Interface Registry. Agents look them up and connect directly. Add a
note-taking app that serves an MCP, and every agent on the desk can read and
write the same notes you do.

### Why it exists

Tools, models and agents each live in their own silo, and connecting them
means custom glue: auth, ports and YAML. Capable agents now exist, but they
either run with full access to everything or stay inside one vendor's cloud.
AuraOS is a self-hosted, sandboxed and supervised home for both people and
agents. Every piece of it is replaceable.

> Don't like an app? Rebuild it. Don't trust a model? Swap it. Outgrew an
> agent? Replace it.

## What works today

- **Isolation by default.** Each app runs in its own container (or a
  lightweight PRoot sandbox) and sees only its own slice of the filesystem and
  the tools it was granted.
- **Capabilities.** Host tools — `claude`, `codex`, `docker`, `git`, `node`, … —
  are installed once and granted per app. Your AI coding agent is just another
  capability.
- **Wrap any container image.** Apps declare sidecars; the upstream image
  stays untouched, so upgrades are still `docker pull`.
- **Interface Registry.** Apps register REST / MCP / WebSocket / event / KV
  interfaces; agents discover them through the registry (itself served as an
  MCP).
- **Built-in MCP servers.** Agents can drive the shell UI (`aurashelld`),
  every terminal session, Notepad, the docs and the Interface Registry.
- **Aura Context.** One OS-wide store for env vars, secrets and shared volumes,
  injected into the apps that need them.
- **Nexus, the app store.** Install, update and publish from Git, an OCI
  registry, the [official catalogue](https://github.com/lacky95/auraos-store)
  or a local path — into system, global or user scope.
- **One CLI, inside and out.** The same `aura` runs on the host and inside
  every sandbox: `aura dev new` scaffolds an app, `aura jump` drops you into a
  running one, `aura mount` attaches another app's files live.
- **Self-update.** Settings → About pulls, rebuilds and restarts the OS.

## Built with agents, curated by humans

AuraOS is developed inside AuraOS. Claude Code runs as a capability in a
terminal or app sandbox, mounts the app it's working on with `aura mount`,
reads the Aura docs MCP before touching anything, and commits back to this
repo. Plans and tasks live in a wrapped Trilium app that serves as shared
memory for the human and several agents. Agents check UI changes through a
wrapped browser (Steel) over MCP.

The same desk also runs real day-to-day work: a remote desktop exposed over
MCP, and a voice agent that hands tasks to a long-running Hermes agent. Each
of these started as a real need, and each one hardened the OS.

The agents do the work; a human reviews and keeps the leash.

## Principles

- **Registry, not bus.** The OS connects things, then gets out of the data path.
- **Sandbox everything.** Isolation and scoped capabilities are the default.
- **Extend, never fork.** Thin adapters over unchanged upstream tools.
- **Legibility over gloss.** The UI is the system's X-ray — show the machine.
- **Depth first.** Real apps harden the OS; breadth waits for a real need.
- **Human in the loop.** Agents do the work; humans keep the leash.

## Quick start

```bash
git clone --branch v0.1.0-alpha.rc.10 https://github.com/lacky95/auraos.git
cd auraos
git switch -c main
sh os/install/identity-env.sh .env &&
  sh os/developer-env.sh write --dir . --bind 127.0.0.1 --proot false
docker compose up
```

`--branch` checks out exactly this version, by its tag; without it you get the public `main`,
which can be an older version where these steps fail. Git then prints a note about a
"detached HEAD". The line `git switch -c main` ends that state.
This makes your local `main` this version. Updates need it.

**Settings → About → Update** compares your folder with the public `main`. While that is older than
your version, it refuses ("… local commit(s) are not on main") and changes nothing: there is
nothing to push or move. Once it has this version or a newer one of the same release
line, Update can take you there.

The two `sh` lines run once per checkout. The first creates this
installation's identity. The second records who can reach port 3000
(`127.0.0.1` is this computer only; `0.0.0.0` is every network interface, so other
devices can open AuraOS, over plain HTTP) and leaves the PRoot runtime off.
Both go into the checkout's `.env`; without them `docker compose up` stops with a
message that names what is missing. To change the address later, edit `AURA_BIND` in
`.env` and run `docker compose up -d`.

Docker is the only dependency, with the Compose plugin 2.24.4 or newer. Leave about **15 GB** of free disk for the
first build; once it is up, AuraOS uses about 5.5 GB and `docker builder prune`
frees the rest (the build cache).

The first time, the terminal shows a build: compose builds the shell and
`aura-base`, the image container apps run from. Until it is done, nothing
answers in the browser. Then the page *AuraOS is starting* appears by itself at
`http://localhost:3000` (reload if you opened it too early), shows the progress
and switches to the desktop. After the first build the desktop comes up in
seconds.

The first visit asks for a **one-time code** to create the owner account. Create it in
a second terminal, in the `auraos` folder:

```bash
docker compose exec aura-os aura setup-code
```

It works once and expires after 10 minutes. Enter it with a username and a password;
from then on you sign in with them.

### The installer (`install.sh`)

<!-- installer-not-usable-yet: remove when the release key and the first signed release are published -->
> **Not usable yet:** no signed release is published, and this repository ships no
> release key. Until both exist, `--accept-shipped-key` stops with an error and there
> is no `release.pub` to pass. Use the quick start above. Only
> `sh install.sh --check-only` is useful today.

`install.sh` is in the folder you cloned in the quick start; the branch `main` may not have
it yet. Run it there: it needs the other files of that folder, so one downloaded alone does
not work. It installs a **verified** release unattended, without the Web Shell:

```bash
sh install.sh --check-only                          # preflight only: Docker, Compose, buildx, disk, network
sh install.sh --trusted-key release.pub             # newest signed release, Normal Mode (a locked, read-only release)
sh install.sh --accept-shipped-key                  # the same, trusting the key this installer ships (fingerprint shown)
sh install.sh --trusted-key release.pub --developer # Developer layout: a git checkout at /opt/auraos
sh install.sh --config infrastructure.yaml --credentials-dir ./creds …   # corporate proxy, CA, mirrors, DNS, mTLS
```

It verifies the release's Ed25519 signature (`tools/release/README.md`) before anything
from it runs, and applies `--config` before anything is downloaded or built. The trust
anchor is explicit: the installer prints the key id and full fingerprint of every key it
trusts; compare them with the ones the maintainer publishes. Unattended, it needs
`--trusted-key <file|key id|fingerprint>` or `--accept-shipped-key`. Credentials are only
referenced from the config (files in `--credentials-dir`, mode 0600) and never land in
Git, images, layers or logs. Normal Mode (the default) builds the release with the release
builder and starts it from the release's own compose file (`os/release-ctl.sh up`, the same
command host recovery uses). `aura status` and Settings → About show the channel
(`signed` or the unsigned `main`), the maturity and the provenance. `sh install.sh --help`
lists every option. A Normal Mode installation has no checkout: the installer prints the
command for the one-time code at its end, and this one works from any folder:

```bash
docker exec -it $(docker ps -q --filter label=aura.kind=shell) aura setup-code
```

Use it only when this host has one AuraOS, and it is running. `No such container: aura`
means that none is running. With more than one, running or stopped, use the
container's name:
[Find the AuraOS container](https://docs.aura.lakner.io/docs/troubleshooting/#find-the-auraos-container-on-the-host).

On the desktop, the bell at the bottom right holds a *Welcome to AuraOS*
checklist with the next steps. Open the launcher with the `⣿` button in the
dock or `Ctrl+Alt+Space`.

## How it fits together

```
   Browser ── one iframe per app window
      │
      ▼  http://localhost:3000
   ┌──────────────────────────────────────────────────────────────┐
   │ aura-shell  (Astro SSR · AppManager · event bus · KV)        │
   │                                                              │
   │  /api/proxy/<id>/*   reverse proxy: identity, theme, console │
   │  /api/interfaces     Interface Registry (provides/consumes)  │
   │  /api/apps, /nexus   lifecycle, install, update, publish     │
   │  Context             env · secrets · volumes                 │
   └──────────────┬───────────────────────────────┬───────────────┘
                  ▼                               ▼
   ┌──────────────────────────┐    ┌──────────────────────────────┐
   │ app container  aura-<id> │    │ sidecars  aura-<id>--<svc>   │
   │ granted tools + /data    │    │ upstream images, unchanged   │
   └──────────────────────────┘    └──────────────────────────────┘
```

The browser never talks to an app directly: every request goes through the
shell's proxy. Agents look up interfaces in the registry and then connect
straight to the app.

## Documentation

Full docs at **[docs.aura.lakner.io](https://docs.aura.lakner.io)**. They
also ship inside the OS as the Docs app, and agents can read them over MCP.
They cover installation, developing and publishing apps, the sandbox
workflow, core concepts, Context, Interfaces, sidecars, cross-app mounts,
Nexus, and the SDK and CLI references.

## Repo layout

```
packages/core       AppManager, container/PRoot runners, Interface Registry,
                    Context, Nexus, permissions, scopes, updater
packages/shell      the desktop and every /api route
packages/app-sdk    OsClient, lifecycle handlers, runtime adapters
packages/aura-cli   the `aura` CLI (host + inside every sandbox)
packages/ui         shared UI components (@aura/ui)
packages/kv-store   OS key-value store (Valkey)
apps/               system and reference apps — Terminal, Console, Notepad,
                    Settings, Nexus, Docs, Browser, Whisper, registry,
                    aurashelld, Counter, Example
landing/            aura.lakner.io
```

## Where we're going

- **Agents as first-class objects:** task agents and long-running resident
  agents, each with its own identity, grants, audit trail and take-over.
- **On-demand activation:** start a provider when someone connects to it.
- **Permission enforcement** between interface consumers and providers.
- **Ambient, adaptive UI:** an interface that adapts to your attention —
  minimal on AR glasses while you walk, a full desktop when you sit down.
- **A central station for shipping software:** build once, ship as a
  sandboxed app, install anywhere with one command.

## License

[Apache License 2.0](LICENSE) — Copyright 2026 Lukas Lakner.
