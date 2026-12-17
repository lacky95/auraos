# AuraOS

## Complex Systems. Clear Foundations.

**An Open, Composable System Platform.**

An extensible foundation for humans, applications, and AI agents across heterogeneous infrastructure.

*Simple by default. Extensible by design.*

[aura.lakner.io](https://aura.lakner.io) ·
[Docs](https://docs.aura.lakner.io) ·
[Store](https://nexus.aura.lakner.io) ·
[Store catalogue](https://github.com/lacky95/auraos-store) ·
[Discord](https://discord.gg/TgapbYAZXW) ·
Apache 2.0

![AuraOS](assets/aura-os.png)

> [!NOTE]
> **Status: Alpha in progress.** The first Alpha (`v0.1.0`) is a release
> candidate under validation and has **not been released**. `main` is a
> pre-Alpha development snapshot. It is not production-ready; see
> [Alpha maturity & known limitations](#alpha-maturity--known-limitations).

---

## What AuraOS is

AuraOS is a foundation for building, composing and operating systems. It is
not just a web desktop, a dashboard or an agent framework. It gives apps,
services and AI agents one common model on the infrastructure they run on:
identity, lifecycle, permissions, approvals, data, interfaces and
distribution.

- **A kernel and API** own identity, ownership, permissions, grants, secrets
  and the app lifecycle. Every decision is made there, and the CLI, the API
  and the desktop are all clients of it.
- **Apps** are the unit of everything. An app can be a tool with a window, a
  headless service, an agent, or an unchanged upstream container image
  wrapped by a thin adapter. Each one runs in its own sandbox and gets only
  what it declares and is granted.
- **Runtimes** run the apps. They sit behind a contract, so the kernel
  doesn't depend on any one execution technology.
- **The desktop** in the browser is one way to present the system. It is not
  the system itself.

Humans and agents work on the same objects through the same contracts. An
agent uses the same CLI, interfaces and approvals as a person, with its own
identity, and the owner keeps the final say.

## What you can build with it

- **A personal or team workbench.** Notes, editors, model servers and coding
  agents run side by side as sandboxed apps, and they share data through
  declared interfaces rather than ad-hoc glue.
- **An agent workspace with guard rails.** Agents run as apps or capabilities
  with their own identity. They discover tools through the Interface
  Registry (including MCP), and privileged actions wait for the owner's
  approval.
- **A home for existing software.** Wrap off-the-shelf container images
  (databases, dashboards, AI tools) as apps with sidecars, and upgrade them
  as usual, because the upstream image stays unchanged.
- **Your own app platform.** Scaffold, develop, patch, package and publish
  apps through one CLI and the Nexus store, including private stores for
  your customers.

### When to choose AuraOS, and when not to

Choose AuraOS when you want several tools, services and agents to live
together under one identity, permission and approval model, and to discover
and use each other through declared interfaces.

If you need one tool, run it on its own. If you need a single container
orchestrator, a plain dashboard or a standalone agent framework, a simpler
dedicated tool will serve you better. AuraOS is worth its weight when
composition, governance and coexistence of humans and agents matter.

## Core concepts

| Concept | In short |
|---|---|
| **App** | A directory with an `app.manifest.json` and a reverse-domain id (`com.example.notes`). Its shape is `activity` (a window), `activity-bg` (a window that keeps running) or `service` (headless). |
| **Instance / Activity** | An instance is a running copy of an app; an activity is a window that shows one. |
| **Sidecar** | An extra container next to an instance (a database, an agent, a foreign image), declared in the manifest and managed by AuraOS. |
| **Runtime** | Runs an app's processes behind **ARI**, the Aura Runtime Interface. Two runtimes are built in: `container` and `proot`. |
| **Capability** | A shared CLI tool (`git`, `node`, an agent CLI, …), installed once and granted per app. |
| **Interface** | Something an app provides to others: REST/HTTP, MCP, WebSocket, events, KV. |
| **Scope** | Where an app is installed: `system` (built-in, read-only), `global` or `user`. |
| **Owner** | The person who runs the installation and approves privileged actions. |

### App, service and agent lifecycle

Every app, whether it is a tool, a service or an agent, follows the same
lifecycle: **discover** it in the store or scaffold it with `aura dev new`,
**install** it into a scope (the owner reviews the permission diff),
**start** it (the kernel checks its runtime, grants and requirements, and
refuses with a clear reason instead of guessing), **run** and observe it
(`aura ps`, `aura logs inst …`, the Process Manager), **update** or **patch** it,
and **stop** or **remove** it. Agents are not a special case: an agent is an
app or a capability with an identity, grants and approvals like any other.

### Capabilities and interfaces

- **Capabilities** are tools an app can use. An app sees only the tools it
  was granted, and grants take effect live.
- **The Interface Registry** is the system's phone book. Apps declare what
  they *provide* and *consume*: REST/HTTP, **MCP**, WebSocket, events and KV.
  Clients look them up and connect directly, and AuraOS stays out of the
  data path. The registry is readable over HTTP, through the CLI
  (`aura get iface`) and as an MCP server itself.
- **MCP servers** ship with the system (for example the docs, the shell UI,
  terminal sessions and the registry), and any app can add its own. MCP
  interfaces can require an **interface grant**: a per-app allowlist of
  tools.

## Security model

AuraOS treats access as something that is granted, not assumed.

- **Identity.** An installation always requires sign-in: the owner account is
  created with a one-time setup code that only the host can produce. Every
  app instance gets its own credential, so the system knows which app is
  calling.
- **Owner approvals.** Installs, privileged grants, secret access and other
  sensitive actions open a blocking approval dialog in the desktop, or wait
  for `aura approve` on the host. Some require the owner's password again.
- **Per-app origins.** Every app window runs on its own host name
  (`{label}--{desktop host}`), so apps don't share cookies, storage or
  scripts with the shell or with each other.
- **Deny by default.** Apps get only the permissions, capabilities, Context
  keys (environment variables and secrets) and interface grants they declare
  *and* the owner grants. No app gets the Docker socket.
- **Fail closed.** A missing runtime capability, an unmet requirement or an
  unknown request is refused with a structured, actionable reason, never
  silently downgraded or rerouted.

## Runtimes and providers

AuraOS owns the contracts, and runtime providers own the implementation.
Runtimes plug in behind ARI. Each runtime declares its version, settings,
health and capabilities, and an app runs only on a runtime that has every
capability it needs. Nothing falls back to another runtime.

Today there are two built-in runtimes on one host: `container` (a Docker
container per app, the default) and `proot` (lightweight, ptrace-based,
inside the AuraOS container). The abstraction exists so that further
providers and heterogeneous infrastructure can be added later without
changing the app model (see [Roadmap](#roadmap)).

## Headless and presentation

The kernel, the API and the CLI don't depend on the desktop. Services run
headless, and apps with a UI present themselves through activities and
windows. The browser desktop (launcher, dock, windows, workspaces, Process
Manager, notifications and approvals) is the current presentation layer. The
Alpha candidate adds a headless server composition next to the desktop one
(not on `main` yet).

## Extensibility

- **Develop apps.** `aura dev new` scaffolds an app, `aura jump` opens a
  shell in its real environment, and `aura mount` attaches another app's
  files live.
- **Patches.** Change an installed app without forking it: `aura dev patch`
  keeps your change as a versioned patch that survives upstream updates and
  is marked "needs repair" when it no longer applies.
- **Store.** **Nexus** installs, updates and publishes apps from Git, OCI
  registries, the [official catalogue](https://github.com/lacky95/auraos-store)
  or a local path. Browse it at [nexus.aura.lakner.io](https://nexus.aura.lakner.io).
- **Setup and profiles.** The Alpha candidate (not on `main` yet) adds an
  Aura-owned setup framework where an app can declare operating profiles
  (for example personal or private use). Setup resolves the profile, the configuration
  and the system policy into one effective configuration. A profile can
  request permissions but never grant them.

## Quick start

This is the install flow on `main` today. A signed installer and release
channel are planned for the Alpha release.

Prerequisites: Docker with Compose v2, a current browser (Firefox and
Chromium are tested), and about **10 GB** of free disk for the first build.
Once it runs, AuraOS uses about 5.5 GB, and `docker builder prune` frees the
build cache.

```bash
git clone https://github.com/lacky95/auraos.git
cd auraos
docker compose up
```

1. Open `http://localhost:3000`. An *AuraOS is starting* page shows the
   first build's progress and switches to the desktop by itself.
2. Create the owner account. `/setup` asks for a one-time code that only the
   host can create (it works once and expires after 10 minutes):

   ```bash
   docker exec -it aura-shell aura setup-code
   ```

3. Follow the *Welcome to AuraOS* checklist on the desktop. Open the launcher
   with the `⣿` button in the dock.

To reach AuraOS from another device, use the host's nip.io address (for
example `http://10-0-0-2.nip.io:3000`), or put an HTTPS edge with your own
domain in front of it. See
[Installation](https://docs.aura.lakner.io/docs/installation) and
[Reaching AuraOS](https://docs.aura.lakner.io/docs/reaching-auraos).

## For agents

If you are an AI agent working on or inside AuraOS:

- `aura --help` and `aura <command> --help` are the source of truth for the
  CLI. `aura info` shows your identity, home and tools.
- `aura get apps`, `aura ps`, `aura get caps` and `aura get iface` show what
  this installation actually has. Discover it, don't assume it.
- The docs are available as an MCP server (`list_docs`, `search_docs`,
  `get_doc`) through the Interface Registry.
- Privileged actions wait for the owner's approval. A refusal names its
  reason and, where there is one, the way forward.
- This repository's [AGENTS.md](AGENTS.md) describes how to work on the
  codebase.

## Alpha maturity & known limitations

- **Not released.** The Alpha is a release candidate under validation.
  Interfaces, the manifest and the CLI can still change, and no stability
  guarantees apply yet.
- **Single owner, single system.** One owner account per installation. The
  host can add limited member accounts that reach only the apps granted to
  them. Roles, groups, approval routing and SSO are not available.
- **Trusted host required.** The AuraOS shell controls the host's Docker
  daemon, so it effectively has root on the host. Run it on a machine you
  control, and don't run untrusted apps.
- **Isolation varies by runtime.** `container` uses Docker namespaces.
  `proot` is a filesystem sandbox, not a security boundary. Neither is a
  guarantee against a determined attacker.
- **Network.** Outbound network (egress) policies are not enforced yet. Plain
  HTTP (including nip.io) sends passwords unencrypted. Use an HTTPS edge for
  anything beyond your local network.
- **Validation.** Testing focuses on Linux hosts with Docker, and on
  Chromium, Firefox and WebKit. Expect rough edges.

## Roadmap

These are planned or under design. **None of them is part of the Alpha.**

- **Multi-user and SSO.** Users, roles, groups, approval routing, shared
  instances and an optional OIDC sign-in.
- **Production headless.** Headless installations fully administered
  through the CLI and API, including remotely.
- **Multi-system connections.** Paired, revocable connections between
  independent AuraOS systems, with access to authorized remote apps.
- **Heterogeneous infrastructure.** More runtime and resource providers
  behind the existing contracts, so apps can run across different
  infrastructure.
- **Infrastructure integration.** Enforceable egress policies, mTLS and
  vault-backed credentials.
- **App-provided system services.** A full event system and scheduler, and
  apps that extend or replace system services.
- **Central interface authorization and MCP governance** beyond today's
  per-app interface grants, plus a full agent CLI.

## Documentation

Full docs are at **[docs.aura.lakner.io](https://docs.aura.lakner.io)**. They
also ship inside the system as the Aura Docs app, and agents can read them
over MCP. They cover installation, core concepts, the app contract, App
Hosts, approvals, security options, runtimes, interfaces, sidecars, Nexus,
and the SDK and CLI references.

Questions and feedback: [Discord](https://discord.gg/TgapbYAZXW).

## Repo layout

```
packages/core       kernel: AppManager, runtimes, Interface Registry, Context,
                    Nexus, permissions, scopes, updater
packages/shell      the desktop and every /api route
packages/app-sdk    OsClient, lifecycle handlers, runtime adapters
packages/aura-cli   the `aura` CLI (host and inside every sandbox)
packages/ui         shared UI components (@aura/ui)
packages/kv-store   key-value store (Valkey)
apps/               system and reference apps
landing/            aura.lakner.io
```

## License

[Apache License 2.0](LICENSE) — Copyright 2026 Lukas Lakner.

## Acknowledgments & References

AuraOS is built on open-source work. Thank you to the maintainers and contributors whose work helps make it possible.

- **SciFiCN UI** inspired the visual design of AuraOS. [SciFiCN UI](https://github.com/baxy5/scificn-ui)
- **Lucide** provides icons across the interface. [Lucide](https://github.com/lucide-icons/lucide)
- **Chokidar** and **EventEmitter3** support file watching and event handling in AuraOS Core. [Chokidar](https://github.com/paulmillr/chokidar) · [EventEmitter3](https://github.com/primus/eventemitter3)
- **Android Open Source Project (AOSP)** inspired some of the concepts and ideas behind AuraOS. [AOSP](https://source.android.com/)

AuraOS also builds on [Node.js](https://github.com/nodejs/node), [Docker](https://github.com/moby/moby), [Astro](https://github.com/withastro/astro), [React](https://github.com/facebook/react), [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss), [shadcn/ui](https://github.com/shadcn-ui/ui), [Radix UI](https://github.com/radix-ui/primitives), [Socket.IO](https://github.com/socketio/socket.io), and the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).
