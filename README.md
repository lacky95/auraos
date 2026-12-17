# AuraOS

## Complex Systems. Clear Foundations.

**An Open, Composable System Platform.**

An extensible foundation for humans, applications, and AI agents across heterogeneous infrastructure.

*Simple by default. Extensible by design.*

[aura.lakner.io](https://aura.lakner.io) ·
[Docs](https://docs.aura.lakner.io) ·
[Store](https://nexus.aura.lakner.io) ·
[Discord](https://discord.gg/TgapbYAZXW) ·
Apache 2.0

![AuraOS](assets/aura-os.png)

**AuraOS 0.1.0-alpha.1** is the first Alpha release, for developers, early
adopters and contributors who want to install it, build on it and help shape
it. Its current boundaries are listed under
[Alpha maturity & known limitations](#alpha-maturity--known-limitations).

---

## What AuraOS is

AuraOS is an open platform for building, composing and operating systems. It
is not just a web desktop, a dashboard or an agent framework. It gives
applications, services and AI agents one common foundation: identity,
lifecycle, permissions, approvals, data, interfaces and distribution, on
infrastructure you run.

- **The Application Kernel** owns identity, ownership, permissions, grants,
  secrets and the app lifecycle. Every decision is made there. The CLI, the
  API and the desktop are all clients of it.
- **Apps are the unit of everything.** An app can be a tool with a window, a
  headless service, an agent, or an unchanged upstream container image behind
  a thin adapter. Each one runs in its own sandbox and gets only what it
  declares and the owner grants.
- **Runtimes sit behind a contract.** The kernel depends on the Aura Runtime
  Interface (ARI), not on one execution technology.
- **Presentation is a layer.** The browser desktop is one way to use the
  system, not the system itself.

Humans and agents work on the same objects through the same contracts. An
agent uses the same CLI, interfaces and approvals as a person, and the owner
keeps the final say on anything privileged.

### Why it exists

Tools, services and agents usually live in separate silos, connected by
custom glue: ports, credentials, scripts and configuration. Agents either get
full access to everything or stay inside one vendor's cloud. AuraOS replaces
that glue with explicit contracts: what an app provides, what it needs, who
may use it, and who approved it. Every part stays replaceable.

## Install

### Where to run it

For a new installation, a **dedicated virtual machine** is the
straightforward choice: it gives AuraOS host-level isolation, a defined
resource boundary and a clean environment. AuraOS controls its host's Docker
daemon, so give it a host whose only job is running AuraOS.

### Requirements

- Linux with Docker Engine 26.0.0 or later, running as root (rootless Docker
  and Podman are not supported).
- The Docker Compose plugin 2.24.4 or later, and buildx.
- About 15 GB of free disk for Docker.
- Node.js on the host is optional.
- One AuraOS installation per Docker daemon.

### Install a signed release

```bash
git clone https://github.com/lacky95/auraos.git
cd auraos
sh install.sh --check-only   # preflight only: names the fix for anything missing
sh install.sh                # the newest signed release, Normal layout
```

The installer verifies the release, builds it and starts it. It asks you to
confirm the release key's fingerprint (unattended installs pass
`--accept-shipped-key` or pin a key with `--trusted-key`) and where to publish
port 3000 (`--bind`): `loopback` (this host only, the unattended default),
`all`, or an IPv4 address. At the end it prints the exact command for the
owner setup code, with your installation's shell container in place of
`aura-<scope>-shell`:

```bash
docker exec aura-<scope>-shell aura setup-code
```

To find the shell container's name later:

```bash
docker ps --filter label=aura.kind=shell --format '{{.Names}}'
```

Open the desktop, enter the code (it works once and expires after 10
minutes), and create the owner account. The *Welcome to AuraOS* checklist
takes it from there.

Other options: `--developer` installs the Developer layout (a git checkout,
for working on AuraOS itself), `--config <file>` installs behind a proxy,
with a corporate CA or internal mirrors, and `--proot` enables the PRoot
runtime. `sh install.sh --help` lists every option.

**Reaching it.** For access from other devices, put an HTTPS reverse proxy
with your own domain in front of AuraOS, or use the host's nip.io address on
a trusted local network. Don't expose port 3000 directly to the internet.
See [Installation](https://docs.aura.lakner.io/docs/installation) and
[Reaching AuraOS](https://docs.aura.lakner.io/docs/reaching-auraos).

## What you can build with AuraOS

AuraOS provides a common foundation for building, composing and operating systems — from personal workspaces and specialized applications to organizational platforms and interconnected system environments.

- **Personal workspaces.** Bring applications, files, knowledge, services and AI assistants together in a unified, self-hosted environment.
- **Team and departmental workspaces.** Compose tools, knowledge bases, dashboards and specialized applications into dedicated environments for teams, departments or business units.
- **Cloud IDEs and developer platforms.** Build browser-based development environments with editors, terminals, development tools, isolated runtimes and coding agents. Develop, patch, package and distribute applications from within the system.
- **AI and agent platforms.** Bring AI agents, model servers, knowledge sources and tools together under a common identity, permission and approval model.
- **Operational and infrastructure environments.** Combine databases, monitoring, dashboards, automation services and operational tools under a common lifecycle and management model.
- **Domain-specific solutions.** Compose existing software and purpose-built applications into specialized systems for legal, engineering, research, IT operations, business administration or other domains.
- **Internal and enterprise platforms.** Build extensible internal tooling that fits existing infrastructure, private registries, network environments and organizational requirements. Adapt applications through patches rather than maintaining permanent forks.
- **Custom application platforms.** Build and distribute your own application ecosystem with manifests, private or public stores, shared capabilities, declared interfaces and a common system foundation.
- **Integrated software environments.** Bring existing containerized software into AuraOS without rewriting it. Wrap upstream images as applications or sidecars and connect them through declared interfaces while preserving their upstream lifecycle.
- **Organizational and multi-system landscapes.** Establish independent system environments for departments, customers, projects or network segments, each with its own administrative and operational boundaries. The long-term architecture extends this model towards authorized connections between independent AuraOS systems and heterogeneous infrastructure.

These are not separate AuraOS products. They are different ways to compose, extend and deploy the same underlying platform.

The [Roadmap](#roadmap) outlines how this foundation will evolve towards broader multi-user, multi-system and infrastructure integration.

### Is AuraOS a good fit?

AuraOS fits when you want several apps, services and agents to share one
identity, permission and approval model, to discover each other through
declared interfaces, and to be installed, updated and governed the same way.

It is also a sound place to start small. A single app on AuraOS already gets
its own sandbox, origin, data and lifecycle, and it can grow into a larger
system later without being rebuilt: you add apps, sidecars, interfaces and
agents next to it. A plain container orchestrator or a standalone agent
framework is the simpler choice when you need only scheduling or only an
agent loop, and no shared identity, permissions or composition.

## Capabilities

### Apps, services and agents

Every app has a manifest (`app.manifest.json`) and a reverse-domain id. Its
shape is an `activity` (a window), an `activity-bg` (a window that keeps
running) or a `service` (headless). An agent is not a special case: it is an
app or a capability with an identity, grants and approvals like any other.

They all follow one lifecycle:

1. **Discover** an app in the store, or scaffold one with `aura dev new`.
2. **Install** it into a scope. The owner approves the exact request.
3. **Set it up** with an operating profile, if the app declares one.
4. **Start** it. The kernel checks its runtime, grants and requirements, and
   refuses with a named reason instead of guessing.
5. **Run and observe** it with `aura ps`, logs and the Process Manager.
6. **Update, patch or roll back** it.
7. **Stop or remove** it.

### Setup and operating profiles

An app can declare operating profiles: everything it needs to run in a given
mode, such as runtime capabilities, sidecars, configuration, secrets and its
home environment. The Aura-owned setup framework resolves the profile, the
owner's configuration and the system policy into one effective configuration,
from a wizard in the app's window, the CLI or the API. A profile can request
permissions but never grant them. Simple apps need none of this.

### Interfaces and MCP

- **The Interface Registry** is the system's phone book. Apps declare what
  they *provide* and *consume*: REST/HTTP, MCP, WebSocket, events and KV. It
  is readable over HTTP, with `aura get iface`, and as an MCP server itself.
- **Direct interfaces.** For ordinary interfaces, consumers look up the
  address and connect directly. AuraOS stays out of the data path.
- **Governed MCP.** An app can mark an MCP interface `access: grant`. Another
  app then reaches it only through the shell's relay, with an interface grant
  the owner approved with their password: the ticked tools, an expiry, revocable, and every call
  checked and audited. A forwarding app gets only the intersection of its
  caller's grant and its own.
- **Built-in MCP servers** cover the docs, the registry, the Aura Shell, the
  Webviewer and granted Terminal and Console tools. Any app can add its own.

### Capabilities and Context

- **Capabilities** are shared CLI tools (`git`, `node`, an agent CLI, and so
  on), installed once and granted per app. Grants take effect live.
- **Aura Context** holds environment variables and secrets. An app gets a key
  only when it declares it and the owner grants it. Secrets stay in the vault:
  an app gets a handle, and a value only after fresh approval.

### Runtimes and providers

AuraOS owns the contracts, and runtime providers own the implementation. Each
runtime declares its version, settings, health and capabilities, and an app
runs only on a runtime that has every capability it needs. Nothing silently
falls back to another runtime.

This release ships Docker as the reference provider:

- **`container`** (the default): one Docker container per app, with its own
  namespaces and resource limits.
- **`proot`** (off unless the host is installed with `--proot`): a lighter
  filesystem sandbox inside the shell container. It is not a security
  boundary and is meant for trusted, lightweight apps.

Further providers and heterogeneous infrastructure come next, behind the same
contracts (see [Roadmap](#roadmap)).

### Headless and presentation

The kernel is built to work without a presentation layer: services run
headless, and apps with a UI present themselves through windows. The
`desktop` composition adds the Web Shell: launcher, dock, windows,
workspaces, notifications and approval dialogs. In this Alpha, AuraOS is
administered from that desktop and its CLI. Production headless installations
are on the [Roadmap](#roadmap).

### Extensibility

- **Develop in place.** `aura dev new` scaffolds an app, `aura jump` opens a
  shell in its real environment, and `aura mount` attaches another app's files
  live.
- **Patches, not forks.** App patches keep your changes to an app as a
  versioned series that survives app updates and is marked "needs repair"
  when it no longer applies. Activating one is an approved, bound request.
  System patches change AuraOS itself the same way.
- **Store.** **Nexus** installs, updates and publishes apps from Git, OCI
  registries, the [official catalogue](https://github.com/lacky95/auraos-store)
  or a local path. Browse it at [nexus.aura.lakner.io](https://nexus.aura.lakner.io).
  Private, password-protected stores let you ship to your own customers.

## Security model

- **Identity.** Sign-in is always required. The owner account is created with
  a one-time setup code that only the host can produce. Every app instance
  has its own credential, and a network address alone never makes a caller
  the owner.
- **Owner approvals.** Installs, privileged grants, secret reads, root
  execution and patch activations open AuraOS's own approval dialog. Each
  approval is bound to the exact request, used once, and expires.
- **Per-app origins.** Every app window loads on its own host name, its App
  Host, so apps can't read each other's pages or cookies, and a page reaches
  AuraOS only through its own gateway.
- **Deny by default.** Apps get only the permissions, capabilities, Context
  keys and interface grants they declare *and* the owner grants. A request is
  never a grant. Apps get their own App Home, and your Private Home stays
  yours.
- **Fail closed.** When AuraOS cannot decide (a runtime is missing, a check
  fails, a setup is incomplete), it refuses with a structured reason and the
  fix. It never runs an app with weaker isolation than it asked for.
- **Signed releases.** The installer verifies a release's Ed25519 signature
  before anything from it runs, and shows the fingerprint of every key it
  trusts.

**Privileged host exceptions.** A few components hold the host's Docker
socket by design, which makes them equivalent to root on the host: the shell
(the kernel), the session broker that starts Terminal and jump sessions, and
the release builder, updater and release control used for install, update and
recovery. Apps, sidecars and ordinary Terminal sessions never get the socket.
A privileged sidecar exists only with the owner's approval, and an
`aura master` session holds the socket only with the owner's fresh approval
and only while it lasts. On SELinux hosts, the socket holders run unlabelled while app
containers keep their own labels. Moving the kernel off the socket is planned
work.

## Alpha maturity & known limitations

The Alpha is a single-owner system. These are its current boundaries:

- **One owner, one system.** Member accounts can only be provisioned on the
  host and have only the grants given to them. Roles, groups, shared
  instances, quotas and single sign-on are not available. Callers from
  another AuraOS are refused.
- **Agents in your System Terminal act as you.** Scoped agent identities are
  planned.
- **Updates and rollback.** In-place release switching, rollback and host
  recovery are included but not yet validated end to end. To move to a newer
  release, install it fresh with `install.sh`, and keep a copy of the data
  volume before any switch. System patches are validated, approved and built,
  but not yet activated.
- **The app network is shared.** App and sidecar containers can reach each
  other's servers directly on the internal network, without the shell's
  checks. An app's own HTTP API must authenticate its callers; governed MCP
  interfaces do this through the relay claim.
- **Not every rule refuses yet.** Route enforcement is on by default for new
  installations. A permission outside the enforced set is still granted with
  a warning, and an interface's `permission` field is advisory.
- **Governed interfaces cover MCP only.** REST and WebSocket interfaces have
  no interface grants yet, and the egress permissions `network.internet` and
  `network.local` are declarations, not enforced policy.
- **PRoot shares the shell's kernel and namespaces.** Run untrusted apps on
  the container runtime. `aura jump`, closed installs and cross-app mounts are
  refused on PRoot.
- **Supported hosts.** Linux with rootful Docker Engine. Podman, rootless
  Docker and Docker Desktop on macOS or Windows are not validated.

Details are in the [documentation](https://docs.aura.lakner.io).

## Roadmap

Planned next, and **not part of this release**:

- **Multi-user and SSO.** Members, roles, groups, approval routing, shared
  instances, quotas and optional OIDC sign-in.
- **Production headless.** Headless installations administered entirely
  through the CLI and API, including remotely.
- **Multi-system connections.** Paired, revocable connections between
  independent AuraOS systems, with access to authorized remote apps.
- **Heterogeneous infrastructure.** More runtime and resource providers
  behind the existing contracts, so apps can run across different
  infrastructure.
- **Runtime security boundary.** The kernel no longer holding the Docker
  socket, and per-app network isolation.
- **Infrastructure integration.** Enforced egress policies, per-app and
  per-user mTLS, and vault-backed infrastructure credentials.
- **Central interface authorization** across MCP, REST and WebSocket, plus a
  full agent CLI.
- **App-provided system services.** Apps that extend or replace the registry,
  events and the scheduler.

## For agents

If you are an AI agent working with or on AuraOS:

- `aura --help` and `aura <command> --help` are the source of truth. `aura
  info` shows your identity, home and tools.
- `aura get apps`, `aura ps`, `aura get caps` and `aura get iface` show what
  this installation actually has. Discover it, don't assume it.
- The docs are an MCP server (`list_docs`, `search_docs`, `get_doc`), listed
  in the Interface Registry.
- Privileged actions wait for the owner. A refusal names its reason and, where
  there is one, the way forward.
- [AGENTS.md](AGENTS.md) describes the architecture and how to work on this
  codebase.

## Get involved

Install it, build an app, wrap a service you already run, or connect your
agent through MCP. Tell us what works and what doesn't, and help shape what
comes next.

- **Docs:** [docs.aura.lakner.io](https://docs.aura.lakner.io), also built in
  as the Aura Docs app and readable by agents over MCP.
- **Community:** [Discord](https://discord.gg/TgapbYAZXW).
- **Code:** issues and pull requests on this repository.
  [AGENTS.md](AGENTS.md) explains the architecture and its principles.

## Repo layout

```
packages/core       Application Kernel: app manager, runtimes (ARI), Interface
                    Registry, Context, Nexus, permissions, scopes, releases
packages/shell      server layer and Web Shell: every /api route, App Hosts
packages/app-sdk    OsClient, lifecycle handlers, runtime adapters
packages/aura-cli   the `aura` CLI (host and inside every sandbox)
packages/ui         shared UI components (@aura/ui)
packages/kv-store   key-value store (Valkey)
apps/               system and reference apps
install.sh          the installer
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
