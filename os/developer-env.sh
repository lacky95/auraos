#!/bin/sh
# D117.6 (RQ4) and D117.7 (RQ3), owner option 1: the Developer layout's two deployment decisions, kept in
# the checkout's gitignored .env (the Normal layout keeps the same two in aura/release/compose.env, written
# by os/release-ctl.sh). docker-compose.yml requires both (${VAR:?}): a missing value refuses the start,
# it never falls back to all interfaces or to PRoot.
#   AURA_BIND        the address the shell's port 3000 is published on: 127.0.0.1 (this host only),
#                    0.0.0.0 (all interfaces) or one IPv4 address
#   AURA_PROOT_HOST  true|false: the PRoot runtime on this host. true: the shell runs with SYS_PTRACE and
#                    seccomp unconfined (weakened). false: COMPOSE_FILE adds docker-compose.no-proot.yml
#                    (Docker's default seccomp profile and capabilities), so a plain `docker compose up` keeps it.
#   AURA_BIND6       optional: port 3000 on IPv6 as well (COMPOSE_FILE adds docker-compose.ipv6.yml). Only the
#                    IPv6 counterpart of AURA_BIND (:: with 0.0.0.0, ::1 with 127.0.0.1), never more exposure than
#                    the IPv4 decision. Recorded only from evidence: an install from before D117.6 published
#                    "3000:3000" (IPv4 and IPv6); `record` keeps both families (R4 deploy package B4).
# No secrets go into this file.
#
#   write  --dir DIR --bind ADDR --proot true|false   a fresh install (install.sh --developer). A value already
#                                                     recorded is never changed here: an explicit change is an
#                                                     edit of .env, then a recreate.
#   record --dir DIR [--container NAME]               an install from before D117.6: records what its running shell
#                                                     has (docker inspect: the published address of 3000/tcp and
#                                                     AURA_USE_PROOT) before the first compose up of a
#                                                     docker-compose.yml that needs them, and AURA_BIND6 when that
#                                                     shell publishes 3000 on IPv6 too (also when the two are already
#                                                     recorded). Nothing to do when everything is recorded. Refuses
#                                                     when it cannot tell (no container, an ambiguous binding): the
#                                                     operator then runs `write`.
#                                                     The shell: --container, else (D121, .env records
#                                                     AURA_SYSTEM_ID) the one container labelled as this
#                                                     installation's shell, else aura-shell.
#   check  --dir DIR                                  exit 0 when both are recorded, valid and consistent
#
# Every write is logged on stdout and as a comment line in .env (when, what, from where).
# Exit codes: 0 ok · 1 refused (missing, invalid, inconsistent, cannot tell) · 64 usage.
set -eu

die() { echo "developer-env: $2" >&2; exit "$1"; }
usage() { sed -n '2,34p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 64; }

[ $# -ge 1 ] || usage
CMD=$1; shift
DIR= BIND= PROOT= CONTAINER=${AURA_SHELL_CONTAINER:-}
while [ $# -gt 0 ]; do
  case $1 in
    --dir) DIR=${2:?}; shift ;;
    --bind) BIND=${2:?}; shift ;;
    --proot) PROOT=${2:?}; shift ;;
    --container) CONTAINER=${2:?}; shift ;;
    *) usage ;;
  esac
  shift
done
[ -n "$DIR" ] && [ -d "$DIR" ] || die 64 "--dir must name the checkout"
ENV="$DIR/.env"
IPV6_FILE=docker-compose.ipv6.yml

# The IPv6 counterpart of an IPv4 bind (same exposure): all interfaces, or loopback; none for one address.
v6_of() { case $1 in 0.0.0.0) echo '::' ;; 127.0.0.1) echo '::1' ;; *) echo '' ;; esac; }

valid_bind() {
  printf '%s' "$1" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || return 1
  for o in $(printf '%s' "$1" | tr . ' '); do [ "$o" -le 255 ] || return 1; done
}
valid_proot() { [ "$1" = true ] || [ "$1" = false ]; }
# The last assignment of a key in .env (compose reads the same), empty when there is none.
get() { [ -f "$ENV" ] && sed -n "s/^$1=//p" "$ENV" | tail -1 || true; }
put() { printf '%s=%s\n' "$1" "$2" >> "$ENV"; }
stamp() { date -u +%Y-%m-%dT%H:%M:%SZ; }
describe() {
  printf 'port %s, PRoot %s' "$([ "$1" = 0.0.0.0 ] && echo 'all interfaces (0.0.0.0)' || echo "$1")" \
    "$([ "$2" = true ] && echo 'on (weakened: SYS_PTRACE, seccomp unconfined)' || echo off)"
}

# Both recorded, valid, and PRoot off really drops the PRoot privileges (COMPOSE_FILE names the overlay).
check() {
  b=$(get AURA_BIND); p=$(get AURA_PROOT_HOST)
  [ -n "$b" ] && [ -n "$p" ] || { echo "developer-env: $ENV does not record AURA_BIND and AURA_PROOT_HOST (D117.6/D117.7)" >&2; return 1; }
  valid_bind "$b" || { echo "developer-env: AURA_BIND=$b in $ENV is not an IPv4 address" >&2; return 1; }
  valid_proot "$p" || { echo "developer-env: AURA_PROOT_HOST=$p in $ENV is not true or false" >&2; return 1; }
  if [ "$p" = false ]; then
    case ":$(get COMPOSE_FILE):" in *:docker-compose.no-proot.yml:*) ;; *)
      echo "developer-env: AURA_PROOT_HOST=false but COMPOSE_FILE in $ENV does not add docker-compose.no-proot.yml (the shell would keep SYS_PTRACE)" >&2; return 1 ;;
    esac
  fi
  b6=$(get AURA_BIND6)
  case ":$(get COMPOSE_FILE):" in *:$IPV6_FILE:*) v6file=1 ;; *) v6file=0 ;; esac
  if [ -n "$b6" ]; then
    [ "$b6" = "$(v6_of "$b")" ] || { echo "developer-env: AURA_BIND6=$b6 in $ENV is not the IPv6 counterpart of AURA_BIND=$b (:: with 0.0.0.0, ::1 with 127.0.0.1): it would expose more than the IPv4 decision" >&2; return 1; }
    [ "$v6file" = 1 ] || { echo "developer-env: AURA_BIND6=$b6 but COMPOSE_FILE in $ENV does not add $IPV6_FILE (IPv6 would not be published)" >&2; return 1; }
  elif [ "$v6file" = 1 ]; then
    echo "developer-env: COMPOSE_FILE in $ENV adds $IPV6_FILE but AURA_BIND6 is not recorded" >&2; return 1
  fi
  return 0
}

# The COMPOSE_FILE a recorded decision needs (the overlays in a fixed order, a host override last), or empty when
# docker-compose.yml alone does. COMPOSE_FILE replaces compose's automatic docker-compose.override.yml: one in use
# is named here too.
compose_files() { # proot bind6
  [ "$1" = false ] || [ -n "$2" ] || return 0
  files=docker-compose.yml
  [ "$1" = false ] && files=$files:docker-compose.no-proot.yml
  [ -n "$2" ] && files=$files:$IPV6_FILE
  [ -f "$DIR/docker-compose.override.yml" ] && files=$files:docker-compose.override.yml
  echo "$files"
}

# Records AURA_BIND6 (the shell publishes 3000 on IPv6 too) on a .env whose other values are recorded already.
record_bind6() { # bind6 source
  b=$(get AURA_BIND); p=$(get AURA_PROOT_HOST)
  [ "$1" = "$(v6_of "$b")" ] || die 1 "$2 publishes 3000 on $1, not the IPv6 counterpart of the recorded AURA_BIND=$b: record it explicitly"
  cf=$(get COMPOSE_FILE)
  if [ -n "$cf" ]; then
    case ":$cf:" in *:$IPV6_FILE:*) ;; *) die 1 "$ENV records COMPOSE_FILE=$cf: add $IPV6_FILE to it (after docker-compose.yml) and AURA_BIND6=$1 explicitly, then recreate" ;; esac
  fi
  printf '# %s %s: IPv6 %s as well (D117.6 IPv6 counterpart, os/developer-env.sh)\n' "$(stamp)" "$2" "$1" >> "$ENV"
  put AURA_BIND6 "$1"
  if [ -z "$cf" ]; then
    echo '# COMPOSE_FILE: compose then reads only these files; add docker-compose.override.yml here if you start using one' >> "$ENV"
    put COMPOSE_FILE "$(compose_files "$p" "$1")"
  fi
  check || exit 1
  echo "developer-env: recorded IPv6 $1 as well in $ENV ($2)"
}

# Records the values that are missing; a recorded value that differs is refused, never overwritten.
record_values() { # bind proot source [bind6]
  b=$(get AURA_BIND); p=$(get AURA_PROOT_HOST); b6=${4:-}
  [ -z "$b" ] || [ "$b" = "$1" ] || die 1 "$ENV already records AURA_BIND=$b (not $1): change it explicitly in .env, then recreate"
  [ -z "$p" ] || [ "$p" = "$2" ] || die 1 "$ENV already records AURA_PROOT_HOST=$p (not $2): change it explicitly in .env, then recreate"
  if [ -n "$b" ] && [ -n "$p" ]; then check; echo "developer-env: already recorded: $(describe "$b" "$p")"; return 0; fi
  [ -z "$(get AURA_BIND6)" ] || b6=
  [ -f "$ENV" ] || { (umask 022; : > "$ENV"); }
  printf '# %s %s: %s%s (D117.6/D117.7, os/developer-env.sh)\n' "$(stamp)" "$3" "$(describe "$1" "$2")" "${b6:+, IPv6 $b6 as well}" >> "$ENV"
  [ -n "$b" ] || put AURA_BIND "$1"
  [ -n "$p" ] || put AURA_PROOT_HOST "$2"
  [ -z "$b6" ] || put AURA_BIND6 "$b6"
  files=$(compose_files "$2" "$b6")
  if [ -n "$files" ] && [ -z "$(get COMPOSE_FILE)" ]; then
    echo '# COMPOSE_FILE: compose then reads only these files; add docker-compose.override.yml here if you start using one' >> "$ENV"
    put COMPOSE_FILE "$files"
  fi
  check || exit 1
  echo "developer-env: recorded $(describe "$1" "$2")${b6:+, IPv6 $b6 as well} in $ENV ($3)"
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
    recorded=0; [ -n "$(get AURA_BIND)" ] && [ -n "$(get AURA_PROOT_HOST)" ] && recorded=1
    if [ "$recorded" = 1 ] && [ -n "$(get AURA_BIND6)" ]; then record_values "$(get AURA_BIND)" "$(get AURA_PROOT_HOST)" "-"; exit 0; fi
    CONTAINER=$(shell_container) || exit 1
    if ! docker container inspect "$CONTAINER" >/dev/null 2>&1; then
      # Recorded already: no shell to read an IPv6 binding from leaves it as recorded (IPv4 only, never a default).
      if [ "$recorded" = 1 ]; then record_values "$(get AURA_BIND)" "$(get AURA_PROOT_HOST)" "-"; exit 0; fi
      die 1 "no container $CONTAINER to read the current settings from: record them explicitly (os/developer-env.sh write --dir $DIR --bind <address> --proot true|false)"
    fi
    # The configured bindings of 3000/tcp. HostIp empty = all interfaces, IPv4 AND IPv6 (a "3000:3000" publish);
    # an IPv6 HostIp (`::`, `::1`) is that family only. Exactly one IPv4 address on host port 3000; at most one IPv6
    # address, which must be its counterpart (same exposure).
    pairs=$(docker container inspect -f '{{range $k, $v := .HostConfig.PortBindings}}{{range $v}}{{$k}}|{{.HostIp}}|{{.HostPort}}{{"\n"}}{{end}}{{end}}' "$CONTAINER" \
      | awk -F'|' '$1 == "3000/tcp" { if ($2 == "") { print "4|0.0.0.0|" $3; print "6|::|" $3 } else if ($2 ~ /:/) print "6|" $2 "|" $3; else print "4|" $2 "|" $3 }' | sort -u)
    binds=$(printf '%s\n' "$pairs" | sed -n 's/^4|//p')
    binds6=$(printf '%s\n' "$pairs" | sed -n 's/^6|//p')
    [ "$(printf '%s\n' "$binds" | grep -c .)" = 1 ] && [ "${binds#*|}" = 3000 ] \
      || die 1 "cannot tell the port binding of $CONTAINER (3000/tcp: $(printf '%s' "$pairs" | tr '\n' ' ')): record it explicitly with write"
    bind=${binds%|*}
    valid_bind "$bind" || die 1 "the port binding of $CONTAINER is not an IPv4 address ($bind): record it explicitly with write"
    bind6=
    if [ -n "$binds6" ]; then
      [ "$(printf '%s\n' "$binds6" | grep -c .)" = 1 ] && [ "${binds6#*|}" = 3000 ] && [ "${binds6%|*}" = "$(v6_of "$bind")" ] \
        || die 1 "cannot tell the IPv6 port binding of $CONTAINER (3000/tcp: $(printf '%s' "$pairs" | tr '\n' ' ')): not the counterpart of $bind; record it explicitly"
      bind6=${binds6%|*}
    fi
    if [ "$recorded" = 1 ]; then
      [ -n "$bind6" ] && [ "$bind" = "$(get AURA_BIND)" ] && { record_bind6 "$bind6" "recorded from the container $CONTAINER"; exit 0; }
      record_values "$(get AURA_BIND)" "$(get AURA_PROOT_HOST)" "-"; exit 0
    fi
    # Only AURA_USE_PROOT is read from the container's environment (no other value is printed or kept).
    up=$(docker container inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$CONTAINER" | sed -n 's/^AURA_USE_PROOT=//p' | tail -1)
    [ "$up" = true ] && proot=true || proot=false
    record_values "$bind" "$proot" "recorded from the running container $CONTAINER" "$bind6" ;;
  *) usage ;;
esac
