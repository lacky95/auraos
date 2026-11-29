# core/src/builds (System Management)

**Responsibility:** app builds and toolchains: `buildApp`, `provisionApp`, `refreshSdk`, the toolchain mirror, instance tools, serve state. Files that move here: `appBuild.ts`, `BaseImage.ts` (its `globalThis` pin removed), `tool-provision.ts`, `tool-libs.ts`, `provisioning.ts`, `sidecar-tools.ts`. Status: Stage 0 contract only; stream D4.

## Public contract
`types.ts`: `BuildService` (the eight AppManager members), `BuildResult`, `ProvisionResult`, `BuildPorts`, `BUILD_ERROR_CODES`. `index.ts`: `CreateBuildService`.

## Allowed dependencies
Ports: the ARI `build` group (`builder(limits)`, refused without every D106 limit), catalog manifests, lifecycle lookups (running instances for tools), config paths.

## State it owns
Build fingerprints (`dist/.aura-build`), the toolchain mirror dir, the base-image state.

## Events
`app:build`.

## Tests
`app-build`, `base-image`, `provisioning`, `tool-libs`, `sidecar-tools` suites (move along); `core/test/contracts/builds/`.

## Decisions
D97; D106 (build limits, build isolation).
