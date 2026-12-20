#!/bin/sh
# D121 O3 (D-9): the Developer layout's installation identity in the checkout's .env, created ONCE before any
# installation-owned resource exists (`make up` runs this first; install.sh writes the same three lines itself):
#
#   AURA_SYSTEM_ID=<uuid>          the D47 systemId (system.json on the data volume stays authoritative)
#   AURA_SCOPE=<8 hex>             OQ-3: first 8 hex of sha256("aura-scope/1:" + systemId)
#   COMPOSE_PROJECT_NAME=aura-<scope>
#
# Idempotent: a .env that already names a valid identity is kept (a rerun never mints a second one); a scope or
# project that disagrees with its systemId fails closed. A checkout that still has a pre-D121 data volume
# (`<dir>_aura-app-data`) and no identity is refused: its systemId lives in that volume and moves with the D121
# migration (never a fresh id next to old data).
#
# usage: os/install/identity-env.sh [<env file>]   (default: ./.env)
#
# R-4 redeclare (a COPY's own checkout, after `aura system reidentify` on its data volume; `make up` and
# `make identity` never do this):
#
#   os/install/identity-env.sh --redeclare-from --volume <name> [--orphan-runtime --confirm-orphan <previous id>] [<env file>]
#
# reads aura/system.json from volume <name> in a one-off helper container (--network none, read-only; image
# $AURA_HELPER_IMAGE, default aura-base) and rewrites the three lines for ITS systemId, atomically. Refused (exit 3,
# nothing written): an invalid system.json; a volume labelled aura.system-id for another systemId; a container of any
# kind and state labelled for another installation that uses the volume (`docker ps -a --filter volume=<name>`). Also,
# as this may be the original: an UNLABELLED container using the volume (a pre-D121 shell carries no labels), and any
# container (any state), volume or network labelled with the previously declared systemId: --orphan-runtime with
# that systemId (none declared: the volume name) typed again (--confirm-orphan) leaves them behind, listed. Already
# declared: exit 0, nothing written. A daemon that cannot be reached: exit 1. A change between these checks and the
# write is caught at boot by the kernel's identity check and runtime guard.
set -eu
UUID_RE='^[0-9a-f]\{8\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{12\}$'

die() { echo "identity-env: $*" >&2; exit 3; }
usage() { echo "identity-env: $*" >&2; echo "usage: identity-env.sh [<env file>] | identity-env.sh --redeclare-from --volume <name> [--orphan-runtime --confirm-orphan <previous systemId>] [<env file>]" >&2; exit 64; }
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi; }
scope_of() { printf 'aura-scope/1:%s' "$1" | sha256 | cut -c1-8; }
val() { [ -f "$ENV_FILE" ] && sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 || true; }
# The three lines, atomically (tmp + rename in the same directory); every other line of the file is kept.
write_identity() {
  tmp="$ENV_FILE.tmp.$$"
  { [ -f "$ENV_FILE" ] && grep -v '^\(AURA_SYSTEM_ID\|AURA_SCOPE\|COMPOSE_PROJECT_NAME\)=' "$ENV_FILE" || true
    printf 'AURA_SYSTEM_ID=%s\nAURA_SCOPE=%s\nCOMPOSE_PROJECT_NAME=aura-%s\n' "$1" "$2" "$2"; } > "$tmp"
  mv "$tmp" "$ENV_FILE"
}

if [ "${1:-}" = --redeclare-from ]; then
  shift
  VOLUME='' ORPHAN='' CONFIRM_ORPHAN='' ENV_FILE=''
  while [ $# -gt 0 ]; do
    case $1 in
      --volume) [ $# -ge 2 ] || usage "--volume needs a volume name"; VOLUME=$2; shift 2 ;;
      --volume=*) VOLUME=${1#--volume=}; shift ;;
      --orphan-runtime) ORPHAN=1; shift ;;
      --confirm-orphan) [ $# -ge 2 ] || usage "--confirm-orphan needs the previous systemId"; CONFIRM_ORPHAN=$2; shift 2 ;;
      --confirm-orphan=*) CONFIRM_ORPHAN=${1#--confirm-orphan=}; shift ;;
      -*) usage "unknown argument $1" ;;
      *) [ -z "$ENV_FILE" ] || usage "more than one env file"; ENV_FILE=$1; shift ;;
    esac
  done
  ENV_FILE=${ENV_FILE:-.env}
  printf '%s\n' "$VOLUME" | grep -q '^[A-Za-z0-9][A-Za-z0-9_.-]*$' || usage "--redeclare-from needs --volume <name> (the data volume that holds the copy's system.json)"
  docker info >/dev/null 2>&1 || { echo "identity-env: the Docker daemon cannot be reached (nothing was written)" >&2; exit 1; }
  docker volume inspect "$VOLUME" >/dev/null 2>&1 || die "no volume $VOLUME on this daemon (nothing was written)"
  # system.json from the volume: a one-off helper, local image only, no network, read-only root and mount, no
  # capabilities (system.json is 0644 under traversable directories, so root needs no DAC_OVERRIDE).
  sys=$(docker run --rm --pull never --network none --read-only --user 0 --cap-drop ALL --security-opt no-new-privileges \
    -v "$VOLUME:/data:ro" --entrypoint cat "${AURA_HELPER_IMAGE:-aura-base}" /data/aura/system.json 2>/dev/null) \
    || die "cannot read aura/system.json from $VOLUME (helper image ${AURA_HELPER_IMAGE:-aura-base}; nothing was written)"
  ids=$(printf '%s\n' "$sys" | sed -n 's/.*"systemId"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | sort -u)
  [ "$(printf '%s' "$ids" | grep -c .)" = 1 ] && printf '%s\n' "$ids" | grep -q "$UUID_RE" \
    || die "aura/system.json on $VOLUME is not a valid system identity (nothing was written)"
  id=$ids; sc=$(scope_of "$id")
  before=$(val AURA_SYSTEM_ID)
  [ -z "$before" ] || printf '%s\n' "$before" | grep -q "$UUID_RE" || die "$ENV_FILE: AURA_SYSTEM_ID is not a canonical systemId (nothing was written)"
  if [ "$before" = "$id" ]; then
    echo "identity-env: $ENV_FILE already declares systemId $id (scope $sc); nothing to do"
    exit 0
  fi
  holder=$(docker volume inspect -f '{{index .Labels "aura.system-id"}}' "$VOLUME" 2>/dev/null) || die "cannot read the labels of $VOLUME (nothing was written)"
  case $holder in ''|'<no value>'|"$id") ;; *) die "the data volume $VOLUME is labelled aura.system-id=$holder, not $id: a copy never runs on another installation's volume (nothing was written)" ;; esac
  # Containers of ANY kind (shell, instance, sidecar, helper), stopped included, that use this volume.
  users=$(docker ps -a --filter "volume=$VOLUME" --format '{{.ID}} {{.Names}} {{.State}} {{.Label "aura.system-id"}}') \
    || { echo "identity-env: cannot list the containers using $VOLUME (nothing was written)" >&2; exit 1; }
  foreign=$(printf '%s\n' "$users" | awk -v id="$id" 'NF >= 4 && $4 != id && $4 != "<no" { print "  container " $0 }')
  [ -z "$foreign" ] || die "the data volume $VOLUME is used by a container of another installation (this looks like the original; nothing was written):
$foreign"
  # An unlabelled container on this volume may be a pre-D121 original: left behind only with the typed confirmation.
  left=$(printf '%s\n' "$users" | awk -v v="$VOLUME" 'NF >= 1 && (NF < 4 || $4 == "<no") { print "  container " $1 " " $2 " " $3 " (unlabelled, uses " v ")" }')
  left=${left:+$left
}
  if [ -n "$before" ]; then
    for kind in container volume network; do
      case $kind in
        container) out=$(docker ps -a --filter "label=aura.system-id=$before" --format '{{.ID}} {{.Names}} {{.State}}') ;;
        volume) out=$(docker volume ls --filter "label=aura.system-id=$before" --format '{{.Name}}') ;;
        network) out=$(docker network ls --filter "label=aura.system-id=$before" --format '{{.Name}}') ;;
      esac || { echo "identity-env: cannot list ${kind}s (docker; nothing was written)" >&2; exit 1; }
      left="$left$(printf '%s\n' "$out" | sed -n "s/^\(..*\)$/  $kind \1/p")
"
    done
  fi
  left=$(printf '%s' "$left" | grep . || true)
  if [ -n "$left" ]; then
    if [ -n "$before" ]; then confirm=$before whose="labelled with the previously declared systemId $before" what="the previously declared systemId"
    else confirm=$VOLUME whose="of no declared installation using $VOLUME" what="none declared: the volume name"; fi
    [ -n "$ORPHAN" ] || die "resources $whose exist: this may be the ORIGINAL installation (nothing was written). Reidentify and redeclare the copy instead, or remove them, or pass --orphan-runtime --confirm-orphan $confirm to leave them behind:
$left"
    [ "$CONFIRM_ORPHAN" = "$confirm" ] || die "--orphan-runtime needs the typed confirmation --confirm-orphan $confirm ($what; nothing was written)"
    echo "identity-env: --orphan-runtime: leaving behind (never touched by this installation again):
$left" >&2
  fi
  write_identity "$id" "$sc"
  echo "identity-env: redeclared systemId $id (scope $sc, project aura-$sc) in $ENV_FILE${before:+; was $before}"
  exit 0
fi
case ${1:-} in -*) usage "unknown argument $1" ;; esac
ENV_FILE=${1:-.env}

id=$(val AURA_SYSTEM_ID)
if [ -n "$id" ]; then
  printf '%s\n' "$id" | grep -q "$UUID_RE" || die "$ENV_FILE: AURA_SYSTEM_ID is not a canonical systemId"
  sc=$(scope_of "$id")
  [ -z "$(val AURA_SCOPE)" ] || [ "$(val AURA_SCOPE)" = "$sc" ] || die "$ENV_FILE: AURA_SCOPE disagrees with AURA_SYSTEM_ID (expected $sc)"
  [ -z "$(val COMPOSE_PROJECT_NAME)" ] || [ "$(val COMPOSE_PROJECT_NAME)" = "aura-$sc" ] || die "$ENV_FILE: COMPOSE_PROJECT_NAME must be aura-$sc"
  [ "$(val AURA_SCOPE)" = "$sc" ] && [ "$(val COMPOSE_PROJECT_NAME)" = "aura-$sc" ] && exit 0
else
  legacy="$(basename "$(pwd)" | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9_-')_aura-app-data"
  if docker volume inspect "$legacy" >/dev/null 2>&1; then
    die "this checkout has a pre-D121 data volume ($legacy) and no identity in $ENV_FILE: run the D121 migration, which keeps its systemId (nothing was changed)"
  fi
  if [ -r /proc/sys/kernel/random/uuid ]; then id=$(cat /proc/sys/kernel/random/uuid); else id=$(uuidgen); fi
  id=$(printf '%s' "$id" | tr 'A-F' 'a-f')
  printf '%s\n' "$id" | grep -q "$UUID_RE" || die "could not mint a systemId"
  sc=$(scope_of "$id")
fi
write_identity "$id" "$sc"
echo "identity-env: systemId $id (scope $sc, project aura-$sc) in $ENV_FILE"
