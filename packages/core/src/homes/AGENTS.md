# core/src/homes (Resource)

**Responsibility:** the kernel Home Resolver: which directory every process sees as its home and at which path. `application`/`sidecar`: the installation's App Home (`aura/apphomes/<installationId>/global`, or `users/<userId>` for `environmentScope: user`), never a Private Home. `user-environment` (the System Terminal, and an app whose effective home environment is `private` by the user's `home.private` grant): the user's Private Home (`aura/home/<userId>`), as that user. `jump`: `private` (default), `app` (the App Home, as the app's identity) or `ephemeral` (tmpfs). Also the owner's explicit App Home operations (import, delete) and the read-only home plan and import report.

## Public contract
`types.ts` (contract): `ResolvedHome` (`logicalPath`, the source subpath, owner uid:gid, mode), the execution contexts, `GENERIC_HOME_ENTRIES` (the only home paths distribution code may name). `index.ts`: `kernelHomeResolver`, `homeRequirements`, `installationAppHomes`. A runtime mounts the `ResolvedHome` it is handed and never computes a home path itself (ARI §2.2, §9.4).

## Allowed dependencies
`identity` (the uid:gid a home belongs to), catalog manifests, the app.jump grant port, Foundation. The resolver runs at every spawn and session; it does no I/O beyond creating a missing home (fd-based, as its owner, 0700, never pre-created as root).

## State it owns
The home directories under the data volume (`aura/home/<userId>`, `aura/apphomes/<installationId>/…`). Fails closed: a home path that is unsafe (a link anywhere on it, outside the homes roots, changed while it was created; walked fd by fd with `O_NOFOLLOW`) refuses with `home-unsafe` (`HomeDeniedError`); it never falls back to a shared or root home.

## Rules
`home-via-resolver` (dep-check, D96 P4): kernel and shell code reach a home only through this module (and `scopes/home.ts`): no `aura/home` path, `homedir()`, `$HOME` or `/home/aura` of their own. `product-home-path` (D96 P3): no path inside a home other than `GENERIC_HOME_ENTRIES`; a tool's dot-dir belongs to that tool. The import markers are data (`os/home-import/markers.json`), hints only: all Private Home content is personal.

## Tests
`core/test/contracts/homes.contract.test.mjs` (fake identity and app.jump ports, a fake chown, a temp data dir) with `contracts/homes/suite.mjs`. e2e: `diagnose/home-layout`, `diagnose/private-home-exposure`, `hardening/phase5/fresh-install-home`, `hardening/phase8/release-check-1`.

## Decisions
D65, D67, D69, D72, D74, D79, D84, D107 (S2/S3), D116 (`/home/<username>` in personal environments), Q15 (App Homes start empty).
