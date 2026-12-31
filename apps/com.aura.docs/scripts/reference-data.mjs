// The hand-written half of the generated reference pages (gen-reference.mjs). The code lists come from the
// sources; the words for each code come from here. The generator refuses a code without words, and words for
// a code the sources no longer have, so this file and the code cannot drift apart.
//
// Writing rules (MDX): placeholders and anything with < > { } go in backticks; keep each text one sentence or
// two. `who` is who can fix it: `developer` (the app's author: the manifest or the code), `owner` (a grant, an
// approval, a setting), `nobody` (by design: a boundary no grant opens).

/** Every `ErrorCategory` (core errors/contracts.ts): what a client may do about an error of it. */
export const CATEGORY_TEXT = {
  'unsupported-operation': 'This runtime or route does not do this at all. Use another call; retrying does not help.',
  'unsupported-feature': 'Something the app needs is not available here (a runtime capability, the setup engine). `missing` and `suggest` name it; the owner picks another runtime or the app does without.',
  'permission-denied': 'Refused by a permission check that has no more specific category.',
  'runtime-unavailable': 'The runtime the app runs on is not installed, disabled or cannot be decided. The owner fixes it in Settings → Runtimes or with `aura runtime`.',
  'instance-not-found': 'The instance is gone (stopped, restarted under a new id). Look it up again; instance ids are runtime handles.',
  'resource-exhausted': 'A limit was reached (memory, instances, a quota). Free something or raise the limit.',
  'restart-required': 'The change is stored but takes effect only after a restart: `aura restart app <app>`.',
  'recreate-required': 'The change needs the container to be recreated, not just restarted.',
  'provisioning-failed': 'AuraOS could not set the instance up (image, volumes, tools). The instance logs say why: `aura logs inst <id>`.',
  'enforcement-failed': 'A limit or isolation the app asked for could not be enforced, so the start was refused (never run weaker).',
  'operation-timeout': 'The operation did not finish in time. Retry; if it persists, look at the logs.',
  'operation-cancelled': 'The operation was cancelled (by its caller or a shutdown).',
  'conflict': 'The current state conflicts with the request (a duplicate, an open decision). Resolve the conflict, then retry.',
  'not-authenticated': 'No valid caller identity. A page calls through `osClient`; a server sends `Authorization: Bearer $AURA_INSTANCE_TOKEN`.',
  'missing-declaration': 'The calling app does not declare what it uses. Add it to `app.manifest.json` (the field is in `manifestField`).',
  'missing-permission': 'A permission is not held: the owner has not granted it, or the app the call acts on does not hold it (`holder`).',
  'needs-approval': 'The owner has to approve this exact request. The CLI and Settings ask for you; an app uses `osClient.approvals.request`.',
  'not-grantable': 'A boundary no grant opens (owner-only, own instance only, a system app). Do it another way.',
  'invalid-request': 'The request itself is wrong (a value, a field, a format). `details` says what.',
  'not-found': 'The thing named does not exist, or is not visible to this caller.',
  'unavailable': 'AuraOS could not decide or serve the request right now and fails closed. Retry; if it persists, the owner checks `aura status`.',
  'missing-input': 'A required input is absent; `missing[]` names each one and what it expects.',
  'invalid-input': 'An input is present but not acceptable; `missing[]` names it and `details` says why.',
  'needs-setup': 'The app is installed but not set up, or its setup is blocked: complete it in the setup window or with `aura app setup <app>`.',
};

/**
 * The refusing `AccessReason`s of the access layer (shell lib/access/types.ts; their texts are
 * refusalText.ts). The answer's `error` is `access-denied` (401 `unauthenticated`, or the outcome code below)
 * and `reason` is the key.
 */
export const ACCESS_REASON_TEXT = {
  'unclassified': { why: 'The route has no access rule, or (through the App Host gateway) it is not an OS API an app page can call.', fix: 'Use a call the SDK offers; a server-only API is called from your server with the instance token.', who: 'developer' },
  'unauthenticated': { why: 'No valid caller identity. It is one class on purpose: the answer never says which check failed.', fix: 'From a page, call through `osClient`; from your server, send `Authorization: Bearer $AURA_INSTANCE_TOKEN`; from a terminal, sign in or use the CLI; from a script outside AuraOS, send an API key (`aura apikey create`) where the route takes one.', who: 'developer' },
  'wrong-principal': { why: 'This kind of caller is not admitted: an owner-only action, or a route that accepts only some credentials (for example the instance token).', fix: 'An owner action is done by the owner (Settings, the System Terminal); otherwise call with the credential the message names.', who: 'nobody' },
  'wrong-target': { why: 'A caller may act only on its own instance, app or resources here.', fix: 'Use your own instance id (`$AURA_INSTANCE_ID`).', who: 'nobody' },
  'not-session-owner': { why: 'The instance is another user\'s session host; only its own user reaches it.', fix: 'Nothing to grant: use your own session.', who: 'nobody' },
  'missing-permission': { why: 'The caller does not declare the permission in `permissions[]`, or declares a privileged one the owner has not granted (`holder: owner-grant`).', fix: 'Add it to `permissions[]` in `app.manifest.json`; a privileged permission also needs the owner\'s grant. See the [permissions reference](/docs/reference/permissions).', who: 'developer' },
  'missing-target-permission': { why: 'The app the call acts on (the mount or port target) has to hold the permission, and does not.', fix: 'The owner adds it to that app: `aura grant perms <app> <permission>`. A system app\'s permissions ship with AuraOS and cannot be changed.', who: 'owner' },
  'rule-denied': { why: 'The route is closed to every caller.', fix: 'None: by design.', who: 'nobody' },
  'ambiguous-rule': { why: 'The request matches several access rules and only its body could tell them apart.', fix: 'Send the documented body shape for the call (a JSON body with the fields the API names).', who: 'developer' },
  'foreign-system': { why: 'The caller belongs to another Aura (another `systemId`). It has no authority here; system connections come with the beta.', fix: 'None in the alpha.', who: 'nobody' },
  'approval-required': { why: 'The request needs the owner\'s approval.', fix: 'Ask with `POST /api/approvals` for this action, then send the same request again with `X-Aura-Approval: <approval id>` (the CLI and Settings do it for you; an app uses `osClient.approvals.request`).', who: 'owner' },
  'fresh-auth-required': { why: 'The change needs the owner\'s fresh approval (the password, now).', fix: 'As for `approval-required`; the owner approves in the desktop.', who: 'owner' },
  'https-required': { why: 'Signing in over plain HTTP is refused on a public deployment.', fix: 'Open AuraOS over HTTPS.', who: 'owner' },
  'operator-required': { why: 'Over plain HTTP this approval is the host operator\'s (security option `fresh-auth-require-https`).', fix: 'Open AuraOS over HTTPS, or approve on the host: `aura approve <approval id>`.', who: 'owner' },
  'not-delegable': { why: 'The caller is an app acting through another app\'s interface grant (D112), and this operation is not one such a call may reach: the answer never says which check failed.', fix: 'Call it as your own app, with your own declared permissions; a grant reaches only the provider\'s granted interface.', who: 'nobody' },
  'policy-error': { why:'AuraOS could not decide the request, so it refused it (fails closed).', fix: 'Retry; if it persists, the owner checks `aura status` and the shell log.', who: 'owner' },
};

/** The `error` codes of the access layer's answers (refusalText.ts `refusalBody`). */
export const ACCESS_CODE_TEXT = {
  'access-denied': { status: 403, why: 'Refused by the access policy; `reason` says why ([by reason](#by-reason) below).', fix: 'Follow `hint`; the reason\'s section has the details.' },
  'unauthenticated': { status: 401, why: 'No valid caller identity (`reason: unauthenticated`).', fix: 'See [`unauthenticated`](#unauthenticated) below.' },
  'needs-approval': { status: 403, why: 'The owner has to approve this request first.', fix: 'Ask for the approval, then send the same request with the approval id.' },
  'needs-fresh-auth': { status: 403, why: 'The owner has to approve this request with a fresh sign-in.', fix: 'As for `needs-approval`; the owner confirms with the password.' },
  'needs-https': { status: 403, why: 'The step is refused over plain HTTP.', fix: 'Open AuraOS over HTTPS.' },
  'needs-operator': { status: 403, why: 'Over plain HTTP the approval is the host operator\'s.', fix: 'HTTPS, or `aura approve <approval id>` on the host.' },
};

/** Every runtime refusal code (core runtimes/types.ts `CATEGORY_OF_CODE`). */
export const RUNTIME_CODE_TEXT = {
  'capability-missing': { why: 'The app needs a runtime capability (sidecars, mounts, read-only binds, user namespaces, …) its runtime does not have. Nothing is downgraded and no other runtime is picked.', fix: 'The owner moves the app to a runtime that has it (`suggest` names candidates): Settings → Runtimes, or `aura runtime override set <app> <runtime>`.' },
  'feature-unsupported': { why: 'The runtime does not support a feature the request needs.', fix: 'Use another runtime, or do without the feature (`missing` names it).' },
  'runtime-not-installed': { why: 'The runtime the app names (or the default) is not installed.', fix: 'Install it, or set another runtime for the app: `aura runtime ls`.' },
  'runtime-disabled': { why: 'The runtime is installed but disabled.', fix: 'The owner enables it in Settings → Runtimes, or sets another runtime for the app.' },
  'runtime-unreachable': { why: 'The runtime is installed but its engine could not be read (for example the Docker daemon failed); the operation is refused instead of guessing.', fix: 'Retry when the runtime is healthy: `aura status`, `aura runtime ls`.' },
  'runtime-unresolved': { why: 'The Runtime Settings or the installation record could not be read, so the runtime cannot be decided (fails closed).', fix: 'Retry; the owner checks `aura runtime ls` and the shell log.' },
  'runtime-decision-needed': { why: 'The runtime migration left an open decision for this app; it waits for the owner and does not start.', fix: '`aura runtime migrate --report`, then `--adopt-default <app>` or `--keep <app> proot`.' },
  'ari-unsupported': { why: 'A runtime module needs a newer Aura Runtime Interface than this AuraOS implements.', fix: 'Update AuraOS, or install a runtime module built for this ARI.' },
  'invalid-runtime-id': { why: 'The runtime id is not valid (lowercase letters, digits and dashes).', fix: 'Fix `sandbox` in the manifest, or the id you passed.' },
  'invalid-descriptor': { why: 'A runtime module\'s descriptor is invalid.', fix: 'Fix the runtime module.' },
  'runtime-duplicate': { why: 'Two runtime modules claim the same id.', fix: 'Remove one of them.' },
  'instance-not-found': { why: 'The runtime has no such workload.', fix: 'Look the instance up again (`aura ps`).' },
  'provisioning-failed': { why: 'The runtime could not create the workload (image, volumes, network).', fix: '`aura logs inst <id>` and the shell log say why.' },
  'enforcement-failed': { why: 'A declared limit or isolation could not be enforced, so the start was refused instead of running weaker.', fix: 'Use a runtime that enforces it, or drop the limit.' },
  'restart-required': { why: 'The change is recorded and applies at the next start.', fix: '`aura restart app <app>`.' },
  'operation-timeout': { why: 'The runtime did not answer in time.', fix: 'Retry; look at `aura runtime show <id>` health checks.' },
  'runtime-ownership-foreign': { why: 'A runtime resource the operation needs belongs to another Aura installation (D121); it is never modified or removed.', fix: '`aura runtime ownership` names it; resolve it on that installation, or adopt it after it is released: `aura runtime adopt --preview <ref>`.' },
  'runtime-ownership-ambiguous': { why: 'A runtime resource the operation needs has missing or inconsistent ownership metadata (D121); it is never touched automatically.', fix: '`aura runtime ownership` shows the evidence; claim it with `aura runtime adopt --preview <ref>` (owner approval) or remove it outside Aura.' },
  'runtime-ownership-collision': { why: 'The physical name this installation would use is taken by a resource of another (or no verifiable) installation (D121).', fix: '`aura runtime ownership` lists the collision; remove or adopt the holder, or reidentify one of the installations.' },
  'runtime-duplicate-identity': { why: 'Another Aura with the same systemId runs on this runtime infrastructure (a copy that was not reidentified). The runtime is unavailable; running workloads keep running (D121 D-7).', fix: 'On the COPY: `aura system reidentify`, then restart it.' },
  'runtime-reidentify-would-orphan': { why: 'Runtime resources of the current systemId exist on this infrastructure; reidentifying would orphan them (D121 D-8).', fix: '`aura system reidentify --preview` lists them. Reidentify the copy instead, or pass `--orphan-runtime` with owner authentication.' },
  'runtime-adopt-active-owner': { why: 'The resource belongs to another Aura installation that is still active (D121 D-6).', fix: 'Release it on that installation, or decommission it, before adopting.' },
  'runtime-scope-mismatch': { why: 'The deployment declares a physical scope (shared network, shell container name or label, data volume) other than the one derived from this installation\'s systemId: a copy whose deployment was not redeclared after `aura system reidentify`. The runtime is unavailable; running workloads keep running.', fix: 'On the COPY: redeclare its deployment from system.json, then start it again: Normal `AURA_APP_DATA_VOLUME=<data volume> release-ctl.sh env --redeclare --confirm redeclare`, Developer `os/install/identity-env.sh --redeclare-from --volume <data volume>` in its own checkout. The message names both scopes and each failed witness; never redeclare the original installation.' },
  'runtime-master-unresolved': { why: 'No single running master (shell container) verifies for this systemId by its ownership labels (D121 OQ-7); a name is never used.', fix: 'Check the installation runs; on a daemon with several installations pass `--system-id <id>`; `aura runtime ownership` lists what verifies.' },
};

/** Every setup code (core setup/contracts.ts `SETUP_ERROR_CODES`, D108). */
export const SETUP_CODE_TEXT = {
  'setup-required': { why: 'The app declares `setup` and has not been set up on this installation; it does not start unconfigured.', fix: 'Complete the setup: the setup window, or `aura app setup <app>`.' },
  'setup-blocked': { why: 'A requirement of the current setup is no longer met (a revoked grant, a missing secret); the app is blocked.', fix: '`aura app config get <app>` shows what is missing; fix it, then `aura app setup <app> --resume`.' },
  'setup-failed': { why: 'The last setup run failed (init or readiness).', fix: 'Run the setup again; `--resume` continues where it stopped.' },
  'repair-required': { why: 'The stored setup no longer fits the app (after an update or a changed policy).', fix: 'Run the setup again to repair it.' },
  'config-invalid': { why: 'A value does not fit its field (type, range, `when` condition).', fix: 'Fix the value named in `manifestField` / `details`.' },
  'requirement-unsupported': { why: 'This AuraOS cannot provide a requirement of the chosen profile.', fix: 'Choose another profile (`aura app profile ls <app>` says why each is unavailable).' },
  'requirement-unauthorized': { why: 'A requirement needs a grant the caller does not hold (for example `home.private`).', fix: 'The owner (or the user, for their own home) grants it during setup.' },
  'policy-refused': { why: 'A policy of this installation refuses the request; no grant opens it.', fix: 'Choose another profile or value.' },
  'profile-required': { why: 'The app has profiles and none is chosen. A setup request that names none is refused with category `missing-input` (nothing is picked for the caller).', fix: '`aura app setup <app> --profile <id>`.' },
  'profile-unavailable': { why: 'The profile exists but cannot run here.', fix: 'Choose another profile.' },
  'unknown-profile': { why: 'No profile with that id.', fix: '`aura app profile ls <app>`.' },
  'hook-failed': { why: 'The app\'s own setup hook (`onSetup`, `onValidate`, `onMigrateConfig`) failed.', fix: 'The app logs say why; fix the input or the app, then resume.' },
  'approval-denied': { why: 'The owner denied the setup\'s approval.', fix: 'Ask again with changed values, or leave it.' },
};

/**
 * Codes outside the tables above (the App Host gateway's boundary codes are generated whole from its own
 * table, app-gateway.mjs `BOUNDARY_TEXT`) that apps and the CLI meet often. Each names the source file that answers
 * it; the generator checks the code is still spelled there.
 */
export const OTHER_CODES = [
  { code: 'contract-unsupported', source: 'packages/core/src/contract/types.ts', status: 422, why: 'The app is built for a newer Aura contract major than this AuraOS implements. Install, update and patch activation answer 422; an app already on disk is listed `incompatible` and never started.', fix: 'Update AuraOS, or install a version built for this contract ([the app contract](/docs/app-contract#the-version)).', who: 'developer' },
  { code: 'setup-unsupported', source: 'packages/core/src/contract/types.ts', status: 422, why: 'The app declares `setup` or `profiles` and this AuraOS has no setup engine, so it refuses the app rather than run it unconfigured (`manifestField` names the key).', fix: 'Update AuraOS, or use a version of the app without the key.', who: 'developer' },
  { code: 'context-undeclared', source: 'packages/shell/src/lib/appContract.ts', status: 403, why: 'The app read a Context key it does not declare in `context[]`.', fix: 'Declare the key in `context[]`.', who: 'developer' },
  { code: 'context-not-granted', source: 'packages/shell/src/lib/appContract.ts', status: 403, why: 'The key is declared, but the owner has not granted it to the app.', fix: 'The owner grants it with the install approval, or `aura admin grant <app> context.read:<KEY>`.', who: 'owner' },
  { code: 'gateway-denied', source: 'packages/shell/src/lib/access/gatewayCaller.ts', status: 403, why: 'A call through the App Host gateway (`/_aura/os/`) was refused; `reason` and the facts say why, as for `access-denied`.', fix: 'Follow `hint`.', who: 'developer' },
  { code: 'gateway-identity-invalid', source: 'packages/shell/src/lib/access/gatewayCaller.ts', status: 401, why: 'The gateway could not verify which app and instance the page belongs to.', fix: 'Reload the window; call only through `osClient` from the app\'s own App Host.', who: 'developer' },
  { code: 'gateway-body-too-large', source: 'packages/shell/src/lib/access/gatewayCaller.ts', status: 413, why: 'The request body through the gateway is larger than it accepts.', fix: 'Send less, or upload from your server.', who: 'developer' },
  { code: 'access-unavailable', source: 'packages/shell/src/middleware.ts', status: 503, why: 'AuraOS could not check the request and fails closed.', fix: 'Retry; if it persists, the owner checks `aura status`.', who: 'owner' },
  { code: 'body-too-large', source: 'packages/shell/src/lib/access/enforce.ts', status: 413, why: 'The request body is larger than the route accepts.', fix: 'Send less.', who: 'developer' },
  { code: 'rate-limited', source: 'packages/core/src/approvals/types.ts', status: 429, why: 'Too many requests of this kind in a short time (approvals, sign-ins).', fix: 'Wait and retry.', who: 'developer' },
  { code: 'source-closed', source: 'packages/core/src/errors/auraError.ts', status: 409, why: 'The app is a closed install: its source is read-only.', fix: 'Patch it (`aura dev patch start <app>`), or the owner opens it (`aura dev open <app>`).', who: 'owner' },
  { code: 'unknown-capability', source: 'packages/shell/src/lib/capabilities.ts', status: 404, why: 'The tool is not in the capability registry.', fix: '`aura cap ls` lists the known tools.', who: 'developer' },
  { code: 'service-has-no-ui', source: 'packages/shell/src/pages/api/proxy/[id]/[...path].ts', status: 403, why: 'A service app is reachable through the machine proxy only on `/api/*` and `/_aura_*`.', fix: 'Call an API path, or set `proxy.exposeAllPaths` for a protocol surface the service really serves.', who: 'developer' },
  { code: 'not-approved', source: 'packages/aura-cli/src/lib/client.ts', status: null, why: 'CLI: the owner denied the approval, it expired, or none was offered here.', fix: 'Run the command again, or ask the owner.', who: 'owner' },
  { code: 'cli-error', source: 'packages/aura-cli/src/lib/client.ts', status: null, why: 'CLI: a failure that is not an AuraOS answer (the shell is not reachable, a local error); `message` says what.', fix: 'Read `message`; `aura status` checks the shell.', who: 'developer' },
];

/** More about a command than its one-line help says: command path (without `aura`) → a paragraph under it in reference/cli.mdx. */
export const CLI_NOTES = {
  'admin apps privileges': 'It warns about each running instance that doesn\'t run as it should now. An app that runs with your Private Home, by a `home.private` grant that still counts, is expected to run as you; every other `app` installation as its app identity. If that can\'t be determined (a revoked grant, a setup that isn\'t ready), the instance is listed too. It advises a restart only where that would help, and otherwise says what is missing. An instance that is still being created, or whose start failed before it got a uid, is shown as not judged, with its state. With `-o json`, `mismatched` and `notJudged` list the instances, and each entry of `instances` has its `state`, `expectedUid` (null when no uid is right) and `expectedReason`; a mismatched one also has `restartHelps` and, where known, `missing`.',
};

/** Every CLI exit code (aura-cli: lib/client.ts `EXIT`, lib/invocation.ts, lib/approval.ts, commands/app-setup.ts). */
export const EXIT_TEXT = {
  'EXIT.error': 'Any other failure (also commander\'s own argument errors).',
  'EXIT.refused': 'Refused: the shell answered 401 or 403 (not signed in, or not allowed).',
  'EXIT.notFound': 'Not found: the shell answered 404.',
  'EXIT.notApproved': 'The owner\'s approval was not given (denied, expired, or not offered here).',
  'EXIT_USAGE': 'A usage error of the reserved `--agent` flag; nothing ran.',
  'EXIT_ON_HOLD': 'A non-interactive caller whose request the owner put on hold (`EX_TEMPFAIL`); it prints the request id.',
  'EXIT_NEEDS_SETUP': '`aura app setup|config|profile`: the app needs setup or is blocked (`needs-setup`).',
  'EXIT_INVALID_INPUT': '`aura app setup|config|profile`: invalid values, an unknown profile or field (`invalid-request`).',
};

/** Words for a permission beyond its source comment (the comment is the main text when it exists). */
export const PERMISSION_NOTES = {
  'storage.read': 'Read your app\'s values with `osClient.storage` (per user by default, `.shared` for all users).',
  'storage.write': 'Write your app\'s values with `osClient.storage`.',
  'network.internet': 'Declares that the app reaches the internet. Informational in the alpha: not enforced.',
  'network.local': 'Declares that the app reaches the local network. Informational in the alpha: not enforced.',
  'system.clipboard': 'Clipboard access through the OS. Auto-granted in the alpha.',
  'system.theme.broadcast': 'Broadcast theme changes to the OS. Auto-granted in the alpha.',
  'ipc.broadcast': 'Broadcast on the OS event bus. Auto-granted in the alpha.',
};

/** The grant families of core auth/GrantStore.ts (every `export const *_PERMISSION_RE`), by their names as people write them. */
export const GRANT_FAMILIES = {
  CONTEXT_KEY_GRANT_PERMISSION_RE: 'context.key:<KEY>, context.key:<PREFIX>_*, context.key:*',
  CONTEXT_READ_PERMISSION_RE: 'context.read:<KEY>',
  CREDENTIAL_READ_PERMISSION_RE: 'credential.read:<NAME>',
  HOME_PRIVATE_PERMISSION_RE: 'home.private, home.private.sidecar:<name>',
  HOME_INHERIT_SIDECAR_PERMISSION_RE: 'home.inherit.sidecar:<template>',
  INTERFACE_USE_PERMISSION_RE: 'interface.use:<provider>/<interface>',
  KV_OS_WRITE_PERMISSION_RE: 'system.kv.os.<topic>.write',
  USER_APP_PERMISSION_RE: 'app.use:<installationId>, app.jump:<installationId>',
};

/** Words for an `AuraErrorBody` field that has no doc comment of its own. */
export const FIELD_NOTES = {
  holder: 'Who has to hold what is missing: `caller` (its own manifest), `target` (the app the call acts on) or `owner-grant` (declared, not granted yet).',
  details: 'Further facts, such as the validation issues of a refused value.',
};
