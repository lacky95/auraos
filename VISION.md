# AuraOS

> **Complex Systems. Clear Foundations.**
> **An Open, Composable System Platform.**

An extensible foundation for humans, applications, and AI agents across
heterogeneous infrastructure. *Simple by default. Extensible by design.*

Tools, services and agents run sandboxed as apps, install from a store, and
compose through declared interfaces, under one identity, permission and
approval model that stays visible and in the owner's control.

## What we're building

A foundation for building, composing and operating systems, not just a web
desktop, a dashboard or an agent framework. Classic software, AI tools and
autonomous agents share one model: an application kernel that owns identity,
lifecycle, permissions and approvals; runtimes behind a contract (ARI) so the
kernel doesn't depend on one execution technology; and presentations, such as
the browser desktop, that are clients of the kernel rather than the system
itself. You stack any tool unchanged, give it scoped capabilities, and let
humans and agents work on the same objects through the same contracts.

## Principles

- **Registry, not bus.** The OS is DNS and a service catalog — it connects
  things, then gets out of the data path.
- **Extend to fit, never change the base.** Any tool becomes an app through a
  thin adapter; upgrades are `docker pull`, not forks.
- **Sandbox everything.** Isolation and scoped capabilities are the default.
- **Legibility over gloss.** The UI exists to make the system understandable —
  show the machine, don't hide it.
- **Depth first.** Real apps harden the OS; breadth waits for a real need.
- **Human in the loop.** Agents do the work; humans keep the leash — at build
  time and at run time.

## Where we are

**Alpha in progress.** The first Alpha is a release candidate under
validation and has not been released; `main` is a pre-Alpha development
snapshot (see the README for the known limitations).

**Real today:** sandboxed apps and an app store, owner sign-in with grants and
approvals, three-tier scopes, capabilities, a shared Context (env vars,
secrets, volumes), the Interface Registry (REST, MCP, WebSocket, events, KV),
and two runtimes behind ARI (`container` on the Docker reference setup, and
`proot`) on one host.

**Roadmap, not part of the Alpha:** multi-user and SSO, production headless,
multi-system connections, more runtime and infrastructure providers across
heterogeneous infrastructure, enforceable egress policies, and app-provided
system services.
