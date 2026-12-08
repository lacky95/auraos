# Release policy (maintainers)

Internal maintainer policy; not part of the product docs (moved out of the Docs app, DOCS-1 W2).

AuraOS sorts every change into one of three categories, by its **impact on the live system**, not by how hard it is to build.

| Category | What | Path |
|---|---|---|
| Feature | new functionality | the planned release train |
| Fix | non-critical defects, or defects in unreleased functionality | the planned release train |
| Hotfix | security vulnerabilities, significant regressions or critical defects in the live system | highest priority, deployed as soon as it is validated |

## Feature

New functionality ships with the planned release train (R1, R2, …), validated with that release. Something once called a hotfix is a feature if it adds functionality.

## Fix

Bugs in unreleased functionality, minor live bugs without significant operational impact, non-critical UI and usability issues, internal defects, and test, documentation or development issues.

**Fix → validate → integrate → planned release.** A fix is never deployed to a live system on its own.

## Hotfix

Security vulnerabilities in a live system, regressions of previously working functionality, broken features with significant operational impact, data loss, corruption or isolation issues, and critical stability, availability or compatibility problems.

**Hotfix → validate → immediate live release → verify → integrate.**

- It is built against the **current live release**, independent of unfinished feature work where possible, and does not wait for a planned release or milestone.
- It is deployed as soon as implementation, review and the required validation pass: a focused security run (L5) on the exact revision, the security-regression suite with no failures, and a deploy script with preconditions, a backup and a rollback path. A validated hotfix needs no additional deployment approval.
- Independent hotfixes are not bundled if that would delay them.
- After the deploy the live system is verified, and the fix is merged into every affected development and integration branch.
- Security, compatibility and regression gates are never bypassed.

## When it is unclear

The impact is explained and the owner decides. If a hotfix depends on unreleased functionality, the smallest safe release path is chosen; architectural blockers and significant trade-offs go to the owner right away. Feature work continues in parallel but never blocks a hotfix.

Planned release trains and architectural or irreversible decisions always need the owner's explicit go.
