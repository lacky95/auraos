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
set -eu
ENV_FILE=${1:-.env}
UUID_RE='^[0-9a-f]\{8\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{12\}$'

die() { echo "identity-env: $*" >&2; exit 3; }
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi; }
scope_of() { printf 'aura-scope/1:%s' "$1" | sha256 | cut -c1-8; }
val() { [ -f "$ENV_FILE" ] && sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 || true; }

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
tmp="$ENV_FILE.tmp.$$"
{ [ -f "$ENV_FILE" ] && grep -v '^\(AURA_SYSTEM_ID\|AURA_SCOPE\|COMPOSE_PROJECT_NAME\)=' "$ENV_FILE" || true
  printf 'AURA_SYSTEM_ID=%s\nAURA_SCOPE=%s\nCOMPOSE_PROJECT_NAME=aura-%s\n' "$id" "$sc" "$sc"; } > "$tmp"
mv "$tmp" "$ENV_FILE"
echo "identity-env: systemId $id (scope $sc, project aura-$sc) in $ENV_FILE"
