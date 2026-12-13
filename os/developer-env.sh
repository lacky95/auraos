#!/bin/sh
# D117.6 (RQ4) and D117.7 (RQ3), owner option 1: the Developer layout's two deployment decisions, kept in
# the checkout's gitignored .env (the Normal layout keeps the same two in aura/release/compose.env, written
# by os/release-ctl.sh). docker-compose.yml requires both (${VAR:?}): a missing value refuses the start,
# it never falls back to all interfaces or to PRoot.
#   AURA_BIND        the address the shell's port 3000 is published on: 127.0.0.1 (this host only),
#                    0.0.0.0 (all interfaces) or one IPv4 address. One exception (owner B4 option a, 2026-12-13,
#                    D117.6 amended for this migration case only): `record --legacy-families` (only the D121
#                    migration, os/release/migrate-d121.mjs, passes it) from a legacy shell whose only binding
#                    of 3000/tcp had an empty HostIp (both address families) records AURA_BIND= (empty) together
#                    with AURA_BIND_LEGACY=all-families; compose then publishes 3000:3000 on both families, exactly
#                    as before, never wider. `write` never records it; an empty AURA_BIND without that marker is refused.
#   AURA_PROOT_HOST  true|false: the PRoot runtime on this host. true: the shell runs with SYS_PTRACE and
#                    seccomp unconfined (weakened). false: COMPOSE_FILE adds docker-compose.no-proot.yml
#                    (Docker's default seccomp profile and capabilities), so a plain `docker compose up` keeps it.
# No secrets go into this file.
#
#   write  --dir DIR --bind ADDR --proot true|false   a fresh install (install.sh --developer). A value already
#                                                     recorded is never changed here: an explicit change is an
#                                                     edit of .env, then a recreate.
#   record --dir DIR [--container NAME] [--legacy-families]
#                                                     an install from before D117.6: records what its running shell
#                                                     has (docker inspect: the published address of 3000/tcp and
#                                                     AURA_USE_PROOT) before the first compose up of a
#                                                     docker-compose.yml that needs them. Nothing to do when both
#                                                     are recorded. Refuses when it cannot tell (no container, an
#                                                     ambiguous binding): the operator then runs `write`.
#                                                     The shell: --container, else (D121, .env records
#                                                     AURA_SYSTEM_ID) the one container labelled as this
#                                                     installation's shell, else aura-shell.
#   check  --dir DIR                                  exit 0 when both are recorded, valid and consistent
#
# Every write is logged on stdout and as a comment line in .env (when, what, from where).
# Exit codes: 0 ok · 1 refused (missing, invalid, inconsistent, cannot tell) · 64 usage.
set -eu

die() { echo "developer-env: $2" >&2; exit "$1"; }
usage() { sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 64; }

[ $# -ge 1 ] || usage
CMD=$1; shift
DIR= BIND= PROOT= CONTAINER=${AURA_SHELL_CONTAINER:-} LEGACY_FAMILIES=
while [ $# -gt 0 ]; do
  case $1 in
    --dir) DIR=${2:?}; shift ;;
    --bind) BIND=${2:?}; shift ;;
    --proot) PROOT=${2:?}; shift ;;
    --container) CONTAINER=${2:?}; shift ;;
    --legacy-families) LEGACY_FAMILIES=1; shift; continue ;;
    *) usage ;;
  esac
  shift
done
[ -n "$DIR" ] && [ -d "$DIR" ] || die 64 "--dir must name the checkout"
# docker-compose.yml relabels the checkout bind (`.:/workspace:z`, SELinux F1): the checkout must be a directory of
# its own, never the filesystem root, a system directory, /root, /home or a whole home (its ~/.ssh, keys and tokens
# would get the shared container label). Docker refuses some of these itself; this refuses all of them first.
REAL=$(cd "$DIR" && pwd -P) || die 64 "--dir must name the checkout"
case "$REAL" in
  /|/bin|/boot|/dev|/etc|/home|/lib|/lib64|/media|/mnt|/opt|/proc|/root|/run|/sbin|/srv|/sys|/tmp|/usr|/var|/var/lib|/var/home) home_like=1 ;;
  /home/*/*|/var/home/*/*) home_like= ;;
  /home/*|/var/home/*) home_like=1 ;;
  *) home_like= ;;
esac
[ -z "$home_like" ] || die 1 "the checkout $REAL is a system or home directory: its bind is relabelled on SELinux hosts (:z); use a directory of its own (e.g. ~/auraos)"
for h in "${HOME:-}" "$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f6)"; do
  [ -n "$h" ] && [ -d "$h" ] && [ "$REAL" = "$(cd "$h" && pwd -P)" ] && die 1 "the checkout $REAL is your home directory: its bind is relabelled on SELinux hosts (:z); use a directory of its own (e.g. ~/auraos)"
done
ENV="$DIR/.env"
NO_PROOT_FILES=docker-compose.yml:docker-compose.no-proot.yml

valid_bind() {
  printf '%s' "$1" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || return 1
  for o in $(printf '%s' "$1" | tr . ' '); do [ "$o" -le 255 ] || return 1; done
}
# B4 (owner option a): the empty legacy bind, recorded only by `record` (both keys present, AURA_BIND empty).
LEGACY_ALL=all-families
has_key() { [ -f "$ENV" ] && grep -q "^$1=" "$ENV"; }
legacy_all() { has_key AURA_BIND && [ -z "$(get AURA_BIND)" ] && [ "$(get AURA_BIND_LEGACY)" = "$LEGACY_ALL" ]; }
# The recorded bind: an address, "-" for the legacy all-families bind, empty when nothing is recorded.
recorded_bind() { if legacy_all; then echo -; else get AURA_BIND; fi; }
valid_proot() { [ "$1" = true ] || [ "$1" = false ]; }
# The last assignment of a key in .env (compose reads the same), empty when there is none.
get() { [ -f "$ENV" ] && sed -n "s/^$1=//p" "$ENV" | tail -1 || true; }
put() { printf '%s=%s\n' "$1" "$2" >> "$ENV"; }
stamp() { date -u +%Y-%m-%dT%H:%M:%SZ; }
describe() {
  printf 'port %s, PRoot %s' "$(case $1 in 0.0.0.0) echo 'all interfaces (0.0.0.0)' ;; -) echo 'all interfaces, IPv4 and IPv6 (empty legacy HostIp, kept as before)' ;; *) echo "$1" ;; esac)" \
    "$([ "$2" = true ] && echo 'on (weakened: SYS_PTRACE, seccomp unconfined)' || echo off)"
}

# Both recorded, valid, and PRoot off really drops the PRoot privileges (COMPOSE_FILE names the overlay).
check() {
  b=$(recorded_bind); p=$(get AURA_PROOT_HOST); m=$(get AURA_BIND_LEGACY)
  # The legacy marker belongs only to an empty AURA_BIND; with an address, or any other value, it is inconsistent.
  [ -z "$m" ] || [ "$b" = - ] || { echo "developer-env: AURA_BIND_LEGACY=$m in $ENV does not go with AURA_BIND=$(get AURA_BIND) (only an empty AURA_BIND recorded from a legacy empty HostIp carries AURA_BIND_LEGACY=$LEGACY_ALL)" >&2; return 1; }
  [ -n "$b" ] && [ -n "$p" ] || { echo "developer-env: $ENV does not record AURA_BIND and AURA_PROOT_HOST (D117.6/D117.7)" >&2; return 1; }
  [ "$b" = - ] || valid_bind "$b" || { echo "developer-env: AURA_BIND=$b in $ENV is not an IPv4 address" >&2; return 1; }
  valid_proot "$p" || { echo "developer-env: AURA_PROOT_HOST=$p in $ENV is not true or false" >&2; return 1; }
  if [ "$p" = false ]; then
    case ":$(get COMPOSE_FILE):" in *:docker-compose.no-proot.yml:*) ;; *)
      echo "developer-env: AURA_PROOT_HOST=false but COMPOSE_FILE in $ENV does not add docker-compose.no-proot.yml (the shell would keep SYS_PTRACE)" >&2; return 1 ;;
    esac
  fi
  return 0
}

# Records the values that are missing; a recorded value that differs is refused, never overwritten.
record_values() { # bind ("-" = the legacy all-families bind) proot source
  b=$(recorded_bind); p=$(get AURA_PROOT_HOST)
  # An AURA_BIND key that is present but empty without the legacy marker (or a stray marker): never a default, never widened.
  if [ -z "$b" ] && { has_key AURA_BIND || [ -n "$(get AURA_BIND_LEGACY)" ]; }; then
    die 1 "$ENV records an empty AURA_BIND or AURA_BIND_LEGACY without the other (D117.6): fix .env explicitly (an IPv4 address in AURA_BIND), then recreate"
  fi
  [ -z "$b" ] || [ "$b" = "$1" ] || die 1 "$ENV already records AURA_BIND=$b (not $1): change it explicitly in .env, then recreate"
  [ -z "$p" ] || [ "$p" = "$2" ] || die 1 "$ENV already records AURA_PROOT_HOST=$p (not $2): change it explicitly in .env, then recreate"
  if [ -n "$b" ] && [ -n "$p" ]; then check; echo "developer-env: already recorded: $(describe "$b" "$p")"; return 0; fi
  [ -f "$ENV" ] || { (umask 022; : > "$ENV"); }
  printf '# %s %s: %s (D117.6/D117.7, os/developer-env.sh)\n' "$(stamp)" "$3" "$(describe "$1" "$2")" >> "$ENV"
  if [ -z "$b" ]; then
    if [ "$1" = - ]; then put AURA_BIND ''; put AURA_BIND_LEGACY "$LEGACY_ALL"; else put AURA_BIND "$1"; fi
  fi
  [ -n "$p" ] || put AURA_PROOT_HOST "$2"
  if [ "$2" = false ] && [ -z "$(get COMPOSE_FILE)" ]; then
    # COMPOSE_FILE replaces compose's automatic docker-compose.override.yml: one in use is named here too.
    files=$NO_PROOT_FILES; [ -f "$DIR/docker-compose.override.yml" ] && files=$files:docker-compose.override.yml
    echo '# COMPOSE_FILE: compose then reads only these files; add docker-compose.override.yml here if you start using one' >> "$ENV"
    put COMPOSE_FILE "$files"
  fi
  check || exit 1
  echo "developer-env: recorded $(describe "$1" "$2") in $ENV ($3)"
}

# The running shell to read from. A D121 scoped install names it aura-<scope>-shell (`aura-shell` is only its
# DNS alias on the installation network, which the docker CLI does not resolve): it is found by the labels
# compose gives it, for this installation's system id only. None labelled = an install from before D121
# (its identity was just written, its shell still runs under the fixed name).
shell_container() {
  [ -z "$CONTAINER" ] || { echo "$CONTAINER"; return 0; }
  sid=$(get AURA_SYSTEM_ID)
  if [ -n "$sid" ]; then
    names=$(docker container ls -a --filter label=aura.managed-by=auraos --filter label=aura.kind=shell \
      --filter "label=aura.system-id=$sid" --format '{{.Names}}' 2>/dev/null | grep . || true)
    case $(printf '%s' "$names" | grep -c .) in
      0) ;;
      1) echo "$names"; return 0 ;;
      *) die 1 "more than one container is labelled as the shell of system $sid ($(printf '%s' "$names" | tr '\n' ' ')): name it with --container" ;;
    esac
  fi
  echo aura-shell
}

case $CMD in
  check)
    check || exit 1
    echo "developer-env: $(describe "$(get AURA_BIND)" "$(get AURA_PROOT_HOST)")" ;;
  write)
    [ -n "$BIND" ] && valid_bind "$BIND" || die 1 "--bind must be an IPv4 address (127.0.0.1 this host only, 0.0.0.0 all interfaces)"
    valid_proot "$PROOT" || die 1 "--proot must be true or false"
    record_values "$BIND" "$PROOT" "install" ;;
  record)
    if [ -n "$(recorded_bind)" ] && [ -n "$(get AURA_PROOT_HOST)" ]; then record_values "$(recorded_bind)" "$(get AURA_PROOT_HOST)" "-"; exit 0; fi
    CONTAINER=$(shell_container) || exit 1
    docker container inspect "$CONTAINER" >/dev/null 2>&1 \
      || die 1 "no container $CONTAINER to read the current settings from: record them explicitly (os/developer-env.sh write --dir $DIR --bind <address> --proot true|false)"
    # The configured bindings of 3000/tcp. Exactly one IPv4 address on host port 3000; an IPv6 binding next to it is
    # not carried over (narrower, as before). B4 (owner option a): when the ONLY binding of 3000/tcp has an empty HostIp
    # (Docker publishes it on both families), it is recorded as the empty legacy bind ("-"): both families, as before.
    raw=$(docker container inspect -f '{{range $k, $v := .HostConfig.PortBindings}}{{range $v}}{{$k}}|{{.HostIp}}|{{.HostPort}}{{"\n"}}{{end}}{{end}}' "$CONTAINER" \
      | awk -F'|' '$1 == "3000/tcp" { print $2 "|" $3 }' | sort -u)
    if [ -n "$LEGACY_FAMILIES" ] && [ "$raw" = "|3000" ]; then binds="-|3000"
    else binds=$(printf '%s\n' "$raw" | awk -F'|' 'NF == 2 { ip = ($1 == "" ? "0.0.0.0" : $1); if (ip !~ /:/) print ip "|" $2 }' | sort -u)
    fi
    [ "$(printf '%s\n' "$binds" | grep -c .)" = 1 ] && [ "${binds#*|}" = 3000 ] \
      || die 1 "cannot tell the port binding of $CONTAINER (3000/tcp: $(printf '%s' "$binds" | tr '\n' ' ')): record it explicitly with write"
    bind=${binds%|*}
    [ "$bind" = - ] || valid_bind "$bind" || die 1 "the port binding of $CONTAINER is not an IPv4 address ($bind): record it explicitly with write"
    # Only AURA_USE_PROOT is read from the container's environment (no other value is printed or kept).
    up=$(docker container inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$CONTAINER" | sed -n 's/^AURA_USE_PROOT=//p' | tail -1)
    [ "$up" = true ] && proot=true || proot=false
    record_values "$bind" "$proot" "recorded from the running container $CONTAINER" ;;
  *) usage ;;
esac
