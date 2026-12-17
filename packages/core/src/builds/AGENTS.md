# core/src/builds (System Management)

**Responsibility:** app builds and toolchains: `buildApp`, `provisionApp`, `prepareStagedTree`, `refreshSdk`, the toolchain mirror (`syncToolchainMirror`, the boot `healToolchainShims`), instance tools, serve state. Moved here from `app-manager/` by stream D4 (verbatim): `BuildService.ts` (the AppManager region), `appBuild.ts`, `BaseImage.ts` (its `globalThis` pin removed: `bootSystem()` holds the one instance, `SystemHandle.baseImage`; the policy only: the engine's image ops are handed in, `runtimes/container/imageOps.ts`, C15), `tool-provision.ts`, `tool-libs.ts`, `tool-packages.ts`, `provisioning.ts`, `sidecar-tools.ts`, `nodeRequirement.ts`.

## Public contract
`types.ts`: `BuildService` (the eight AppManager members), `StagedTreeValidation`, `BuildLifecycleSteps` (what the lifecycle calls at spawn and init), `BuildResult`, `ProvisionResult`, `BuildPorts` (`BuildLifecyclePort`, `BuildCatalogPort`), `BUILD_ERROR_CODES`. `index.ts`: `createBuildService`, `runtimeBuilder` (the `builder` port), and the helpers other modules use (serve state, tool paths, provisioning shells, `BaseImage`). Other modules import `index.ts` only (rule `core-deep-import`). AppManager keeps one delegation per public member.

## Allowed dependencies
Ports: the ARI `build` group (`builder(limits)`, refused without every D106 limit), catalog manifests, lifecycle lookups (running instances for tools, their runtime `tools` group, the OS sidecars' tools, the adoption state), config paths. Runtime imports of app-manager: none (types only), so app-manager -> builds is no cycle.

## State it owns
Build fingerprints (`dist/.aura-build`), the toolchain mirror dir, the base-image state (`<data>/aura/first-boot`).

## Security invariants
D106: every build and provisioning runs in the throwaway builder with every limit enforced (`runtimeBuilder` -> `requireLimits`); P5-3: dependencies are installed by the builder, never by the shell or the app; tool allowlists and lib staging (`tool-provision.ts`, `tool-libs.ts`) as before. L5: the build-isolation and tool-provision checks.

## Events
`app:build` (`dep-check:event-owners`).

## Tests
`app-build`, `base-image`, `provisioning`, `tool-libs`, `tool-packages`, `tool-sidecars`, `sidecar-tools`, `oci-infra` suites; `test/contracts/builds.contract.test.mjs` (`test/contracts/builds/suite.mjs`).

## Decisions
D97; D106 (build limits, build isolation).
