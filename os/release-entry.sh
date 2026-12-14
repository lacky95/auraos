#!/bin/sh
# AuraOS shell entry in the Normal layout: the Dockerfile `release` CMD
# (Phase 6 L, D1–D4, D34; docker-compose.release.yml).
#
#   1. the master's own home symlink (/home/master → the data volume), like boot.sh (D116 M-e)
#   2. the release: pointer.json `current`, else `previous` (only a complete
#      release, `.complete`), else fail with the host recovery command (D2)
#   3. /workspace → /releases/<id>: every /workspace path of the shell keeps
#      working (D57), and /releases is a read-only mount, so any write into the
#      tree fails with EROFS, root included (D34)
#   4. the CLI shim and the AuraOS bashrc from the release (as boot.sh does)
#   4b. the D94 infrastructure config (IC-5), as boot.sh applies it: the
#      release's os/infra/render.mjs renders /data/aura/infra/config.yaml into
#      generated/current, linked at /etc/aura/infra, and its non-secret env is
#      exported before Node starts. That is what carries the proxy and the CA
#      in the Normal layout: no compose override from the installer's state
#      dir is needed (or visible) when release-ctl.sh or the updater recreates
#      the shell. No config: nothing happens.
#   5. exec node packages/shell/server.mjs (production; node is PID 1, so
#      `docker stop` runs the kernel shutdown, D77)
#
# No pnpm install and no build at boot: the release was built by the release
# builder (os/release/builder.mjs) and is immutable. Falling back to
# `previous` does not rewrite the pointer: switching is the updater's
# (stream U) or os/release-ctl.sh's. Phases go to /data/aura/boot/phase.
set -u
DATA=${AURA_DATA_DIR:-/data}
RELEASES=/releases
WORKSPACE=/workspace
BOOT_DIR=$DATA/aura/boot
POINTER=$DATA/aura/release/pointer.json
INFRA_LINK=/etc/aura/infra
APT_DROPIN=/etc/apt/apt.conf.d/90aura-infra
GLOBAL_NPMRC=/usr/local/etc/npmrc
mkdir -p "$BOOT_DIR"

phase() {
  echo "$*" > "$BOOT_DIR/phase"
  echo "[aura] boot: $*"
}

recovery_hint() {
  # TEMPORARY ALPHA COMPATIBILITY (owner-approved E1/E2/E3, 2026-12-07), E3 (the release-ctl recovery hint): binds the Docker socket, so host root
  # by design; the label exception leaves it SELinux-unconfined (spc_t). Replacement (privileged execution boundary behind ARI
  # or a bootstrap/system interface, no raw socket in the kernel) and retirement criteria: /docs/alpha/security-model
  # "Temporary SELinux label exceptions (E1-E3)"; ADR RUNTIME-HOST-SECURITY-EXTENSIBILITY.md section 8.
  img=${AURA_SHELL_IMAGE:-aura-shell:<a kept tag>}
  echo "[aura] Recover from the host (the shell is not needed):" >&2
  echo "[aura]   docker run --rm --security-opt label=disable -v <data volume>:/data -v /var/run/docker.sock:/var/run/docker.sock $img /os/release-ctl.sh status" >&2
  echo "[aura]   … /os/release-ctl.sh rollback      (back to the previous release)" >&2
  echo "[aura]   … /os/release-ctl.sh use <id>      (a kept release; see status)" >&2
  echo "[aura] Docs: Releases and updates (host recovery)." >&2
}

fail() {
  phase failed "$1"
  echo "[aura] boot failed: $1" >&2
  recovery_hint
  # Hold, then exit: the restart policy retries (a fixed pointer is picked up).
  sleep "${AURA_BOOT_FAIL_HOLD_S:-60}"
  exit 1
}

# The master operator context has its own HOME (/home/master), never a user's Private Home (D116 M-e).
mkdir -p "$DATA/aura/home/master" \
  && rm -f /home/master \
  && { [ ! -L /home/aura ] || rm -f /home/aura; } \
  && ln -s "$DATA/aura/home/master" /home/master

phase release
[ -d "$RELEASES" ] || fail "no $RELEASES mount: this is the Normal layout's entry (docker-compose.release.yml)"
[ -f "$POINTER" ] || fail "no release pointer at $POINTER: nothing was installed (install.sh)"

# pointer.json → "current previous" (node is in the image; no jq).
IDS=$(node -e '
  const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const ok = (v) => typeof v === "string" && /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,100}$/.test(v) && !v.startsWith(".staging-");
  process.stdout.write(`${ok(p.current) ? p.current : "-"} ${ok(p.previous) ? p.previous : "-"}`);
' "$POINTER" 2>/dev/null) || fail "the release pointer $POINTER is unreadable"
CURRENT=${IDS% *}
PREVIOUS=${IDS#* }

ID=
for cand in "$CURRENT" "$PREVIOUS"; do
  [ "$cand" != - ] || continue
  if [ -f "$RELEASES/$cand/.complete" ] && [ -f "$RELEASES/$cand/release.json" ]; then ID=$cand; break; fi
  echo "[aura] boot: release $cand is not complete (no .complete): not served" >&2
done
[ -n "$ID" ] || fail "neither the current release ($CURRENT) nor the previous one ($PREVIOUS) is complete"
if [ "$ID" != "$CURRENT" ]; then
  echo "[aura] boot: FALLBACK to the previous release $ID (the current one, $CURRENT, is incomplete); the pointer is unchanged" >&2
  echo "fallback $ID (current $CURRENT incomplete)" > "$BOOT_DIR/release-fallback"
else
  rm -f "$BOOT_DIR/release-fallback"
fi

# After writes were accepted (owner approval 2026-12-14, Q35): the crash-loop guard, from the image's own copy of the
# release modules (like release-ctl.sh). A release that crash-loops after its activation accepted writes goes back to
# the previous release with the data KEPT when the data is provably readable by it; otherwise nothing starts (fail
# closed) until the owner recovers from the host. Its decision is a job in aura/update (audited and notified at the
# next boot; the data restore is offered there as the owner's choice). A guard that cannot run boots as before.
GUARD=/os/release/activate.mjs
if [ "$ID" = "$CURRENT" ] && [ -f "$GUARD" ]; then
  G=$(node "$GUARD" boot-guard --data "$DATA" 2>>"$BOOT_DIR/boot-guard.log") || echo "[aura] boot: the crash-loop guard did not run (see $BOOT_DIR/boot-guard.log)" >&2
  gfield() { printf '%s' "$G" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=JSON.parse(s)[process.argv[1]];process.stdout.write(v==null?"":String(v))}catch{}})' "$1"; }
  case "$(gfield action)" in
    rolled-back)
      NEXT=$(gfield release)
      echo "[aura] boot: $CURRENT crash-looped after accepting writes: AUTOMATIC ROLLBACK to $NEXT, data kept (job $(gfield jobId); the data restore is the owner's choice)" >&2
      { [ -f "$RELEASES/$NEXT/.complete" ] && [ -f "$RELEASES/$NEXT/release.json" ]; } || fail "the rollback target $NEXT is not complete"
      ID=$NEXT
      ;;
    hold)
      fail "held: $CURRENT crash-loops after accepting writes and was not rolled back ($(gfield reason)); job $(gfield jobId). Owner recovery from the host: release-ctl.sh rollback | use <id> | retry"
      ;;
  esac
fi

# /workspace becomes the release. The image's WORKDIR left an empty dir there.
if [ -L "$WORKSPACE" ]; then rm -f "$WORKSPACE"
elif [ -d "$WORKSPACE" ]; then rmdir "$WORKSPACE" 2>/dev/null || fail "$WORKSPACE is not empty: the Normal layout never binds a checkout there"
fi
ln -s "$RELEASES/$ID" "$WORKSPACE" || fail "cannot link $WORKSPACE to $RELEASES/$ID"
echo "[aura] boot: release $ID ($(node -e 'const r=require(process.argv[1]);process.stdout.write(`${r.version ?? "main"} ${String(r.commit ?? "").slice(0, 12)} ${r.provenance ?? ""}`)' "$WORKSPACE/release.json" 2>/dev/null))"

install -D -m 0755 "$WORKSPACE/os/aura-cli-shim.sh" /usr/local/bin/aura \
  && install -D -m 0755 "$WORKSPACE/os/aura-cli-shim.sh" /os/toolchain/bin/aura \
  && install -D -m 0644 "$WORKSPACE/os/bashrc.aura.sh" /os/base-rootfs/root/.bashrc \
  && install -D -m 0644 "$WORKSPACE/os/bashrc.aura.sh" /os/base-rootfs/etc/profile.d/aura-prompt.sh \
  && install -D -m 0644 "$WORKSPACE/os/bashrc.aura.sh" /os/base-rootfs/etc/bash.bashrc \
  && install -D -m 0644 "$WORKSPACE/os/toolchain-path.sh" /etc/profile.d/aura-toolchain.sh \
  || fail "installing the CLI shim and bashrc from the release"

# D94 (IC-5): the same step as os/boot.sh's, from the release's own renderer.
# A failed render starts the shell without the config (as boot.sh does), so
# the owner can still reach `aura admin infra doctor`.
infra_links() {   # $1 = on|off
  for _p in "$APT_DROPIN:apt/apt.conf.d/90aura-infra" "$GLOBAL_NPMRC:npmrc"; do
    _dst=${_p%%:*} _src=$INFRA_LINK/${_p#*:}
    if [ "$1" = on ] && [ -f "$_src" ]; then mkdir -p "${_dst%/*}" && ln -sfn "$_src" "$_dst"
    elif [ -L "$_dst" ] && case $(readlink "$_dst") in "$INFRA_LINK"/*) true ;; *) false ;; esac; then rm -f "$_dst"; fi
  done
}
if [ -f "$DATA/aura/infra/config.yaml" ]; then
  phase infrastructure
  if node "$WORKSPACE/os/infra/render.mjs" apply --data "$DATA" && [ -f "$DATA/aura/infra/generated/current/env.sh" ]; then
    mkdir -p "${INFRA_LINK%/*}" && ln -sfn "$DATA/aura/infra/generated/current" "$INFRA_LINK"
    # shellcheck disable=SC1091
    . "$INFRA_LINK/env.sh"
    infra_links on
  else
    echo '[aura] boot: the infrastructure config was not applied (see above): the shell starts without it — aura admin infra doctor' >&2
  fi
else
  infra_links off
  rm -f "$INFRA_LINK"
fi

# Git must never ask for credentials (see boot.sh).
export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never
export NODE_ENV=production AURA_SHELL_MODE=prod
phase starting
cd "$WORKSPACE/packages/shell" || fail "the release has no packages/shell"
# The guard's stability timer: a boot that stays up AURA_BOOT_STABLE_S is no crash (it dies with the container otherwise).
if [ -f "$GUARD" ]; then
  ( sleep "${AURA_BOOT_STABLE_S:-120}" && node "$GUARD" boot-stable --data "$DATA" ) </dev/null >/dev/null 2>&1 &
fi
PATH="$WORKSPACE/packages/shell/node_modules/.bin:$PATH" exec node server.mjs
