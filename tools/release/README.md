# Cutting and signing an AuraOS release (D71)

AuraOS releases stay plain Git: a release is an annotated tag `vX.Y.Z` on `main` or on the branch of its release line
that carries signed metadata. Nothing else is published, and no external signing
service or PKI is involved. Installs (`install.sh`), updates (the release builder)
and rollbacks (`release-ctl.sh`) verify that metadata **before any code of the
release runs**, with the one dependency-free verifier `os/release-verify.mjs`.

| Tool | Runs where | Does |
|---|---|---|
| `tools/release/cut.mjs` | a clean checkout of `main` or `release/rc<N>` | sets `package.json` `version`, commits `release: vX.Y.Z`, writes `release-meta.json` for that exact commit and tree; later `cut.mjs tag` creates the tag |
| `tools/release/sign.mjs` | **the maintainer's own machine, never inside AuraOS** | signs `release-meta.json` with the Ed25519 private key → `release-meta.sig` |
| `tools/release/line.mjs` | a checkout | prepares and tags the signed `release.yaml` of a release line (below); never pushes |
| `tools/release/main-head.mjs` | a checkout | builds and checks the head of `main` that recommends a published version (below); never pushes |
| `tools/release/verify.mjs` | anywhere | the same verifier the installer runs (trusts this checkout's `os/release-keys/` unless `--keys`/`--key` is given) |

## The flow

```sh
# 1. On a clean, up-to-date main (CI green). The key id is printed by sign.mjs --export-public.
node tools/release/cut.mjs 0.1.0-alpha.1 --key-id 0123456789abcdef \
     [--security --severity high --advisory AURA-2026-001] [--supersedes 0.0.49] [--min-from 0.0.40] [--notes-file notes.md]
#    → ../auraos-release-v0.1.0-alpha.1/release-meta.json (outside the checkout)
#    The supported upgrade floor is also data in the tree (os/release/upgrade-floor.json, owner D9 D #2): every upgrade
#    path (Normal activation, the Developer-mode updater, the D121 switch) refuses a source below the higher of the
#    two with code min-from (os/release/floor.mjs); there is no override.

# 2. On the maintainer machine (copy the metadata file there; the key never moves):
node tools/release/sign.mjs --key ~/keys/auraos-release.pem --meta release-meta.json
#    → release-meta.sig

# 3. Back in the checkout: verify and tag (refuses a bad signature), then publish.
node tools/release/cut.mjs tag --meta ../auraos-release-v0.1.0-alpha.1/release-meta.json --sig release-meta.sig
git push --atomic origin main v0.1.0-alpha.1       # the tool prints the branch and tag of this release
node tools/release/verify.mjs select --repo .      # what a fresh install would pick
```

**Maturity is separate from trust** (owner, Phase 8 decision 5). Every release is a signed
tag, whatever its maturity; the version names it: `0.1.0-alpha.1` → `alpha` (the first
public release), `0.1.0-beta.1` / `0.1.0-rc.1` → `beta`, `0.1.0` → `stable`. The signed
`maturity` field must match. The **channel** is about trust: `signed` follows signed tags
only (default), `main` is the head of the branch `main`, not signature-checked (owner opt-in). Within the signed
channel an install or update takes the newest release at or above its maturity floor
(`install.sh --maturity alpha|beta|stable`). **The default floor is `alpha` for now** (only
alpha releases exist; always signed); it moves to a higher floor once beta/stable releases
exist. It never accepts an unsigned tag, and never falls back to an older release when the
newest one fails (no silent downgrade). No separate pipeline or artifact per maturity
exists.

## Release lines

A release line is a branch `release/rc<number>` with one `major.minor`; only the owner opens one. `release.yaml` in the
root of the branch is its one manifest, and `main` has its own (type `default`) that recommends one published version.
`os/release/lines.mjs` is the only resolver: the installer, the builder, `aura update` and Settings all use it.

```yaml
# release/rc10 (an example, not a current state)
schemaVersion: 1
line: rc10
type: release
series: 0.1
state: tracking
serial: 1
latest:
  version: 0.1.0-alpha.rc.10
  qualification: candidate
  tag: v0.1.0-alpha.rc.10
  commit: <full commit id of the tag>
  tree: <its tree id>
  metaDigest: sha256:<digest of its release-meta.json>
successor: null
switchFrom: []
```

```yaml
# main: no state of its own, its line's counts
schemaVersion: 1
line: main
type: default
serial: 1
latest: <the same six fields>
```

- `state`: `tracking` (at most one line), `frozen`, `maintenance` or `eol`. `successor` is another
  line or `null`; `switchFrom` lists the lines `aura update --line` may come from. `latest: null` = nothing published yet.
- `eol`: the line has ended, and `latest` in its signed manifest is its **final version**. An installation already on the line
  may update to exactly that version and no further; nobody installs from it or switches into it, and nobody is moved off it
  by itself. Publish the final version first, then the manifest with `state: eol` that names it.
- `latest` describes an earlier, already published commit, never the one that contains the file. It is a claim: it counts
  only when the signed release tag verifies and says the same. A qualification is `candidate` for `…rc.N[.M]` and `release`
  for `…release`. No qualification receipt exists in this repository that a verifier could check, so none is referenced.
- The manifest counts only through its own signed tag `line/<line>/<serial>` on that commit (domain
  `AURAOS-RELEASE-LINE-V1`, the release keys). Later commits on the branch keep it while the file stays the same; a changed
  file without a signature makes the line unknown and stops its updates. The serial rises by at least one each time;
  an installation never accepts a lower one again.
- An installation that runs a signed version of a line needs that line's valid manifest even to leave the line: without one,
  every update and switch is refused (`no-line`), unless its line is saved. Keep the branch and the manifest of a line that ended.
- **Opening a line is one atomic push**: the new line's manifest (`tracking`) and the old line's next one (`frozen`), each
  signed. With two `tracking` manifests in the source both lines and `main` are refused (`two-tracking`), so between two
  separate pushes nobody could update: `git push --atomic origin release/rc10 release/rc11 refs/tags/line/rc10/2
  refs/tags/line/rc11/1`.
- **Publish the manifest of `main` together with the first line manifest.** As soon as one branch has a manifest, an
  install without `--line` needs a valid one on `main`.

```sh
node tools/release/line.mjs latest --tag v0.1.0-alpha.rc.10            # the block to paste
$EDITOR release.yaml && git commit release.yaml                        # on release/rc10; AURA_NO_BUMP=1 on main
node tools/release/line.mjs doc --line rc10 --key-id 0123456789abcdef  # → line.json
node tools/release/sign.mjs --key ~/keys/auraos-release.pem --line line.json      # on the maintainer machine
node tools/release/line.mjs tag --doc line.json --sig line.sig
git push --atomic origin release/rc10 refs/tags/line/rc10/1            # the owner's step
```

### Moving main

`main` recommends one published version. Its new head has exactly that version's tree with only `release.yaml` replaced, and
the old `main` and the version's commit as parents, so a checkout of `main` fast-forwards. `main-head.mjs` builds that
commit without a checkout, hooks or a ref, and refuses unless the version's tag verifies and equals the manifest, only
`release.yaml` differs, both parents are right, and version and serial do not go back. It never pushes.

```sh
git fetch origin main                                                  # --old: the public main, not a stale local one
node tools/release/main-head.mjs build --version 0.1.0-alpha.release --key-id 0123456789abcdef --old FETCH_HEAD
node tools/release/sign.mjs --key ~/keys/auraos-release.pem --line line.json      # on the maintainer machine
node tools/release/line.mjs tag --doc line.json --sig line.sig
node tools/release/main-head.mjs check --commit <commit> --old FETCH_HEAD         # prints the owner's push
```

**Every new head of `main` needs its own signed manifest.** A Developer checkout installs the head of `main` itself, so its
update is refused (`manifest-unsigned`) unless that head is exactly the commit the manifest tag signs; the rule does not
apply while the source has no manifest at all. A commit pushed on top of it, also one that leaves `release.yaml` alone, stops
all of these updates until the next signed head. `main-head.mjs check` refuses such a commit too (`main-parents`, or
`manifest-mismatch` when only the signature is for another commit). Development goes to another branch.

A Developer checkout then updates only while `main` recommends a version of its own line that is not older; crossing to the
next line is a merge by hand. The channel `main` (unsigned) installs whatever this head is.

### A damaged `lines.json` on an installation

`/data/aura/release/lines.json` holds the highest manifest serial an installation accepted per line. When it cannot be read,
the list and every update are refused (`lines-record`): without it a replayed old manifest could not be told. The owner
restores it from a backup of the data volume. Without one, the host operator moves the file away (keep it) after comparing
the serials that `git ls-remote --tags <source> 'refs/tags/line/*'` shows with the ones published by the maintainer; the next
build writes a new file. Until then the installation accepts any correctly signed serial, so never do this for a source
you have reason to doubt.

### A candidate becomes the release

The release of a line is the candidate itself, signed a second time: the same commit and tree, no source change, no commit.

```sh
node tools/release/cut.mjs promote 0.1.0-alpha.release --from v0.1.0-alpha.rc.10.1 --key-id 0123456789abcdef
#    → release-meta.json; sign it and tag it as above; only the new tag is published
```

`promote` verifies the candidate's own signature first and copies its security fields; `cut.mjs tag` refuses every other
second version of a commit. `package.json` keeps the candidate's version; the shown version comes from `release.json`.
An installation that already has the candidate reuses its build when commit, tree, patch series, composition, infrastructure
config, images and resolved inputs are identical and the files still have the recorded digest; otherwise it builds as usual
and the job log says what differs. The new `release.json` has the release's version and signature, and `builtFrom` names the
build it is, with that build's own version and signature.

## Formats

`release-meta.json` v1 (unknown fields are refused; a new field means v2):

```json
{ "v": 1, "product": "auraos", "version": "0.1.0",
  "commit": "<full commit id>", "gitTree": "<that commit's tree id>",
  "maturity": "stable", "publishedAt": "2026-11-27T12:00:00Z",
  "securityUpdate": false, "severity": "high", "advisories": ["AURA-2026-001"],
  "supersedes": ["0.0.49"], "minFrom": "0.0.40", "notes": "…", "keyId": "0123456789abcdef" }
```

- `commit` **and** `gitTree` bind the signature to the exact revision and its contents.
  A release tree has no `.git`; the builder checks a staged `git archive` with
  `gitTreeOfDir()` (the same tree id git computes).
- `securityUpdate` needs a `severity`; `advisories`/`supersedes` feed the rollback rule
  "never reintroduce a fixed vulnerability" (stream U). They are honoured only when signed.

`release-meta.sig`: `{"v":1,"alg":"ed25519","keyId":"…","sig":"<base64>"}` over
`"AURAOS-RELEASE-META-V1\n"` + the exact bytes of `release-meta.json`. Both travel
base64-armored in the tag message, so no byte can drift.

Provenance (shown by `aura status`, Settings → About, diagnostics, the installer):
`upstream-signed` (a verified signed release of any maturity, no local patches), `upstream-unsigned`
(the `main` channel), `locally-modified` (any system patch series, or a Developer
checkout). A locally modified system is **never** labelled signed (`provenanceOf`,
`showsAsSigned`, `provenanceLabel` in the verifier).

## Keys

- **The private key never enters AuraOS** (no repository, no `/data`, no container, no
  release). `sign.mjs` refuses to run inside AuraOS, refuses a key file inside a git
  working tree and one readable by group or others. Create it on the maintainer machine:
  `openssl genpkey -algorithm ed25519 -out ~/keys/auraos-release.pem && chmod 600 ~/keys/auraos-release.pem`
  (encrypt it at rest with `-aes256` and pass `--passphrase-env VAR` to `sign.mjs`).
- **Public keys** live in `os/release-keys/*.pub` (PEM). `sign.mjs --key … --export-public`
  writes one named after its key id; commit it. The key id is the first 16 hex digits
  of sha256 over the raw key; installers print the full fingerprint for confirmation.
- **Which keys a verifier trusts:** the keys of the *verifying* side, never of the release
  being verified: the installer's own `os/release-keys/` (pinned with
  `install.sh --trusted-key`), the running release's `os/release-keys/` (updates,
  rollback), plus keys the host operator added (Stage 1b: the D64 record
  `release-trusted-keys`, `release-ctl.sh trust-key`).
- **Rotation:** add the successor's `.pub` in a release signed with the current key. Once
  that release verified (or runs), releases signed with the successor verify too. A fresh
  install with an older installer follows the chain through the older signed tags.
- **Revocation:** list the key id in `os/release-keys/revoked.txt` in a release signed by
  another trusted key; from then on nothing signed with it verifies (also rollbacks to
  releases it signed). A lost or compromised key with no successor is replaced by the
  operator explicitly (`--trusted-key` at install; `aura release keys add|revoke` /
  `release-ctl.sh trust-key` once Stage 1b lands).

## The version-bump hooks (D36)

`.githooks/pre-commit` and `.githooks/post-merge` bump the patch version on every commit
to, or merge into, `main`. `cut.mjs` replaces them: the version moves once per release
(`cut.mjs` commits with the hooks off, `AURA_NO_BUMP=1 --no-verify`). The displayed
version comes from `release.json` (Normal Mode) or `package.json` (Developer Mode).
Retiring the hooks is a deploy step with the owner (plan question e), not part of this
change: delete `.githooks/` and run `git config --unset core.hooksPath` on live.
