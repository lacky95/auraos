#!/bin/sh
# AuraOS shell boot — the Dockerfile `development` CMD.
#
#   1. the master's own home symlink (/home/master → the data volume; no user home, D116 M-e)
#   2. "AuraOS is starting" splash on :3000 (os/boot-splash.mjs)
#   3. pnpm install, build every package, install the CLI shim and bashrc
#   4. stop the splash, start the shell (it takes :3000 over)
#
# Phases go to /data/aura/boot/phase and all output to /data/aura/boot/boot.log
# (and to `docker logs`) — that is what the splash shows. A failed build keeps
# the splash up with the error for AURA_BOOT_FAIL_HOLD_S seconds, then exits
# so the container restart policy retries. AURA_BOOT_SPLASH=0 turns the splash
# off.
#
# AURA_SHELL_MODE (or the file /data/aura/shell-mode) picks how the shell
# runs (docs: deep-dive/shell-runtime-modes):
#   dev  (default) `astro dev`: Vite serves the shell from source with HMR.
#                  The shell's own production build is skipped (unused).
#   prod           the `astro build` output via packages/shell/server.mjs:
#                  bundled, cached assets, faster loads; no HMR (rebuild with
#                  `aura restart os`, or AURA_SHELL_WATCH=1 for an in-process
#                  rebuild on save).
set -u
# Mode: the env var wins; else the persistent switch file (written by
# `aura shell mode prod|dev`, survives restarts and image rebuilds); else, with
# neither, the registry default dev. Fail-closed (D117.9): an unknown env value or
# an unknown, empty or unreadable switch file selects prod, never the dev server.
# @security-control shell-mode
SHELL_MODE_FILE=/data/aura/shell-mode
if [ -n "${AURA_SHELL_MODE:-}" ]; then
  SHELL_MODE=$AURA_SHELL_MODE; SHELL_MODE_FROM=AURA_SHELL_MODE
elif [ -e "$SHELL_MODE_FILE" ] || [ -L "$SHELL_MODE_FILE" ]; then
  SHELL_MODE=$(tr -d '[:space:]' 2>/dev/null < "$SHELL_MODE_FILE") || SHELL_MODE=
  SHELL_MODE_FROM=$SHELL_MODE_FILE
else
  SHELL_MODE=dev; SHELL_MODE_FROM=default
fi
case "$SHELL_MODE" in
  prod|dev) ;;
  *) echo "[boot] shell mode '$SHELL_MODE' from $SHELL_MODE_FROM is not dev or prod (empty or unreadable?): failing closed to prod" >&2
     SHELL_MODE=prod ;;
esac
# Composition (D76, Phase 6 W): AURA_COMPOSITION, else /data/aura/composition, else
# desktop. `server` builds and serves the shell with no Web Shell (Headless); the
# kernel, API, App Hosts and WS proxy are the same. Exported for the build and the shell.
# @security-control composition
COMPOSITION_FILE=/data/aura/composition
COMPOSITION="${AURA_COMPOSITION:-$(tr -d '[:space:]' < "$COMPOSITION_FILE" 2>/dev/null)}"
case "$COMPOSITION" in server|desktop) ;; *) COMPOSITION=desktop ;; esac
export AURA_COMPOSITION="$COMPOSITION"
# Prod only: AURA_SHELL_WATCH=1 (or "1"/"on" in /data/aura/shell-watch) makes
# the running prod shell rebuild itself on source saves and swap to the new
# build in-process (packages/shell/server/watchRebuild.mjs) — live changes on
# top of a stable build. The env var wins, like the mode above.
SHELL_WATCH_FILE=/data/aura/shell-watch
SHELL_WATCH="${AURA_SHELL_WATCH:-$(tr -d '[:space:]' < "$SHELL_WATCH_FILE" 2>/dev/null)}"
case "$SHELL_WATCH" in 1|on|true) export AURA_SHELL_WATCH=1 ;; *) unset AURA_SHELL_WATCH ;; esac

# Git must never ask for a username or password. The container has a tty, so a
# missing credential would make git wait on a prompt nobody can answer — and
# the shell runs git with execFileSync, which freezes the whole OS for the
# call's timeout. With these it fails at once.
export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never

BOOT_DIR=/data/aura/boot
LOG="$BOOT_DIR/boot.log"
mkdir -p "$BOOT_DIR"
: > "$LOG"

phase() {
  echo "$*" > "$BOOT_DIR/phase"
  echo "[aura] boot: $*" | tee -a "$LOG"
}

# Run a command; its output goes to the log and stdout; returns its status
# (plain sh has no pipefail, so the status travels through a file).
run() {
  { "$@" 2>&1; echo $? > "$BOOT_DIR/.rc"; } | tee -a "$LOG"
  return "$(cat "$BOOT_DIR/.rc")"
}

SPLASH_PID=""
stop_splash() {
  [ -n "$SPLASH_PID" ] || return 0
  kill "$SPLASH_PID" 2>/dev/null
  wait "$SPLASH_PID" 2>/dev/null
  SPLASH_PID=""
}

fail() {
  phase failed "$1"
  echo "[aura] boot failed while $1 — see $LOG" | tee -a "$LOG"
  sleep "${AURA_BOOT_FAIL_HOLD_S:-300}"
  stop_splash
  exit 1
}

# Only the master's home is created here (the OS's own, root's). A Private
# Home is never pre-created: the kernel Home Resolver creates it on first use,
# empty and owned by its user's mapped uid:gid, 0700 (D65, D70).
# The master operator context has its own HOME (/home/master); it never sees a user's Private Home (D116 M-e):
# the former /home/aura link to the owner's home is removed (an old one from a restarted container too).
mkdir -p /data/aura/home/master \
  && rm -f /home/master \
  && { [ ! -L /home/aura ] || rm -f /home/aura; } \
  && ln -s /data/aura/home/master /home/master

if [ "${AURA_BOOT_SPLASH:-1}" != "0" ] && [ -f /workspace/os/boot-splash.mjs ]; then
  node /workspace/os/boot-splash.mjs &
  SPLASH_PID=$!
fi

phase installing
# D94 (IC-5): the infrastructure config, before anything here or in the shell
# reaches the network. os/infra/render.mjs renders the stored config into
# /data/aura/infra/generated/current (a no-op when unchanged; nothing without a
# config), linked at /etc/aura/infra, where every rendered path points. Its
# non-secret env (proxy without credentials, NO_PROXY, CA and config pointers)
# is exported for the rest of the boot and the shell itself, so Node reads
# NODE_EXTRA_CA_CERTS / NODE_USE_ENV_PROXY at startup and every child process
# inherits it; the kernel's boot step 0 keeps its internal traffic direct and
# reloads a changed config live (core infra/kernel.ts). The tools' system files
# (apt drop-in, the global npmrc) are linked into place. No config: nothing of
# this happens (today's behaviour), and a link left from an earlier config goes.
INFRA_NPMRC=
infra_links() {   # $1 = on|off
  for _p in /etc/apt/apt.conf.d/90aura-infra:apt/apt.conf.d/90aura-infra /usr/local/etc/npmrc:npmrc; do
    _dst=${_p%%:*} _src=/etc/aura/infra/${_p#*:}
    if [ "$1" = on ] && [ -f "$_src" ]; then mkdir -p "${_dst%/*}" && ln -sfn "$_src" "$_dst"
    elif [ -L "$_dst" ] && case $(readlink "$_dst") in /etc/aura/infra/*) true ;; *) false ;; esac; then rm -f "$_dst"; fi
  done
}
if [ -f /data/aura/infra/config.yaml ]; then
  if run node /workspace/os/infra/render.mjs apply --data /data && [ -f /data/aura/infra/generated/current/env.sh ]; then
    mkdir -p /etc/aura && ln -sfn /data/aura/infra/generated/current /etc/aura/infra
    # shellcheck disable=SC1091
    . /etc/aura/infra/env.sh
    infra_links on
    # pnpm reads no global npmrc: the boot's install uses the rendered one as
    # its user config, unless the master has its own npm user config (that wins;
    # where npm keeps it is tool data: os/infra/tools.json; unreadable data
    # keeps the managed config, as without a user config).
    _npm_user=$(node /workspace/os/infra/render.mjs tool-path npm) || _npm_user=
    if [ -f /etc/aura/infra/npmrc ] && { [ -z "$_npm_user" ] || [ ! -f "$HOME/$_npm_user" ]; }; then INFRA_NPMRC=/etc/aura/infra/npmrc; fi
  else
    echo '[aura] boot: the infrastructure config was not applied (see above): the shell starts without it — aura admin infra doctor' | tee -a "$LOG"
  fi
else
  infra_links off
  rm -f /etc/aura/infra
fi
# D121: the install uses the installation's ONE pnpm store on the data volume, the one the release builder fills
# (os/release/layout.mjs aura/pnpm-store, with pnpm's metadata cache in it), and prefers it over the registry: a
# switch's first boot (a new, copied node_modules volume) or any boot installs a staged release's dependencies
# without the network, and only what the store lacks is fetched. A node_modules installed from another store is
# reinstalled from this one once: its contents go first (it is a volume mount point, which pnpm's own purge cannot
# remove), the workspace packages' links pnpm replaces itself (confirmModulesPurge=false: no prompt at boot).
BOOT_PNPM_STORE=/data/aura/pnpm-store
mkdir -p "$BOOT_PNPM_STORE"
if [ -f /workspace/node_modules/.modules.yaml ] && ! grep -Eq "storeDir\"?: \"?$BOOT_PNPM_STORE/" /workspace/node_modules/.modules.yaml; then
  echo "[aura] boot: node_modules came from another pnpm store: reinstalling it from $BOOT_PNPM_STORE" | tee -a "$LOG"
  find /workspace/node_modules -mindepth 1 -maxdepth 1 -exec rm -rf {} +
fi
run env pnpm_config_store_dir="$BOOT_PNPM_STORE" pnpm_config_cache_dir="$BOOT_PNPM_STORE/metadata-cache" \
  pnpm_config_prefer_offline=true pnpm_config_confirm_modules_purge=false \
  sh -c '[ -z "$1" ] || export NPM_CONFIG_USERCONFIG="$1"; exec pnpm install' boot-install "$INFRA_NPMRC" \
  || echo '[aura] pnpm install exited non-zero (likely ERR_PNPM_IGNORED_BUILDS) — continuing' | tee -a "$LOG"

phase building
# When to build: Settings → About → Update / Rebuild (and `aura restart os
# --rebuild`) are the real build — the updater leaves BUILD_REQUEST for this
# boot. A plain restart builds nothing, except a first boot whose build
# output is missing. AURA_FORCE_BUILD=1 forces a build.
#
# What to build: each package is fingerprinted (its git tree, uncommitted
# changes and untracked files under packages/<name>) and compared with the
# fingerprint of its last build (packages/.aura-build-<mode>, one
# "<name> <fp>" line each). A changed package is rebuilt together with the
# packages that depend on it (pnpm's "...{dir}" filter); a commit that only
# touches apps/ or docs builds nothing. Root inputs (lockfile, root package
# and tsconfig) changing — or no git — build everything. A package whose
# output is missing counts as changed.
build_fingerprint() {   # $1 = package dir under packages/, or "_root"
  ( cd /workspace || exit 0
    if [ "$1" = _root ]; then
      git rev-parse HEAD:pnpm-lock.yaml HEAD:package.json HEAD:tsconfig.base.json HEAD:pnpm-workspace.yaml
      git diff HEAD -- pnpm-lock.yaml package.json tsconfig.base.json pnpm-workspace.yaml
    else
      git rev-parse "HEAD:packages/$1"
      git diff HEAD -- "packages/$1"
      git ls-files -z -o --exclude-standard -- "packages/$1" | xargs -0 -r sha1sum
    fi 2>/dev/null | sha1sum | cut -d' ' -f1 )
}
BUILD_STAMP="/workspace/packages/.aura-build-$SHELL_MODE"
BUILD_REQUEST="$BOOT_DIR/build-requested"
# The prod shell is built into its own folder: anything else that runs the
# usual `pnpm --filter ./packages/* build` (it writes packages/shell/dist) can
# no longer delete the build the running/booting server serves.
SHELL_PROD_DIST=dist-prod
# The build itself is os/build-packages.sh, shared with the release builder (D36).
BUILD_PACKAGES=/workspace/os/build-packages.sh

stamp_of() { grep "^$1 " "$BUILD_STAMP" 2>/dev/null | cut -d' ' -f2; }
output_ok() {
  # The prod shell build must also be of this composition (its .aura-composition marker).
  if [ "$1" = shell ]; then [ -f "/workspace/packages/shell/$SHELL_PROD_DIST/server/entry.mjs" ] \
    && grep -q "\"composition\": \"$COMPOSITION\"" "/workspace/packages/shell/$SHELL_PROD_DIST/.aura-composition" 2>/dev/null
  else [ -d "/workspace/packages/$1/dist" ]; fi
}

PKGS=$(sh "$BUILD_PACKAGES" --list | tr '\n' ' ')
# Current fingerprints, "<name> <fp>" per line (POSIX sh: no arrays).
FPS_FILE="$BOOT_DIR/.fingerprints"
: > "$FPS_FILE"
for p in _root $PKGS; do echo "$p $(build_fingerprint "$p")" >> "$FPS_FILE"; done
fp_of() { grep "^$1 " "$FPS_FILE" | cut -d' ' -f2; }

# Which packages differ from their last build, and which have no output yet.
DIFF=""; MISSING=""
for p in $PKGS; do
  if [ "$p" = shell ] && [ "$SHELL_MODE" != prod ]; then continue; fi   # dev: astro dev builds nothing
  output_ok "$p" || MISSING="$MISSING $p"
  [ "$(fp_of "$p")" = "$(stamp_of "$p")" ] || DIFF="$DIFF $p"
done

CHANGED=""
if [ -f "$BUILD_REQUEST" ] || [ "${AURA_FORCE_BUILD:-0}" = 1 ] || [ -n "$MISSING" ]; then
  if [ -f "$BUILD_REQUEST" ]; then
    echo "[aura] boot: build requested ($(cat "$BUILD_REQUEST" 2>/dev/null))" | tee -a "$LOG"
    # Apps are built after the shell is up (shell lib/appBuilds.ts reads this).
    touch "$BOOT_DIR/apps-build-requested"
  elif [ -n "$MISSING" ]; then
    echo "[aura] boot: first build — no output yet for:$MISSING" | tee -a "$LOG"
  fi
  if ! git -C /workspace rev-parse -q --verify HEAD >/dev/null 2>&1 \
     || [ "$(fp_of _root)" != "$(stamp_of _root)" ]; then
    CHANGED="$PKGS"
  else
    for p in $PKGS; do
      case " $DIFF $MISSING " in *" $p "*) CHANGED="$CHANGED $p" ;; esac
    done
  fi
  [ -n "$CHANGED" ] || rm -f "$BUILD_REQUEST"   # requested, but nothing to do
elif [ -n "$DIFF" ]; then
  echo "[aura] boot: sources changed since the last build:$DIFF — not built on a plain restart (Settings → About → Rebuild, or aura restart os --rebuild)" | tee -a "$LOG"
fi

if [ -z "$CHANGED" ]; then
  [ -n "$DIFF" ] || echo "[aura] boot: packages unchanged since the last build — build skipped" | tee -a "$LOG"
else
  echo "[aura] boot: changed:$CHANGED — building those and their dependents" | tee -a "$LOG"
  # dev: astro dev serves the shell from source, so no shell bundle.
  SHELL_ARGS=""
  [ "$SHELL_MODE" = prod ] && SHELL_ARGS="--shell $SHELL_PROD_DIST"
  # shellcheck disable=SC2086
  run sh "$BUILD_PACKAGES" --root /workspace $SHELL_ARGS $CHANGED || fail building
  # Everything built (or unchanged): this state is the new baseline.
  cp "$FPS_FILE" "$BUILD_STAMP"
  rm -f "$BUILD_REQUEST"
fi

install -D -m 0755 /workspace/os/aura-cli-shim.sh /usr/local/bin/aura \
  && install -D -m 0755 /workspace/os/aura-cli-shim.sh /os/toolchain/bin/aura \
  && install -D -m 0644 /workspace/os/bashrc.aura.sh /os/base-rootfs/root/.bashrc \
  && install -D -m 0644 /workspace/os/bashrc.aura.sh /os/base-rootfs/etc/profile.d/aura-prompt.sh \
  && install -D -m 0644 /workspace/os/bashrc.aura.sh /os/base-rootfs/etc/bash.bashrc \
  && install -D -m 0644 /workspace/os/toolchain-path.sh /etc/profile.d/aura-toolchain.sh \
  || fail building

phase starting
(pnpm --filter @aura/cli build:watch &)
stop_splash
if [ "$SHELL_MODE" = prod ]; then
  echo "[aura] boot: shell mode prod (packages/shell/server.mjs)${AURA_SHELL_WATCH:+, watching sources for live rebuilds}" | tee -a "$LOG"
  # node itself is PID 1: SIGTERM to a PID 1 without a handler is dropped,
  # and the pnpm launcher has none — docker stop then killed the shell after
  # 10 s without the desktop save of server.mjs (lib/desktopSession.ts).
  cd /workspace/packages/shell || fail starting
  PATH="/workspace/packages/shell/node_modules/.bin:$PATH" exec node server.mjs
fi
# Astro 7: stay in the foreground under an agent (ASTRO_DEV_BACKGROUND=0) and
# skip the .astro/dev.json lock (--ignore-lock) — boot supervises the shell,
# exactly as with Astro 6 (provisioning.ts ASTRO_START_SHELL does the same).
# node is PID 1 here too (not the pnpm launcher, which drops SIGTERM as PID 1):
# docker stop runs the kernel shutdown (Phase 6 K, D77) in both shell modes.
cd /workspace/packages/shell || fail starting
ASTRO_DEV_BACKGROUND=0 PATH="/workspace/packages/shell/node_modules/.bin:$PATH" exec astro dev --host 0.0.0.0 --ignore-lock
