# core/src/capabilities (System Management)

**Responsibility:** the capability registry (SF-2): what `aura cap install <tool>` installs, as data the master executes, never as shell (`definition.ts`: sources builtin, apt, npm, structured steps); the owner-added definitions (`CapabilityRegistryStore.ts`); the effective registry file containers read (`registryOverlay.ts`); verified apt argv (`apt.ts`, D94 G8); the `tools[]` allowlist and its markers (`tool-allowlist.ts`, a leaf of pure functions); the canonical permission definition registry (`permissionDefinitions.ts`, a contract leaf, D129: every permission's id, family and class; it defines, never grants; manifest validation, `PermissionManager`, `GrantStore`/`privileged.ts`, `appAccess` and the docs generator derive from it). **Not here:** grants to apps (`auth`), provisioning into an instance (Execution).

## Public contract
`index.ts`: definitions, `parseCapabilityDefinition`, `capabilityDigest`, the store, `aptInstallArgv`/`aptUpdateArgv`, the permission registry. Leaves: `tool-allowlist.ts` (imported directly by runners, sidecars, the app contract), `permissionDefinitions.ts`.

## State it owns
`user:capabilities:registry` (one record, MAC-sealed with an identity subkey; each entry bound to the digest the owner approved; compare-and-set writes). The file `/data/aura/overlay/capabilities.yaml`, generated from the release's `.aura/capabilities.yaml` (read-only) plus the owner's entries, rewritten in place.

## Invariants
A client names a capability, never sends a definition. A definition comes only from the release registry or an owner-approved, digest-bound entry; a tampered record or a changed definition is not used. An owner entry never shadows a release entry. apt runs with signature checks forced on. No product name in code: aliases and product data live in the registry data (D96).

## Events
None.

## Tests
`capability-definition`, `permission-registry`, `tool-allowlist-enforced`, `tool-packages`, `tool-libs`, `tool-sidecars`, `sidecar-tools`.

## Decisions
SF-2, D94, D96, D129 (one registry; see `CAPABILITIES.md`).
