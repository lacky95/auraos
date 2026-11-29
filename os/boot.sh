#!/bin/sh
# AuraOS shell boot — the Dockerfile `development` CMD.
#
#   1. home symlinks (/home/aura, /home/master → the data volume)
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
# The shell mode picks how the shell runs (docs: deep-dive/shell-runtime-modes):
#   dev   `astro dev`: Vite serves the shell from source with HMR. The
#         shell's own production build is skipped (unused).
#   prod  the `astro build` output via packages/shell/server.mjs: bundled,
#         cached assets, faster loads; no HMR (rebuild with `aura restart os`,
#         or AURA_SHELL_WATCH=1 for an in-process rebuild on save).
set -u
# Mode: the security options registry's rule (packages/core/src/security/
# options.ts, `shell-mode`), read from source since nothing is built yet:
# AURA_SHELL_MODE wins; else the switch file /data/aura/shell-mode (`aura
# shell mode prod|dev`, survives restarts and image rebuilds); else the
# system mode's default: Normal Mode → prod, Developer Mode → dev.
SHELL_MODE_RESOLVED="$(cd / && node --experimental-strip-types --no-warnings --input-type=module -e "
  const { resolveSecurityOptions } = await import('/workspace/packages/core/src/security/options.ts');
  const o = resolveSecurityOptions({}).find((x) => x.id === 'shell-mode');
  process.stdout.write(o.value + ' ' + o.effectiveSource);" 2>/dev/null)"
SHELL_MODE="${SHELL_MODE_RESOLVED%% *}"
SHELL_MODE_SOURCE="${SHELL_MODE_RESOLVED#* }"
# Unreadable (a broken checkout): dev needs no build and always starts.
case "$SHELL_MODE" in prod|dev) ;; *) SHELL_MODE=dev; SHELL_MODE_SOURCE="the rule could not be read, dev" ;; esac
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
echo "[aura] boot: shell mode $SHELL_MODE ($SHELL_MODE_SOURCE)" | tee -a "$LOG"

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

mkdir -p /data/aura/home/master /data/aura/home/default \
  && rm -f /home/master /home/aura \
  && ln -s /data/aura/home/master /home/master \
  && ln -s /data/aura/home/default /home/aura

if [ "${AURA_BOOT_SPLASH:-1}" != "0" ] && [ -f /workspace/os/boot-splash.mjs ]; then
  node /workspace/os/boot-splash.mjs &
  SPLASH_PID=$!
fi

phase installing
run pnpm install \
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
# A new prod build goes to dist-prod-next first and replaces dist-prod only
# when it succeeded; the build it replaces is kept as dist-prod-prev. A failed
# build leaves the last good one in place, and the boot serves that (or, with
# no build at all, runs dev) instead of failing — recorded in SHELL_BUILD_FAILED.
# `aura shell rollback` (SHELL_ROLLBACK) swaps dist-prod and dist-prod-prev on
# the next prod boot; a second rollback swaps them back.
SHELL_DIR=/workspace/packages/shell
SHELL_BUILD_FAILED="$BOOT_DIR/shell-build-failed"
SHELL_ROLLBACK="$BOOT_DIR/shell-rollback-requested"
# Packages the shell bundle is built from (it aliases them to their sources).
SHELL_INPUTS=" shell core kv-store ui "

stamp_of() { grep "^$1 " "$BUILD_STAMP" 2>/dev/null | cut -d' ' -f2; }
output_ok() {
  if [ "$1" = shell ]; then [ -f "/workspace/packages/shell/$SHELL_PROD_DIST/server/entry.mjs" ]
  else [ -d "/workspace/packages/$1/dist" ]; fi
}

PKGS=""
for d in /workspace/packages/*/; do
  [ -f "${d}package.json" ] && PKGS="$PKGS $(basename "$d")"
done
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
    # Apps are built after the shell is up (shell lib/appBuilds.ts reads this),
    # except for a shell mode switch: packages and the shell bundle only
    # (SelfUpdater PACKAGES_ONLY).
    case "$(cat "$BUILD_REQUEST" 2>/dev/null)" in
      "packages-only: "*) echo "[aura] boot: packages only, no app build pass" | tee -a "$LOG" ;;
      *) touch "$BOOT_DIR/apps-build-requested" ;;
    esac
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
  LIB_FILTERS=""
  BUILD_SHELL=0
  for p in $CHANGED; do
    [ "$p" = shell ] || LIB_FILTERS="$LIB_FILTERS --filter ...{./packages/$p}"
    case "$SHELL_INPUTS" in *" $p "*) BUILD_SHELL=1 ;; esac
  done
  # A rollback serves the previous build: nothing new is built for the shell.
  [ -f "$SHELL_ROLLBACK" ] && [ "$SHELL_MODE" = prod ] && BUILD_SHELL=0
  if [ -n "$LIB_FILTERS" ]; then
    # Unquoted on purpose: each "--filter ...{dir}" pair splits into two words.
    # shellcheck disable=SC2086
    # "...{dir}" also selects dependents outside packages/ (apps depend on
    # @aura/core) — only packages/ is the boot's to build.
    run pnpm $LIB_FILTERS --filter '!@aura/shell' --filter '!./apps/**' build || fail building
  fi
  SHELL_FAILED=0
  if [ "$SHELL_MODE" = prod ] && [ "$BUILD_SHELL" = 1 ]; then
    # The container runs with NODE_ENV=development (dev tooling, app sandboxes);
    # the shell's own bundle must be a production build — without this Vite
    # bundles React's development code into the desktop.
    rm -rf "$SHELL_DIR/$SHELL_PROD_DIST-next"
    if run env NODE_ENV=production pnpm --filter @aura/shell exec astro build --outDir "$SHELL_PROD_DIST-next" \
       && [ -f "$SHELL_DIR/$SHELL_PROD_DIST-next/server/entry.mjs" ]; then
      rm -rf "$SHELL_DIR/$SHELL_PROD_DIST-prev"
      [ -d "$SHELL_DIR/$SHELL_PROD_DIST" ] && mv "$SHELL_DIR/$SHELL_PROD_DIST" "$SHELL_DIR/$SHELL_PROD_DIST-prev"
      mv "$SHELL_DIR/$SHELL_PROD_DIST-next" "$SHELL_DIR/$SHELL_PROD_DIST"
      rm -f "$SHELL_BUILD_FAILED"
    else
      SHELL_FAILED=1
      rm -rf "$SHELL_DIR/$SHELL_PROD_DIST-next"
      if output_ok shell; then serving="the previous build (dist-prod)"
      else serving="dev for this boot (no prod build yet)"; SHELL_MODE=dev; fi
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) the shell build failed; serving $serving" > "$SHELL_BUILD_FAILED"
      echo "[aura] boot: the shell build FAILED (output above) — serving $serving. Fix the source, then Settings → About → Rebuild (aura restart os --rebuild); back to dev: aura shell mode dev + aura restart os" | tee -a "$LOG"
    fi
  fi
  # Everything built (or unchanged): this state is the new baseline. A failed
  # shell build keeps the shell's old line, so the next requested build retries it.
  if [ "$SHELL_FAILED" = 1 ]; then
    { grep -v '^shell ' "$FPS_FILE"; grep '^shell ' "$BUILD_STAMP" 2>/dev/null; } > "$FPS_FILE.new"
    mv "$FPS_FILE.new" "$BUILD_STAMP"
  else
    cp "$FPS_FILE" "$BUILD_STAMP"
  fi
  rm -f "$BUILD_REQUEST"
fi

# The rollback (`aura shell rollback`): swap the served build and the previous one.
if [ -f "$SHELL_ROLLBACK" ]; then
  if [ "$SHELL_MODE" != prod ]; then
    echo "[aura] boot: shell rollback requested, but the shell runs dev — nothing to roll back" | tee -a "$LOG"
  elif [ -f "$SHELL_DIR/$SHELL_PROD_DIST-prev/server/entry.mjs" ]; then
    mv "$SHELL_DIR/$SHELL_PROD_DIST" "$SHELL_DIR/$SHELL_PROD_DIST-swap" 2>/dev/null
    mv "$SHELL_DIR/$SHELL_PROD_DIST-prev" "$SHELL_DIR/$SHELL_PROD_DIST"
    [ -d "$SHELL_DIR/$SHELL_PROD_DIST-swap" ] && mv "$SHELL_DIR/$SHELL_PROD_DIST-swap" "$SHELL_DIR/$SHELL_PROD_DIST-prev"
    # The served build no longer matches the sources: the next requested build rebuilds the shell.
    grep -v '^shell ' "$BUILD_STAMP" > "$BUILD_STAMP.new" 2>/dev/null; mv "$BUILD_STAMP.new" "$BUILD_STAMP"
    rm -f "$SHELL_BUILD_FAILED"
    echo "[aura] boot: shell rollback — serving the previous build (the replaced one is kept: aura shell rollback again swaps back)" | tee -a "$LOG"
  else
    echo "[aura] boot: shell rollback requested, but there is no previous build — nothing changed" | tee -a "$LOG"
  fi
  rm -f "$SHELL_ROLLBACK"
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
# The OS boots (Valkey, AppManager, services, onboarding) on the shell's first
# request (packages/shell/src/middleware.ts). Send that request ourselves, so
# `compose up` alone brings everything up — not only once a browser or the
# CLI happens to call in. Both shell modes serve :3000.
( until curl -sf -o /dev/null --max-time 60 http://127.0.0.1:3000/api/apps; do sleep 2; done
  echo '[aura] boot: shell warmed up' ) &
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
ASTRO_DEV_BACKGROUND=0 exec pnpm --filter @aura/shell dev --host 0.0.0.0 --ignore-lock
