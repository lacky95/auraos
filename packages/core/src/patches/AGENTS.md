# core/src/patches (System Management)

Sector rules: `packages/core/AGENTS.md`. The ONE patch series library (D68): the series file, per-patch validation, the series digest an approval binds, applying patches. Two engines use it: app patches (`aura dev patch`, the install pipeline) and system patches (`release/systemPatches.ts` and the release builder).

## Contract

- **Entry point:** `index.ts`. Leaf: `types.ts` (PatchTarget, PatchBinding, Series, ApplyResult, audit actions).
- **Portable modules:** `seriesFile.ts`, `digest.ts`, `validate.ts`, `apply.ts` import only `node:` builtins and `import type`. The release builder (`os/release/series-slot.mjs`) and `install.sh` run them **from source with Node's type stripping**, before anything is built. Keep them so: no value import of another module, no `.js` value specifier, no enum/namespace/parameter properties (`release-series.test.mjs` checks the imports).
- **The series file is `aura-patches.json`** (owner 2026-11-27). The old `aura-patches.yaml` stays readable: `series.ts` with the YAML library, the builder and installer with `parseSavedYaml` (only the subset AuraOS's saves wrote; its equality with the YAML library is tested). `saveSeries` migrates: it writes the JSON file and removes the YAML one in the same commit (`phase7-patches.test.mjs`).

## State it owns

None: a patch repository belongs to its engine (app: the installation's patch repo; system: `/data/patches/system`, `release/systemPatches.ts`).

## Invariants (and the test that proves each)

- The digest covers target, base, each patch's bytes and enabled flag, in order; nothing else (`phase7-patches.test.mjs`).
- Refused content (escapes, git internals, submodules, the series itself, oversized, the system trust anchor) never reaches a tree: validated on save and before every apply (`phase7-patches.test.mjs`, `release-series.test.mjs`).
- `validatePatch` accounts for every line of a patch file; a line git format-patch does not write is refused, so git applies nothing the validator did not read. `git am --3way` can still put a change into another file than the patch names: the path rules run again on git's list of what changed (`refusedChanges`), and a release build refuses a file the patch does not name (`phase7-patches.test.mjs`, `release-series.test.mjs`).
- The shell reads a repository a Terminal can write (a workspace, a patch repo) only through `withGitView` (`gitEnv.ts`): as its owner and without its own git config, which can start programs (`patch-series.test.mjs`, shell `app-source.test.ts`).
- Any other app or author tree is read through `withAuthorGit` (`gitEnv.ts`), whoever owns it: git runs as the owner on a view of the repository (index, `info/exclude` and value settings as copies; origin, branch, commit and refs as data), so nothing the tree names starts in the shell's container, which has mounts and a network the owner's own sessions do not. What it answers is what git says, but for files a clean filter changes (`app-source.test.mjs`). An address from a manifest, a release or a repository goes through `assertGitUrl` before git gets it.
- An activation installs what the dialog shows: each commit must have the tree its patch makes (never patch-id), the files are compared byte by byte (never `git status`, which looks through `.gitattributes`), only with objects git hashed itself, and on the copy that is installed, which only root can reach (`checkPreparedTree`, shell `patchActivation.ts`; shell `app-source.test.ts`). The dialog names a base that is not known to be the installed version, and says when its diff is not complete (`approvalDiff`, `approvals/state.ts`).
- The builder and the kernel compute the same digest (`release-series.test.mjs`).

## Tests

`node tools/run-tests.mjs --only=core` (`patch-series`, `phase7-patches`, `release-series`, `system-patches`).

## Decisions

D68, D71 (trust anchor), D73 (whole series, components), Q23.
