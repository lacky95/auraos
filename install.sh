#!/bin/sh
# AuraOS installer (Phase 6 stream I, with D94 IC-2; owner answer b).
#
#   sh install.sh [options]          unattended when stdin is not a terminal, or with --yes
#
# Installs AuraOS from a verified Git release. It orchestrates the existing
# mechanisms and holds no build, patch or config logic of its own: the D94
# config is validated and rendered by os/infra/*, releases are verified by
# os/release-verify.mjs (D71), and Normal Mode builds through the release
# builder (os/release/builder.mjs, stream B), which runs in its own small
# runner image (os/release/runner/Dockerfile): the host needs only Docker + Compose. Every helper runs from THIS installer's copy, never from
# the release it is about to install: nothing from a candidate runs before it
# verified.
#
# Order: preflight → config staged (proxy, CA, registries, DNS, mTLS) → source
# fetched through that config → release selected and verified → build → start.
# Nothing is downloaded or built before the config is applied (the only
# exception is the Docker daemon's own pull of the Node base image, which uses
# the daemon's operator-owned proxy/mirror settings, D94 §6.5).
#
# Options:
#   --config FILE            D94 infrastructure config (YAML). None = today's behaviour.
#   --credentials-dir DIR    bootstrap credential files (bootstrap:<name> = DIR/<name>, mode 0600)
#   --state-dir DIR          installer state on the host (default /etc/auraos; outside any checkout)
#   --dir DIR                where the Developer layout's checkout goes (default /opt/auraos)
#   --source URL             the AuraOS Git repository (default https://github.com/lacky95/auraos.git)
#   --channel signed|main    signed (default): signed release tags only; main: the head of the branch main, not
#                            signature-checked (owner opt-in)
#   --line NAME              the release line to install and follow (rc10), or main (default): the version main
#                            recommends, following that version's line from then on. Signed channel only
#   --maturity alpha|beta|stable   the lowest release maturity to install (default alpha for now: the newest
#                            signed release of any maturity; it rises once beta/stable releases exist; every
#                            maturity is signed, owner Phase 8 decision 5)
#   --ref REF                a specific release tag (signed) or ref/commit (main)
#   --trusted-key FILE|ID    pin the release key (a public key file or a key id/fingerprint); repeatable
#   --accept-shipped-key     trust the key(s) shipped with this installer without asking (unattended)
#   --developer              the Developer layout (a git checkout at --dir, today's compose layout)
#   --check-only             run the preflight and stop (no writes)
#   --print-requirements     list what a restricted network must mirror, then stop
#   --keep-bootstrap-credentials   keep <state-dir>/credentials after the install (D94 O3)
#   --node-image IMAGE       the Node image of the helpers and of the release builder's runner (default
#                            node:22.23.5-bookworm from Docker Hub; behind a mirror: <mirror>/library/node:22.23.5-bookworm)
#   --bind ADDR              where the shell's port 3000 is published (D117.6): loopback (127.0.0.1, this host
#                            only), all (0.0.0.0, the network: other devices, an iPad) or an IPv4 address. Asked
#                            when interactive; unattended without it: loopback. Both layouts (Developer: the
#                            checkout's .env, os/developer-env.sh; Normal: compose.env)
#   --proot                  allow the proot runtime on this host (D117.7; the shell then runs with SYS_PTRACE and
#                            seccomp unconfined). Default: off, apps run in containers
#   --yes, --unattended      never ask; refuse instead of prompting
#   --patches DIR|GIT-URL    install-time system patches (D68, Phase 7b): the series (aura-patches.json in
#                            the saved form + patches/) is validated, shown and authorized BEFORE anything
#                            is built; the first release is built with it (locally-modified, based on the
#                            verified release); the series and its git history become the system patch store
#   --patches-ref COMMIT     the pinned series commit (required for a git URL; never a branch)
#   --accept-patches DIGEST  unattended: the series digest the operator authorized (else the install aborts)
#
# Exit codes: 0 ok · 1 install failed · 2 preflight failed · 3 refused (verification, policy) · 64 usage.
set -eu
umask 022

INSTALLER_ROOT=$(cd "$(dirname "$0")" && pwd -P)
HELPER="$INSTALLER_ROOT/os/install/installer.mjs"
BUILDER="$INSTALLER_ROOT/os/release/builder.mjs"
STATE_DIR=/etc/auraos
DIR=/opt/auraos
SOURCE=https://github.com/lacky95/auraos.git
CHANNEL=signed
MATURITY=alpha
REF=
LINE=
MODE=normal
CONFIG=
CRED_DIR=
CHECK_ONLY=0
PRINT_REQ=0
UNATTENDED=0
PATCHES=
PATCHES_REF=
ACCEPT_PATCHES=
BIND=
PROOT_HOST=false
KEEP_CREDS=0
ACCEPT_SHIPPED=0
TRUSTED_KEYS=
BKEYMOUNTS=
NODE_IMAGE=${AURA_INSTALL_NODE_IMAGE:-node:22.23.5-bookworm}
MIN_DOCKER=26.0.0      # volume-subpath mounts (sibling containers)
MIN_COMPOSE=2.24.4     # additional_contexts and build secrets in the rendered overrides
MIN_DISK_GB=${AURA_INSTALL_MIN_DISK_GB:-15}
READY_TIMEOUT=${AURA_INSTALL_READY_TIMEOUT:-2400}

usage() { sed -n '2,/^set -eu/p' "$0" | sed -n '/^# Options:/,/^# Exit/p' | sed 's/^# \{0,1\}//' >&2; exit 64; }
die() { code=$1; shift; say "ERROR: $*"; exit "$code"; }

while [ $# -gt 0 ]; do
  case $1 in
    --config) CONFIG=${2:?}; shift ;;
    --credentials-dir) CRED_DIR=${2:?}; shift ;;
    --state-dir) STATE_DIR=${2:?}; shift ;;
    --dir) DIR=${2:?}; shift ;;
    --source) SOURCE=${2:?}; shift ;;
    --channel) CHANNEL=${2:?}; shift ;;
    --ref) REF=${2:?}; shift ;;
    --line) LINE=${2:?}; shift ;;
    --maturity) MATURITY=${2:?}; shift ;;
    --trusted-key) TRUSTED_KEYS="$TRUSTED_KEYS ${2:?}"; shift ;;
    --accept-shipped-key) ACCEPT_SHIPPED=1 ;;
    --developer) MODE=developer ;;
    --check-only) CHECK_ONLY=1 ;;
    --print-requirements) PRINT_REQ=1 ;;
    --keep-bootstrap-credentials) KEEP_CREDS=1 ;;
    --node-image) NODE_IMAGE=${2:?}; shift ;;
    --bind) BIND=${2:?}; shift ;;
    --proot) PROOT_HOST=true ;;
    --yes|--unattended) UNATTENDED=1 ;;
    --patches) PATCHES=${2:?}; shift ;;
    --patches-ref) PATCHES_REF=${2:?}; shift ;;
    --accept-patches) ACCEPT_PATCHES=${2:?}; shift ;;
    -h|--help) usage ;;
    *) echo "install.sh: unknown option $1" >&2; usage ;;
  esac
  shift
done
[ -t 0 ] || UNATTENDED=1
case $CHANNEL in signed|main) ;; *) echo "install.sh: --channel must be signed or main" >&2; exit 64 ;; esac
case $MATURITY in alpha|beta|stable) ;; *) echo "install.sh: --maturity must be alpha, beta or stable" >&2; exit 64 ;; esac
[ -n "$LINE" ] && [ "$CHANNEL" = main ] && { echo "install.sh: --line is for the signed channel only; the main channel has no release lines" >&2; exit 64; }
if [ -n "$PATCHES" ]; then
  [ "$MODE" = developer ] && { echo "install.sh: --patches is for Normal Mode installs; a Developer install changes AuraOS with git (D68)" >&2; exit 64; }
  case $PATCHES in
    *://*|*@*:*)
      case $PATCHES_REF in
        "") echo "install.sh: --patches <git URL> needs --patches-ref <commit> (a pinned commit, never a branch)" >&2; exit 64 ;;
        *[!0-9a-f]*) echo "install.sh: --patches-ref must be a full commit hash (40 hex), not a branch or tag" >&2; exit 64 ;;
      esac
      [ ${#PATCHES_REF} -eq 40 ] || { echo "install.sh: --patches-ref must be a full commit hash (40 hex)" >&2; exit 64; } ;;
    *) [ -d "$PATCHES" ] || { echo "install.sh: --patches $PATCHES is not a directory" >&2; exit 64; } ;;
  esac
elif [ -n "$PATCHES_REF$ACCEPT_PATCHES" ]; then
  echo "install.sh: --patches-ref and --accept-patches go with --patches" >&2; exit 64
fi
# D117.6: the bind address, validated before anything happens (never a silent fallback to all interfaces).
bind_addr() {
  case $1 in loopback) echo 127.0.0.1 ;; all) echo 0.0.0.0 ;; *) echo "$1" ;; esac
}
valid_bind() {
  printf '%s' "$1" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || return 1
  for o in $(printf '%s' "$1" | tr . ' '); do [ "$o" -le 255 ] || return 1; done
}
if [ -n "$BIND" ]; then
  BIND=$(bind_addr "$BIND")
  valid_bind "$BIND" || { echo "install.sh: --bind must be loopback, all or an IPv4 address" >&2; exit 64; }
fi

# ── output: everything also goes to a log, redacted ─────────────────────────
TMP=$(mktemp -d "${TMPDIR:-/tmp}/auraos-install.XXXXXX")
chmod 700 "$TMP"
LOG="$TMP/install.log"
: > "$LOG"
TS=$(date -u +%Y%m%dT%H%M%SZ)
cleanup() {
  rc=$?
  # Per-build secret material never outlives the run (D94 §6.3).
  rm -rf "$TMP/net" "$STATE_DIR/rendered/secrets" "$STATE_DIR/compose.secrets.yml" 2>/dev/null || true
  if [ "$CHECK_ONLY" = 0 ] && [ "$PRINT_REQ" = 0 ] && [ -d "$STATE_DIR" ] && [ -w "$STATE_DIR" ]; then
    mkdir -p "$STATE_DIR/logs" && chmod 700 "$STATE_DIR/logs" && cp "$LOG" "$STATE_DIR/logs/install-$TS.log" 2>/dev/null \
      && chmod 600 "$STATE_DIR/logs/install-$TS.log" && echo "log: $STATE_DIR/logs/install-$TS.log"
  fi
  rm -rf "$TMP"
  exit $rc
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# The generic redactor (URL userinfo, Authorization headers, npm auth, PEM keys).
# No secret is ever passed on a command line here, so this is a second line of defence.
redact() {
  sed -e 's#\([A-Za-z][A-Za-z0-9+.-]*://\)[^/@[:space:]:]*:[^/@[:space:]]*@#\1***@#g' \
      -e 's#\([Pp]roxy-[Aa]uthorization:[[:space:]]*\)[^[:space:]].*#\1***#' \
      -e 's#\([Aa]uthorization:[[:space:]]*\)[^[:space:]].*#\1***#' \
      -e 's#\(_auth[A-Za-z]*[[:space:]]*=[[:space:]]*\)[^[:space:]]*#\1***#' \
      -e '/-----BEGIN [A-Z ]*PRIVATE KEY-----/,/-----END [A-Z ]*PRIVATE KEY-----/c\
[private key redacted]'
}
say() { printf '%s\n' "$*" | redact | tee -a "$LOG"; }
# Runs a command; output (redacted) to the log only; returns its status.
logged() { { "$@" 2>&1; echo $? > "$TMP/.rc"; } | redact >> "$LOG"; return "$(cat "$TMP/.rc")"; }

FAILS=0
ok() { say "  ok    $*"; }
warn() { say "  warn  $*"; }
# check_fail CATEGORY ENDPOINT FIX: what failed, where, and what to do.
check_fail() { FAILS=$((FAILS + 1)); say "  FAIL  [$1] $2"; say "        fix: $3"; }

ver_ge() { awk -v a="${1#v}" -v b="$2" 'BEGIN { split(a, x, /[.+~-]/); split(b, y, /[.+~-]/); for (i = 1; i <= 3; i++) { if (x[i] + 0 > y[i] + 0) exit 0; if (x[i] + 0 < y[i] + 0) exit 1 } exit 0 }'; }

for p in "$STATE_DIR" "$DIR" "$CONFIG" "$CRED_DIR" "$INSTALLER_ROOT"; do
  case $p in *[[:space:]]*) die 64 "paths with whitespace are not supported: '$p'" ;; esac
done
abspath() { case $1 in /*) printf '%s' "$1" ;; *) printf '%s/%s' "$(pwd -P)" "$1" ;; esac; }
[ -n "$CONFIG" ] && CONFIG=$(abspath "$CONFIG")
[ -n "$CRED_DIR" ] && CRED_DIR=$(abspath "$CRED_DIR")
STATE_DIR=$(abspath "$STATE_DIR")
DIR=$(abspath "$DIR")

# ── the helper runtime: host node >= 20, else a --network none node container ─
NODE_MODE=
HMOUNTS="-v $INSTALLER_ROOT:$INSTALLER_ROOT:ro"
hmount() { case " $HMOUNTS " in *" -v $1:$1"*) ;; *) HMOUNTS="$HMOUNTS -v $1:$1${2:+:$2}" ;; esac; }
helper() {
  if [ "$NODE_MODE" = host ]; then
    node "$HELPER" "$@"
  else
    # shellcheck disable=SC2086
    docker run --rm -i --network none --user "$(id -u):$(id -g)" -e HOME=/tmp $HMOUNTS "$NODE_IMAGE" node "$HELPER" "$@"
  fi
}

# Running or stopped shells of any D121 installation on this daemon (by label, never by name).
other_shells() { docker ps -a --filter label=aura.kind=shell --filter label=aura.managed-by=auraos --format '{{.Names}}' 2>/dev/null | tr '\n' ' ' | sed 's/ $//'; }

# Docker pull diagnosis (D94 §6.5): the daemon's own trust, proxy and login are operator-owned.
pull_diagnosis() {
  case $(cat "$1") in
    *x509*|*certificate*) echo "the Docker daemon does not trust the registry's CA: add it to /etc/docker/certs.d/<registry>/ca.crt on the host" ;;
    *unauthorized*|*authentication*|*denied*) echo "the registry refused the daemon: docker login <registry> on the host, or mirror the image" ;;
    *timeout*|*"i/o timeout"*|*"no such host"*|*"connection refused"*) echo "the daemon cannot reach the registry: configure its proxy (systemd drop-in) or registry-mirrors in /etc/docker/daemon.json" ;;
    *) echo "see the daemon's message in the log; mirror the image and set registries.oci.mirrors or the daemon's registry-mirrors" ;;
  esac
}

# The Node image is pulled before the config is read, so its mirrors can't apply: the ways out (D94 §6.5).
node_image_fix() {
  tail -5 "$LOG" > "$TMP/pull"
  echo "$(pull_diagnosis "$TMP/pull"); or name it on your mirror: --node-image <your mirror>/library/${NODE_IMAGE##*/} (this pull happens before --config applies: registries.oci.mirrors does not reach it, a registry mirror of the Docker daemon does)"
}

# An AuraOS from before the named installations (0.0.x, container aura-shell): what is true for it, in one place.
LEGACY_ADVICE="This installer installs fresh only. Removing the container is not an upgrade: a new installation starts without your apps and data. The upgrade from 0.0.x is done with the migration tool (os/release/migrate-d121.mjs) and is not a self-service step yet: keep this installation as it is until the release notes give the steps"

# ── 1. preflight ─────────────────────────────────────────────────────────────
preflight() {
  say "AuraOS installer: preflight"
  for t in docker git curl tar; do
    if command -v "$t" >/dev/null 2>&1; then ok "$t found"; else check_fail tools "$t" "install $t with the host's package manager"; fi
  done
  command -v docker >/dev/null 2>&1 || return 0
  if ! docker info >"$TMP/dinfo" 2>&1; then
    case $(cat "$TMP/dinfo") in
      *"permission denied"*) check_fail docker "the Docker socket" "run as root, or add this user to the docker group" ;;
      *) check_fail docker "the Docker daemon" "start Docker (systemctl start docker) and check DOCKER_HOST" ;;
    esac
    return 0
  fi
  ok "Docker daemon reachable"
  if docker container inspect aura-shell >/dev/null 2>&1; then
    warn "an AuraOS shell (container aura-shell) already exists on this host: an install refuses. $LEGACY_ADVICE"
  elif [ -n "$(other_shells)" ]; then
    warn "an AuraOS installation (a shell labelled aura.kind=shell) already runs on this Docker daemon: an install refuses (several installations per daemon come with the beta, D121 D-14)"
  fi
  v=$(docker version -f '{{.Server.Version}}' 2>/dev/null || echo 0)
  if ver_ge "$v" "$MIN_DOCKER"; then ok "Docker Engine $v"; else check_fail docker "Docker Engine $v" "upgrade to Docker Engine >= $MIN_DOCKER (volume-subpath mounts)"; fi
  v=$(docker compose version --short 2>/dev/null || echo 0)
  if ver_ge "$v" "$MIN_COMPOSE"; then ok "Docker Compose $v"; else check_fail docker "Docker Compose $v" "install the compose plugin >= $MIN_COMPOSE"; fi
  if docker buildx version >/dev/null 2>&1; then ok "buildx (BuildKit)"; else check_fail docker "buildx" "install the buildx plugin: BuildKit secret mounts keep credentials out of image layers"; fi
  root=$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || true)
  if [ -n "$root" ] && avail=$(df -Pk "$root" 2>/dev/null | awk 'NR==2 {print $4}') && [ -n "$avail" ]; then
    if [ "$avail" -ge $((MIN_DISK_GB * 1024 * 1024)) ]; then ok "disk: $((avail / 1024 / 1024)) GB free for Docker"
    else check_fail disk "$root" "free at least $MIN_DISK_GB GB for the images and the first build"; fi
  else
    warn "disk: could not read the free space of Docker's root dir (remote daemon?)"
  fi
  for d in "$STATE_DIR" "$DIR"; do
    p=$d; while [ ! -d "$p" ]; do p=$(dirname "$p"); done
    if [ -w "$p" ]; then ok "writable: $d"; else check_fail permissions "$d" "run as root, or choose --state-dir/--dir under a writable path"; fi
  done

  # The helper runtime (validation, verification) before anything uses it.
  if command -v node >/dev/null 2>&1 && node -e 'process.exit(+process.versions.node.split(".")[0] >= 20 ? 0 : 1)' 2>/dev/null; then
    NODE_MODE=host; ok "helper runtime: host node $(node -v)"
  else
    NODE_MODE=docker
    if docker image inspect "$NODE_IMAGE" >/dev/null 2>&1 || logged docker pull "$NODE_IMAGE"; then
      ok "helper runtime: $NODE_IMAGE (no network)"
    else
      check_fail registry "docker pull $NODE_IMAGE" "$(node_image_fix)"
      return 0
    fi
  fi
  if [ "$NODE_MODE" = host ] && ! docker image inspect "$NODE_IMAGE" >/dev/null 2>&1; then
    # The daemon pull check (D94 §6.5) with the base image the build needs anyway.
    if logged docker pull "$NODE_IMAGE"; then ok "Docker daemon pulls $NODE_IMAGE"
    else check_fail registry "docker pull $NODE_IMAGE" "$(node_image_fix)"; fi
  fi

  if [ -n "$CONFIG" ]; then
    hmount "$(dirname "$CONFIG")" ro
    [ -n "$CRED_DIR" ] && hmount "$CRED_DIR" ro
    if helper validate --config "$CONFIG" ${CRED_DIR:+--credentials-dir "$CRED_DIR"} >"$TMP/validate" 2>&1; then
      redact < "$TMP/validate" | sed 's/^/        /' | tee -a "$LOG"
      ok "infrastructure config valid"
    else
      redact < "$TMP/validate" | sed 's/^/        /' | tee -a "$LOG"
      check_fail config "$CONFIG" "fix the config or the credential files (see above); nothing was downloaded"
      return 0
    fi
    mkdir -p "$TMP/net"; chmod 700 "$TMP/net"; hmount "$TMP/net"
    helper net-config --config "$CONFIG" ${CRED_DIR:+--credentials-dir "$CRED_DIR"} --out "$TMP/net" >>"$LOG" 2>&1 \
      || { check_fail config "$CONFIG" "the network config could not be rendered (see the log)"; return 0; }
    helper endpoints --config "$CONFIG" > "$TMP/endpoints" 2>>"$LOG" || true
    while IFS="$(printf '\t')" read -r kind url cert; do
      [ -n "$url" ] || continue
      [ "$kind" = proxy ] && continue    # the proxy is exercised by every check through it
      host=$(printf '%s' "$url" | sed -e 's#^[a-z]*://##' -e 's#[/:].*##')
      if command -v getent >/dev/null 2>&1 && ! getent hosts "$host" >/dev/null 2>&1 && ! grep -q '^proxy' "$TMP/net/curlrc"; then
        check_fail dns "$host" "make $host resolvable on the host (corporate DNS), or set network.dns"; continue
      fi
      probe "$kind" "$url" "$cert"
    done < "$TMP/endpoints"
  fi
  # The Git source, through the configured proxy, CA and credentials.
  if git_net ls-remote --exit-code "$SOURCE" refs/heads/main >/dev/null 2>"$TMP/git"; then ok "git source reachable: $SOURCE"
  else check_fail "$(git_category "$TMP/git")" "$SOURCE" "$(git_fix "$TMP/git")$(git_said "$TMP/git")"; fi
  if [ -n "$CONFIG" ]; then
    if helper audit-public --repo "$INSTALLER_ROOT" --config "$CONFIG" >"$TMP/audit" 2>&1; then ok "no public build inputs under publicFallback: deny (or allow)"
    else redact < "$TMP/audit" | tee -a "$LOG"; check_fail policy "public build inputs" "add mirrors for them, or set policy.publicFallback: allow"; fi
  fi
}

# git with the per-operation network config (never the operator's own global config).
git_net() {
  if [ -f "$TMP/net/gitconfig" ]; then
    # network.proxy.noProxy: the same list curl's probes get (curlrc `noproxy`); git hands NO_PROXY to libcurl as
    # CURLOPT_NOPROXY, so a host the preflight reached directly is also reached directly by git (and the rest
    # still goes through http.proxy). Without a proxy there is no list and nothing changes.
    if [ -s "$TMP/net/noproxy" ]; then
      np=$(head -1 "$TMP/net/noproxy")
      NO_PROXY="$np" no_proxy="$np" GIT_CONFIG_GLOBAL="$TMP/net/gitconfig" GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 git "$@"
      return
    fi
    GIT_CONFIG_GLOBAL="$TMP/net/gitconfig" GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 git "$@"
  else
    GIT_TERMINAL_PROMPT=0 git "$@"
  fi
}
git_category() {
  case $(cat "$1") in
    *"resolve host"*|*"resolve proxy"*) echo dns ;;
    *"SSL certificate"*|*"certificate verify"*|*"self-signed"*|*"self signed"*) echo tls ;;
    *407*) echo proxy-auth ;;
    *"certificate required"*|*"alert"*|*"handshake failure"*) echo mtls ;;
    *401*|*403*|*"Authentication failed"*|*"could not read Username"*) echo credentials ;;
    *"timed out"*|*"Connection refused"*|*"Failed to connect"*) echo network ;;
    *) echo git ;;
  esac
}
git_fix() {
  case $(git_category "$1") in
    dns) echo "the host cannot resolve it: check the host DNS, or use a mirror (registries.git.rewrites)" ;;
    tls) echo "the CA is not trusted: add the corporate CA under trust.caCertificates (TLS verification is never turned off)" ;;
    proxy-auth) echo "proxy authentication failed: check the bootstrap credential of network.proxy.credential" ;;
    mtls) echo "the server wants a client certificate: add it under clientCertificates for this host" ;;
    credentials) echo "the Git server refused the credentials: check registries.git.credential" ;;
    network) echo "no route: set network.proxy, or allow the host through the firewall" ;;
    *) echo "see the log: $(tail -1 "$1" | redact)" ;;
  esac
}
# What git said last (redacted), for every category but the catch-all (which shows it already).
git_said() {
  [ "$(git_category "$1")" = git ] && return 0
  l=$(grep -v '^[[:space:]]*$' "$1" | tail -1 | redact)
  [ -n "$l" ] && printf ' (git: %s)' "$l"
  return 0
}

# probe KIND URL [CLIENT-CERT-NAME]: TLS-verified reachability through the configured proxy.
probe() {
  set -- "$1" "$2" "${3:-}"
  certargs=
  [ -n "$3" ] && certargs="--cert $TMP/net/client-$3.crt --key $TMP/net/client-$3.key"
  # shellcheck disable=SC2086
  code=$(curl -K "$TMP/net/curlrc" -sS -o /dev/null -w '%{http_code}' --max-time 20 $certargs "$2" 2>"$TMP/curl") && rc=0 || rc=$?
  if [ "$code" = 407 ] || grep -q ' 407' "$TMP/curl" 2>/dev/null; then
    check_fail proxy-auth "$2" "the proxy refused the credentials (407): check network.proxy.credential"; return
  fi
  if [ "$rc" = 0 ] && [ "$code" -lt 500 ]; then ok "$1 reachable: $2 (HTTP $code)"; return; fi
  case $rc in
    5) check_fail dns "proxy" "the proxy host does not resolve: check network.proxy" ;;
    6) check_fail dns "$2" "the host does not resolve: check DNS or network.dns" ;;
    7|28) check_fail network "$2" "no connection (refused or timed out): check network.proxy and the firewall" ;;
    35|56) if [ -n "$3" ]; then check_fail mtls "$2" "the TLS handshake failed with client certificate $3: check the certificate, its key and the host list"
           else check_fail mtls "$2" "the TLS handshake failed: the server may require a client certificate (clientCertificates)"; fi ;;
    58) check_fail mtls "$2" "the client certificate or key could not be used: check clientCertificates.$3" ;;
    60|77) check_fail tls "$2" "the server certificate is not trusted: add the corporate CA under trust.caCertificates (never disable TLS verification)" ;;
    *) check_fail "$1" "$2" "HTTP $code / curl $rc: $(redact < "$TMP/curl" | tail -1)" ;;
  esac
}

if [ "$PRINT_REQ" = 1 ]; then
  if command -v node >/dev/null 2>&1; then NODE_MODE=host; else NODE_MODE=docker; fi
  [ -n "$CONFIG" ] && hmount "$(dirname "$CONFIG")" ro
  helper requirements --repo "$INSTALLER_ROOT" ${CONFIG:+--config "$CONFIG"}
  exit $?
fi

preflight
if [ "$FAILS" -gt 0 ]; then
  say ""; say "Preflight failed: $FAILS problem(s). Nothing was installed; fix them and run again (--check-only to iterate)."
  exit 2
fi
say "Preflight passed."
[ "$CHECK_ONLY" = 1 ] && exit 0
# D117.6 (owner Q12, RQ4): the port binding is an explicit deployment decision (both layouts).
if [ -z "$BIND" ]; then
  if [ "$UNATTENDED" = 1 ]; then
    BIND=127.0.0.1
    say "Port binding: this host only (127.0.0.1; unattended default). Other devices need --bind all or --bind <address>."
  else
    printf 'Who may reach AuraOS on port 3000? [1] this host only (127.0.0.1, default)  [2] the network (all interfaces)  or an IPv4 address: ' >/dev/tty
    read -r answer </dev/tty || answer=
    case $answer in ''|1) BIND=127.0.0.1 ;; 2) BIND=0.0.0.0 ;; *) BIND=$answer ;; esac
    valid_bind "$BIND" || die 64 "not a port binding: $BIND (1, 2 or an IPv4 address)"
  fi
fi
# A fresh install only: replacing a running install is an update (or a deliberate removal), not this.
# The pre-D121 shell is named aura-shell; a D121 one is found by its ownership label (never by a name).
docker container inspect aura-shell >/dev/null 2>&1 \
  && die 1 "an AuraOS shell (container aura-shell) already exists on this host: nothing was changed. $LEGACY_ADVICE"
[ -z "$(other_shells)" ] \
  || die 1 "an AuraOS installation already runs on this Docker daemon (shell $(other_shells)): nothing was changed. One installation per daemon in the alpha (D121 D-14). Update that one instead: Settings > About, or aura update where its version has that command. Removing it is not an update"

# ── 2. config before any download or build (D94 §6.2) ───────────────────────
mkdir -p "$STATE_DIR"; chmod 750 "$STATE_DIR"; hmount "$STATE_DIR"
if [ -n "$CONFIG" ]; then
  say "Staging the infrastructure config into $STATE_DIR"
  rm -f "$STATE_DIR/compose.infra.yml" "$STATE_DIR/compose.release-infra.yml"
  helper stage --config "$CONFIG" ${CRED_DIR:+--credentials-dir "$CRED_DIR"} --state-dir "$STATE_DIR" 2>&1 | redact | tee -a "$LOG"
  [ -f "$STATE_DIR/compose.infra.yml" ] || die 1 "staging the config failed (see above)"
fi

[ -n "$CONFIG" ] || rm -f "$STATE_DIR/compose.infra.yml" "$STATE_DIR/compose.release-infra.yml"

# ── 3. release selection and verification (D71, owner answers a and c) ──────
# The trust anchor of a fresh install (owner question m): the keys this installer ships
# (os/release-keys/), or the ones the operator pins with --trusted-key. Either way the operator
# sees every key id and full fingerprint and confirms them; unattended, only an explicit
# --trusted-key or --accept-shipped-key counts as that confirmation.
# key_lines FILE...: "key id / fingerprint" lines for public key files.
key_lines() { helper fingerprint "$@" | sed -n -e 's/.*"keyId": "\([0-9a-f]*\)".*/  key id      \1/p' -e 's/.*"fingerprint": "\([0-9a-f]*\)".*/  fingerprint \1/p'; }
KEYARGS="--keys $INSTALLER_ROOT/os/release-keys"
[ -d "$STATE_DIR/release-keys" ] && KEYARGS="$KEYARGS --keys $STATE_DIR/release-keys"
TRUST_HOW=
if [ "$CHANNEL" = signed ]; then
  if [ -n "$TRUSTED_KEYS" ]; then
    KEYARGS= PINS=
    for k in $TRUSTED_KEYS; do
      if [ -f "$k" ]; then
        # The helper gets the key's directory; the release builder (which reads the same --key path) gets
        # exactly the key file, read-only (BKEYMOUNTS), nothing broader.
        k=$(abspath "$k"); hmount "$(dirname "$k")" ro; BKEYMOUNTS="$BKEYMOUNTS -v $k:$k:ro"
        id=$(helper fingerprint "$k" 2>/dev/null | sed -n 's/.*"keyId": "\([0-9a-f]*\)".*/\1/p')
        [ -n "$id" ] || die 3 "--trusted-key $k is not an Ed25519 public key (PEM)"
        KEYARGS="$KEYARGS --key $k"; PINS="$PINS --pin $id"
        say "Pinned release key from $k (--trusted-key):"
        key_lines "$k" | tee -a "$LOG"
      else
        case $(printf '%s' "$k" | tr -d ': ' | tr 'A-F' 'a-f') in
          *[!0-9a-f]*) die 64 "--trusted-key $k: neither a public key file nor a key id (16 hex) or fingerprint (64 hex)" ;;
        esac
        PINS="$PINS --pin $k"
        say "Pinned release key $k (--trusted-key): it must be one of the keys this installer ships or one in $STATE_DIR/release-keys"
      fi
    done
    KEYARGS="--keys $INSTALLER_ROOT/os/release-keys $KEYARGS $PINS"
    [ -d "$STATE_DIR/release-keys" ] && KEYARGS="--keys $STATE_DIR/release-keys $KEYARGS"
    TRUST_HOW="pinned with --trusted-key"
  else
    n=$(ls "$INSTALLER_ROOT/os/release-keys"/*.pub 2>/dev/null | wc -l)
    [ "$n" -gt 0 ] || die 3 "this installer ships no release key yet: pass --trusted-key <public key file, key id or fingerprint> (the maintainer publishes the key and its fingerprint)"
    say "Release keys shipped with this installer ($INSTALLER_ROOT/os/release-keys):"
    # shellcheck disable=SC2046
    key_lines $(ls "$INSTALLER_ROOT/os/release-keys"/*.pub) | tee -a "$LOG"
    if [ "$ACCEPT_SHIPPED" = 1 ]; then
      say "Trusting the shipped release keys (--accept-shipped-key). Compare the fingerprints above with the ones the maintainer publishes."
      TRUST_HOW="shipped key accepted with --accept-shipped-key"
    else
      [ "$UNATTENDED" = 1 ] && die 3 "unattended install: confirm the trust anchor explicitly with --accept-shipped-key (the key above), or pin a key with --trusted-key <file|key id|fingerprint>"
      printf 'Trust these release keys? Compare the fingerprints with the ones the maintainer publishes. [y/N] ' >/dev/tty
      read -r answer </dev/tty || answer=
      case $answer in y|Y|yes) ;; *) die 3 "release keys not confirmed: nothing was downloaded or installed" ;; esac
      TRUST_HOW="shipped key confirmed interactively"
    fi
  fi
else
  say "WARNING: channel main installs an UNSIGNED revision, the head of the branch main (owner opt-in; provenance upstream-unsigned)."
  say "         Nothing is signature-checked on this channel; security-update flags are ignored (D71)."
  if [ "$UNATTENDED" = 0 ]; then
    printf 'Install an unsigned revision? [y/N] ' >/dev/tty
    read -r answer </dev/tty || answer=
    case $answer in y|Y|yes) ;; *) die 3 "not confirmed" ;; esac
  fi
fi
# One line for the end of the install: what was installed and how it is trusted (never "signed" for main).
release_trust() {
  if [ "$REL_SIGNED" = 1 ]; then printf 'channel signed, %s, signed by key %s (%s)' "${REL_MATURITY:-?}" "$REL_KEYID" "$TRUST_HOW"
  else printf 'channel main, %s, not signed' "$PROV"; fi
}

MIRROR="$STATE_DIR/source.git"
[ -d "$MIRROR" ] || git init -q --bare "$MIRROR"
say "Fetching $SOURCE (channel $CHANNEL${REF:+, ref $REF}$([ "$CHANNEL" = signed ] && [ -z "$REF" ] && echo ", maturity $MATURITY or later"))"
logged git_net -C "$MIRROR" fetch --prune --force --tags --no-recurse-submodules "$SOURCE" '+refs/heads/main:refs/heads/main' '+refs/heads/release/rc*:refs/heads/release/rc*' \
  || die 1 "fetching $SOURCE failed (see the log)"
hmount "$MIRROR" ro
# shellcheck disable=SC2086
helper select --repo "$MIRROR" --channel "$CHANNEL" --maturity "$MATURITY" ${REF:+--ref "$REF"} ${LINE:+--line "$LINE"} $KEYARGS > "$TMP/select" 2>"$TMP/select.err" || true
REL_OK=0 REL_CODE= REL_MATURITY= REL_COMMIT= REL_TREE= REL_VERSION= REL_SIGNED=0 REL_KEYID= REL_PROVENANCE= REL_REF= REL_META_DIGEST= REL_SECURITY= REL_CHAIN= REL_FINGERPRINT= REL_LINE=
while IFS='=' read -r k v; do
  case $k in REL_OK|REL_CODE|REL_COMMIT|REL_TREE|REL_VERSION|REL_SIGNED|REL_KEYID|REL_PROVENANCE|REL_REF|REL_META_DIGEST|REL_SECURITY|REL_CHAIN|REL_FINGERPRINT|REL_CHANNEL|REL_MATURITY|REL_LINE)
    eval "$k=\$v" ;; esac
done < "$TMP/select"
if [ "$REL_OK" != 1 ]; then
  redact < "$TMP/select.err" | tee -a "$LOG"
  die 3 "release verification refused ($REL_CODE): nothing from the candidate was run or built"
fi
if [ "$CHANNEL" = signed ]; then
  say "Verified $REL_MATURITY release ${REL_VERSION} ($REL_REF): commit $REL_COMMIT, tree $REL_TREE"
  say "  signed by key $REL_KEYID${REL_FINGERPRINT:+ (fingerprint $REL_FINGERPRINT)}${REL_CHAIN:+, key chain via $REL_CHAIN}"
  [ -n "$REL_LINE" ] && say "  release line $REL_LINE: updates stay in it (aura update; another one only with aura update --line)"
  redact < "$TMP/select.err" | tee -a "$LOG"
  [ -n "$REL_SECURITY" ] && say "  this is a security update (severity $REL_SECURITY)"
else
  say "Selected unsigned revision $REL_COMMIT ($REL_REF), tree $REL_TREE"
fi

# The record of what was installed (Stage 1b: /data/aura/release/source.json).
PROV=$REL_PROVENANCE
[ "$MODE" = developer ] && PROV=locally-modified
# The handoff inputs that a labelled container reads (source.json for write_data, the patch series for the runner) live
# in their own subdirectory: on a labelling SELinux host only it gets `z` (F7, review L2), never net/ (client keys,
# curlrc), keys/, the log or the rest of $TMP.
HANDOFF="$TMP/handoff"
mkdir -p "$HANDOFF"; chmod 700 "$HANDOFF"
cat > "$HANDOFF/source.json" <<EOF
{"v":1,"url":"$(printf '%s' "$SOURCE" | sed 's#://[^/@]*@#://#')","channel":"$CHANNEL","maturity":"$REL_MATURITY","ref":"$REL_REF","commit":"$REL_COMMIT","gitTree":"$REL_TREE","version":"$REL_VERSION","signed":$([ "$REL_SIGNED" = 1 ] && echo true || echo false),"keyId":"$REL_KEYID","metaDigest":"$REL_META_DIGEST","provenance":"$PROV","mode":"$MODE","installedAt":"$TS","installer":"install.sh"}
EOF

compose_files() {
  printf -- '-f %s/docker-compose.yml' "$1"
  # D117.7: PRoot off drops its privileges (the checkout's .env names the same file in COMPOSE_FILE).
  [ "$PROOT_HOST" = false ] && printf -- ' -f %s/docker-compose.no-proot.yml' "$1"
  [ -f "$STATE_DIR/compose.infra.yml" ] && printf -- ' -f %s/compose.infra.yml' "$STATE_DIR"
  [ -f "$STATE_DIR/compose.secrets.yml" ] && printf -- ' -f %s/compose.secrets.yml' "$STATE_DIR"
  return 0
}
# ── D121 O3: install-time identity (D-9) ──────────────────────────────────────
# The systemId exists BEFORE any installation-owned resource: minted once, journaled in the state dir
# (identity.env) so a retry reuses it, written into the new data volume as aura/system.json by a one-off
# container, and handed to compose as AURA_SYSTEM_ID (a derived reference; system.json stays authoritative,
# a mismatch fails the shell's boot closed). Every installation-owned name is aura-<scope>-<logical>
# (scope = OQ-3 derivation, installer.mjs `identity`): project aura-<scope>, network aura-<scope>-net,
# volumes aura-<scope>-app-data / -node-modules, shell aura-<scope>-shell, image aura-<scope>-shell.
ID_FILE=
SYSTEM_ID=; SCOPE=; P=; VOL=; NET=; SHELL_CTR=
install_identity() {
  ID_FILE="$STATE_DIR/identity.env"
  if [ -f "$ID_FILE" ]; then
    SYSTEM_ID=$(sed -n 's/^AURA_SYSTEM_ID=\([0-9a-f-]*\)$/\1/p' "$ID_FILE")
    [ -n "$SYSTEM_ID" ] || die 3 "$ID_FILE names no valid systemId: fix or remove it (nothing was changed)"
    say "Reusing this install's systemId $SYSTEM_ID ($ID_FILE: a retry never mints a second identity)"
  fi
  helper identity --data "$TMP/no-data" ${SYSTEM_ID:+--volume-label "$SYSTEM_ID"} $([ -z "$SYSTEM_ID" ] && echo --mint) > "$TMP/identity" 2>>"$LOG" \
    || die 3 "the install identity could not be derived (see the log): nothing was changed"
  SYSTEM_ID=$(sed -n 's/^SYSTEM_ID=\([0-9a-f-]*\)$/\1/p' "$TMP/identity")
  SCOPE=$(sed -n 's/^SCOPE=\([0-9a-f]\{8\}\)$/\1/p' "$TMP/identity")
  [ -n "$SYSTEM_ID" ] && [ -n "$SCOPE" ] || die 1 "the install identity is incomplete (see the log)"
  P="aura-$SCOPE"; VOL="aura-$SCOPE-app-data"; NET="aura-$SCOPE-net"; SHELL_CTR="aura-$SCOPE-shell"
  # The journal: written once, before any resource exists; the scoped data volume must agree with it.
  if [ ! -f "$ID_FILE" ]; then
    printf 'AURA_SYSTEM_ID=%s\nAURA_SCOPE=%s\nCOMPOSE_PROJECT_NAME=%s\n' "$SYSTEM_ID" "$SCOPE" "$P" > "$ID_FILE.tmp" && mv "$ID_FILE.tmp" "$ID_FILE" \
      || die 1 "cannot write $ID_FILE"
    ok "systemId $SYSTEM_ID (scope $SCOPE) created before any infrastructure"
  fi
  # A scope held by a resource that is not this installation's fails closed (OQ-3 collision).
  for spec in "container $SHELL_CTR .Config.Labels" "network $NET .Labels" "volume $VOL .Labels"; do
    set -- $spec
    docker "$1" inspect "$2" >/dev/null 2>&1 || continue
    sid=$(docker "$1" inspect -f "{{index $3 \"aura.system-id\"}}" "$2" 2>/dev/null | sed 's/<no value>//')
    [ "$sid" = "$SYSTEM_ID" ] || die 3 "the $1 $2 exists but is not this installation's (aura.system-id '${sid:-none}'): scope collision, nothing was changed (D121 OQ-3)"
  done
}
# Labels of an installation-owned resource (D-11; the same set core ownershipMetadata generates).
own_labels() { printf -- '--label aura.system-id=%s --label aura.managed-by=auraos --label aura.kind=%s --label aura.logical=%s --label aura.contract=1' "$SYSTEM_ID" "$1" "$2"; }
# The shared installation network, labelled (the shell, release-ctl and the runtime join only an owned one).
ensure_network() {
  docker network inspect "$NET" >/dev/null 2>&1 && return 0
  # shellcheck disable=SC2046
  logged docker network create --driver bridge $(own_labels network net) "$NET" || die 1 "cannot create network $NET"
}

# write_data: the first-boot handoff into the installation's data volume (identity, infra seed, mode, source record, log).
write_data() {
  vol="$VOL"
  # shellcheck disable=SC2046
  docker volume inspect "$vol" >/dev/null 2>&1 || logged docker volume create $(own_labels volume app-data) \
    --label com.docker.compose.project="$P" --label com.docker.compose.volume=aura-app-data "$vol" || die 1 "cannot create volume $vol"
  seedargs=
  [ -d "$STATE_DIR/seed" ] && seedargs="--seed $STATE_DIR/seed"
  # D94 IC-5: the bootstrap credentials for the first boot's import into the System Context (then deleted there).
  [ -d "$STATE_DIR/credentials" ] && seedargs="$seedargs --credentials $STATE_DIR/credentials"
  # The Normal layout's runtime override (network.dns), kept on the data volume for os/release-ctl.sh.
  [ "$MODE" = normal ] && [ -f "$STATE_DIR/compose.release-infra.yml" ] && seedargs="$seedargs --release-override $STATE_DIR/compose.release-infra.yml"
  # $HANDOFF (in this run's own mktemp scratch, removed at exit) carries `z`: on a labelling SELinux host the helper
  # (container_t) cannot open the host's user_tmp_t source.json otherwise (vm7 AVC, ADR-selinux F7); what is created in
  # it later (the patch series) inherits the label for the runner's bind. Only that subdirectory is relabelled
  # (review L2). No effect without SELinux.
  # shellcheck disable=SC2086
  logged docker run --rm --network none -e HOME=/tmp -v "$INSTALLER_ROOT:$INSTALLER_ROOT:ro" -v "$STATE_DIR:$STATE_DIR:ro" \
    -v "$HANDOFF:$HANDOFF:ro,z" -v "$vol:/data" "$NODE_IMAGE" node "$HELPER" write-data --data /data $seedargs \
    --system-mode "$MODE" --source-json "$HANDOFF/source.json" --system-id "$SYSTEM_ID" || die 1 "writing the first-boot handoff into $vol failed (see the log; exit 3: the volume holds another systemId)"
}

wait_ready() {
  say "Waiting for the AuraOS kernel (up to $((READY_TIMEOUT / 60)) min; the first build takes a while)"
  start=$(date +%s)
  while :; do
    # Phase 6 K: status.json.kernelReadyAt; before K: the auth status route answers.
    if docker exec "$SHELL_CTR" sh -c 'grep -q "\"kernelReadyAt\": *\"" /data/aura/boot/status.json 2>/dev/null || curl -fsS -o /dev/null http://127.0.0.1:3000/api/auth/status' >/dev/null 2>&1; then
      say "AuraOS is ready."; return 0
    fi
    state=$(docker inspect -f '{{.State.Status}}' "$SHELL_CTR" 2>/dev/null || echo missing)
    case $state in exited|dead|missing) docker logs --tail 40 "$SHELL_CTR" 2>&1 | redact | tee -a "$LOG"; die 1 "the shell container is $state (see above)" ;; esac
    [ $(( $(date +%s) - start )) -lt "$READY_TIMEOUT" ] || die 1 "not ready after $READY_TIMEOUT s: docker logs $SHELL_CTR"
    sleep 10
  done
}

# D94 O3: bootstrap credentials are deleted once the kernel imported them (IC-5) and a build verified.
finish_credentials() {
  [ -d "$STATE_DIR/credentials" ] || return 0
  if [ "$KEEP_CREDS" = 1 ]; then say "Bootstrap credentials kept in $STATE_DIR/credentials (--keep-bootstrap-credentials)."; return 0; fi
  if docker exec "$SHELL_CTR" grep -q '"credentialsImported": *true' /data/aura/boot/status.json 2>/dev/null; then
    rm -rf "$STATE_DIR/credentials"; say "Bootstrap credentials imported by AuraOS and deleted from $STATE_DIR (D94 O3)."
  else
    say "Bootstrap credentials kept in $STATE_DIR/credentials: AuraOS has not reported importing them (the infrastructure config was not applied, or the import failed: aura admin infra doctor). Delete them once it has."
  fi
}

# ── install-time system patches (Phase 7b I, D68 §3) ─────────────────────────
# The series is read and validated by the release builder's own copy of the patch library
# (series-plan, --network none) AFTER the upstream release was verified and BEFORE anything is
# built; the operator authorizes the exact series digest; the store keeps its history.
# The runner (labelled) reads only the patch series, in $HANDOFF (relabelled by write_data, which runs first).
runner() { docker run --rm --network none -e HOME=/tmp -v "$VOL:/data" -v "$INSTALLER_ROOT:$INSTALLER_ROOT:ro" -v "$HANDOFF:$HANDOFF:ro" "$RUNNER_TAG" "$@"; }
install_patches() {
  SDIR="$HANDOFF/patches"
  case $PATCHES in
    *://*|*@*:*)
      say "Fetching the system patch series $PATCHES at $PATCHES_REF (through the install's Git settings)"
      logged git_net clone -q --no-checkout "$PATCHES" "$SDIR" || die 1 "fetching the patch series failed (see the log)"
      logged git -C "$SDIR" checkout -q --detach "$PATCHES_REF" || die 3 "the patch series has no commit $PATCHES_REF"
      PSRC=$(printf '%s' "$PATCHES" | sed 's#://[^/@]*@#://#') ;;
    *)
      mkdir -p "$SDIR/patches"
      found=
      for n in aura-patches.json aura-patches.yaml; do [ -f "$PATCHES/$n" ] && { cp -p "$PATCHES/$n" "$SDIR/"; found=$n; }; done
      [ -n "$found" ] || die 3 "$PATCHES has no aura-patches.json: save the series once with 'aura system patch save' (it writes aura-patches.json), or write aura-patches.json yourself (JSON: v 2, target, base.commit, patches with file, subject, sha256, enabled; Docs: System patches)"
      for p in "$PATCHES"/patches/*.patch; do [ -f "$p" ] && cp -p "$p" "$SDIR/patches/"; done
      PSRC=$(abspath "$PATCHES") ;;
  esac
  chmod -R a+rX "$SDIR"
  prc=0; runner node "$BUILDER" series-plan --series-dir "$SDIR" --commit "$REL_COMMIT" > "$TMP/plan.json" 2>>"$LOG" || prc=$?
  if [ "$prc" != 0 ]; then
    redact < "$TMP/plan.json" | tee -a "$LOG"
    die 3 "the patch series was refused (see above): nothing was built"
  fi
  DIGEST=$(sed -n 's/^  "digest": "\(sha256:[0-9a-f]*\)".*/\1/p' "$TMP/plan.json" | head -1)
  PBASE=$(sed -n '/"base": {/,/}/s/^ *"commit": "\([0-9a-f]*\)".*/\1/p' "$TMP/plan.json" | head -1)
  [ -n "$DIGEST" ] || die 1 "cannot read the series plan (see the log)"
  [ "$PBASE" = "$REL_COMMIT" ] || die 3 "the patch series is based on $PBASE, not on the selected release $REL_COMMIT: rebase it, or select that release with --ref"
  say "System patches to apply on top of the verified release $REL_VERSION ($REL_COMMIT):"
  say "  source  $PSRC${PATCHES_REF:+ @ $PATCHES_REF}"
  node_lines=$(grep -c '"subject"' "$TMP/plan.json" || true)
  sed -n -e 's/^ *"subject": "\(.*\)",$/  patch   \1/p' -e 's/^ *"enabled": false,*$/          (disabled)/p' "$TMP/plan.json" | tee -a "$LOG"
  grep -A1 '"flags": \[' "$TMP/plan.json" | sed -n 's/^ *"\(.*\)"$/  flag    \1/p' | tee -a "$LOG"
  say "  ($node_lines patch file(s); the first release will be locally-modified, based on signed $REL_VERSION, never shown as signed)"
  if grep -q '"changesImages": true' "$TMP/plan.json"; then
    say "  IMAGES  the series changes what the AuraOS images are built from (they are rebuilt from the patched files after your authorization):"
    sed -n '/"imageFiles": \[/,/\]/s/^ *"\([^"]*\)",\{0,1\}$/          \1/p' "$TMP/plan.json" | tee -a "$LOG"
  else
    say "  images  unchanged (the series touches no Dockerfile or os/ file)"
  fi
  say "  series digest $DIGEST"
  HEX=${DIGEST#sha256:}
  if [ -n "$ACCEPT_PATCHES" ]; then
    [ "${ACCEPT_PATCHES#sha256:}" = "$HEX" ] || die 3 "--accept-patches does not match the series digest $DIGEST: nothing was built"
  elif [ "$UNATTENDED" = 1 ]; then
    die 3 "unattended: authorize the series with --accept-patches $DIGEST (remote patch sources are never trusted silently)"
  else
    printf 'Type the first 12 characters of the series digest (%s…) to authorize it: ' "$(printf '%s' "$HEX" | cut -c1-4)" >/dev/tty
    read -r answer </dev/tty || answer=
    [ "$answer" = "$(printf '%s' "$HEX" | cut -c1-12)" ] || die 3 "the patch series was not authorized"
  fi
  irc=0; runner node "$BUILDER" series-import --data-root /data --series-dir "$SDIR" --digest "$DIGEST" --source "$PSRC" \
    ${PATCHES_REF:+--ref "$PATCHES_REF"} --by "operator (install.sh $TS)" > "$TMP/import.json" 2>>"$LOG" || irc=$?
  [ "$irc" = 0 ] || { redact < "$TMP/import.json" | tee -a "$LOG"; die 1 "importing the patch series into the store failed"; }
  SREV=$(sed -n 's/^  "rev": "\([0-9a-f]*\)".*/\1/p' "$TMP/import.json")
  ok "patch series authorized ($DIGEST) and stored as revision $SREV"
  SERIES_ARGS="--series-rev $SREV --expect-series-digest $DIGEST --image-change-approved --mark-installed"
}

# ── 4. build and start ───────────────────────────────────────────────────────
if [ "$MODE" = normal ]; then
  # The one release builder (Phase 6 stream B), THIS installer's copy, run in the builder runner
  # image (node, git, docker CLI + buildx; built from this installer's os/release/runner, base
  # images through the D94 mirrors). It fetches the verified revision from the host mirror into
  # the data volume's own mirror, verifies it again with the same trust (D71), stages it with git
  # archive and checks the staged tree, builds the images (BuildKit, the D94 secrets as secret
  # mounts only), installs and builds in throwaway containers, runs server.mjs --check and
  # writes the read-only release and the first pointer.
  install_identity
  SOCK=/var/run/docker.sock
  case ${DOCKER_HOST:-} in
    "") ;;
    unix://*) SOCK=${DOCKER_HOST#unix://} ;;
    *) die 1 "Normal Mode builds through the local Docker socket; DOCKER_HOST=$DOCKER_HOST is not a unix socket" ;;
  esac
  hmount "$INSTALLER_ROOT" ro
  # shellcheck disable=SC2046
  eval "$(helper runner-plan --root "$INSTALLER_ROOT" --node-image "$NODE_IMAGE" ${CONFIG:+--config "$CONFIG"} | grep -E '^RUNNER_(TAG|NODE|CLI)=[A-Za-z0-9._:/@+-]+$')"
  [ -n "${RUNNER_TAG:-}" ] || die 1 "cannot plan the release builder runner image (see the log)"
  if docker image inspect "$RUNNER_TAG" >/dev/null 2>&1; then
    ok "release builder runner $RUNNER_TAG (present)"
  else
    say "Building the release builder runner $RUNNER_TAG (from $RUNNER_NODE and $RUNNER_CLI)"
    if ! DOCKER_BUILDKIT=1 logged docker buildx build --load -t "$RUNNER_TAG" --build-arg "NODE_IMAGE=$RUNNER_NODE" \
        --build-arg "DOCKER_CLI_IMAGE=$RUNNER_CLI" -f "$INSTALLER_ROOT/os/release/runner/Dockerfile" "$INSTALLER_ROOT/os"; then
      tail -5 "$LOG" > "$TMP/pull"
      die 1 "the release builder runner image could not be built: $(pull_diagnosis "$TMP/pull") (base images $RUNNER_NODE, $RUNNER_CLI; mirror them under registries.oci.mirrors)"
    fi
    ok "release builder runner $RUNNER_TAG built"
  fi
  write_data
  ensure_network
  ok "first-boot handoff written (system-mode normal, source.json${CONFIG:+, infrastructure seed})"
  helper build-inputs --state-dir "$STATE_DIR" ${CONFIG:+--config "$CONFIG"} > "$TMP/infra.json" || die 1 "rendering the build inputs failed"
  SERIES_ARGS=
  [ -n "$PATCHES" ] && install_patches
  BREF=$REL_REF
  [ "$CHANNEL" = main ] && BREF=$REL_COMMIT
  say "Building release $REL_VERSION ($REL_COMMIT) with the release builder (this takes a while)"
  # shellcheck disable=SC2086
  # shellcheck disable=SC2046
  # The builder holds the Docker socket (= host root): like the shell and SelfUpdater's builder it runs unlabelled
  # (`label=disable`, spc_t) on a labelling SELinux host, where container_t could not read the state dir's source
  # mirror (vm7: admin_home_t, silenced by dontaudit; ADR-selinux F8) nor write the socket. No effect without SELinux.
  # TEMPORARY ALPHA COMPATIBILITY (owner-approved E1/E2/E3, 2026-12-07), E2 (release builder): binds the Docker socket, so host root
  # by design; the label exception leaves it SELinux-unconfined (spc_t). Replacement (privileged execution boundary behind ARI
  # or a bootstrap/system interface, no raw socket in the kernel) and retirement criteria: /docs/alpha/security-model
  # "Temporary SELinux label exceptions (E1-E3)"; ADR RUNTIME-HOST-SECURITY-EXTENSIBILITY.md section 8.
  { brc=0; docker run --rm --network none --security-opt label=disable --name "aura-$SCOPE-release-builder" $(own_labels builder release-builder) -e HOME=/tmp \
      -v "$SOCK:/var/run/docker.sock" -v "$VOL:/data" -v "$INSTALLER_ROOT:$INSTALLER_ROOT:ro" \
      -v "$STATE_DIR:$STATE_DIR:ro" -v "$TMP:$TMP:ro" $BKEYMOUNTS "$RUNNER_TAG" \
      node "$BUILDER" build --data-root /data --data-volume "$VOL" --fetch-from "$MIRROR" \
      --channel "$CHANNEL" --maturity "$MATURITY" --ref "$BREF" --expect-commit "$REL_COMMIT" ${REL_LINE:+--line "$REL_LINE"} $KEYARGS \
      --infra "$TMP/infra.json" --first-install $SERIES_ARGS 2>&1 >"$TMP/build.json" || brc=$?; echo "$brc" > "$TMP/.brc"; } | redact | sed 's/^/  /' | tee -a "$LOG"
  rm -rf "$STATE_DIR/rendered/secrets" "$STATE_DIR/compose.secrets.yml"
  brc=$(cat "$TMP/.brc")
  if [ "$brc" != 0 ]; then
    redact < "$TMP/build.json" | tee -a "$LOG"
    [ -n "$PATCHES" ] && say "The system patch store is kept for inspection in the data volume (patches/system); no release is active. Re-run without --patches for an unpatched install (never automatic)."
    [ "$brc" = 3 ] && die 3 "the release builder refused (see above): nothing was installed or started"
    die 1 "the release build failed (see above): nothing was started"
  fi
  REL_ID=$(sed -n 's/^ *"id": "\([^"]*\)".*/\1/p' "$TMP/build.json" | head -1)
  ok "release $REL_ID built (read-only, current)"
  # The Normal layout starts from the release's own compose file and entry script (stream L:
  # docker-compose.release.yml, release-entry.sh) through os/release-ctl.sh `up` in a throwaway
  # container of the release's own shell image: the same command the updater and host recovery
  # use, so a later recreate starts the shell exactly the same way. Everything it needs is on the
  # data volume (compose.env, the D94 runtime override aura/release/compose.infra.yml, the
  # stored config): nothing from this host's state dir.
  REL_IMAGE=$(sed -n 's/^ *"shell": "\([^"]*\)".*/\1/p' "$TMP/build.json" | head -1)
  case $REL_IMAGE in aura-shell:*) ;; *) die 1 "the release builder named no shell image for $REL_ID (see the log)" ;; esac
  say "Starting AuraOS from release $REL_ID (Normal layout, image $REL_IMAGE)"
  # The deployment decisions (D117.6, D117.7) go into compose.env through release-ctl.sh, its one writer.
  # shellcheck disable=SC2046
  # release-ctl holds the Docker socket: unlabelled on a labelling SELinux host (vm7 AVC container_t -> docker.sock
  # write, ADR-selinux F9), as the builder above; the same in the printed retry and host-recovery commands.
  # TEMPORARY ALPHA COMPATIBILITY (owner-approved E1/E2/E3, 2026-12-07), E3 (release-ctl and its printed retry/recovery commands): binds the Docker socket, so host root
  # by design; the label exception leaves it SELinux-unconfined (spc_t). Replacement (privileged execution boundary behind ARI
  # or a bootstrap/system interface, no raw socket in the kernel) and retirement criteria: /docs/alpha/security-model
  # "Temporary SELinux label exceptions (E1-E3)"; ADR RUNTIME-HOST-SECURITY-EXTENSIBILITY.md section 8.
  if ! logged docker run --rm --security-opt label=disable --name "aura-$SCOPE-release-ctl" $(own_labels updater release-ctl) -e COMPOSE_PROJECT_NAME="$P" -e AURA_APP_DATA_VOLUME="$VOL" \
      -e AURA_SYSTEM_ID="$SYSTEM_ID" -e AURA_SCOPE="$SCOPE" -e AURA_BIND="$BIND" -e AURA_PROOT_HOST="$PROOT_HOST" \
      -v "$VOL:/data" -v "$SOCK:/var/run/docker.sock" "$REL_IMAGE" /os/release-ctl.sh up; then
    tail -20 "$LOG"
    die 1 "starting release $REL_ID failed (see above); the release stays built and current: retry with docker run --rm --security-opt label=disable -v $VOL:/data -v $SOCK:/var/run/docker.sock $REL_IMAGE /os/release-ctl.sh up"
  fi
  wait_ready
  finish_credentials
  say ""
  case $BIND in 0.0.0.0) WHERE='http://<this host>:3000 (all interfaces)' ;; *) WHERE="http://$BIND:3000" ;; esac
  say "AuraOS $REL_VERSION is running (Normal Mode, release $REL_ID, $(release_trust)) at $WHERE"
  say "PRoot on this host: $([ "$PROOT_HOST" = true ] && echo 'on (--proot)' || echo 'off (apps run in containers)')"
  say "Owner setup code: docker exec $SHELL_CTR aura setup-code"
  say "Host recovery (no shell needed): docker run --rm --security-opt label=disable -v $VOL:/data -v $SOCK:/var/run/docker.sock $REL_IMAGE /os/release-ctl.sh status|rollback|use <id>"
  exit 0
fi

# Developer layout (today's git checkout + compose, D57/owner answer d), from the verified commit.
[ ! -e "$DIR" ] || [ -z "$(ls -A "$DIR" 2>/dev/null)" ] || die 1 "$DIR exists and is not empty: choose another --dir"
say "Checking out $REL_COMMIT into $DIR (Developer layout)"
logged git clone -q --no-checkout "$MIRROR" "$DIR" || die 1 "git clone failed"
logged git -C "$DIR" remote set-url origin "$(printf '%s' "$SOURCE" | sed 's#://[^/@]*@#://#')"
logged git -C "$DIR" checkout -q -B main "$REL_COMMIT" || die 1 "checkout failed"
[ "$(git -C "$DIR" rev-parse 'HEAD^{tree}')" = "$REL_TREE" ] || die 3 "the checkout's tree is not the verified tree"
[ -z "$(git -C "$DIR" status --porcelain)" ] || die 3 "the checkout is not clean"
ok "checkout = verified tree $REL_TREE"
install_identity
# The checkout's compose reads the identity from its .env (untracked): later `make up` / compose runs keep it.
{ grep -v '^\(AURA_SYSTEM_ID\|AURA_SCOPE\|COMPOSE_PROJECT_NAME\)=' "$DIR/.env" 2>/dev/null; cat "$ID_FILE"; } > "$TMP/dotenv" && cp "$TMP/dotenv" "$DIR/.env" \
  || die 1 "cannot write $DIR/.env"
# D117.6/D117.7 (owner option 1): the two deployment decisions go into the checkout's gitignored .env, which its
# docker-compose.yml requires. A checkout from before ignores them (all interfaces, PRoot on): refused.
grep -q 'AURA_BIND' "$DIR/docker-compose.yml" && { [ "$PROOT_HOST" = true ] || [ -f "$DIR/docker-compose.no-proot.yml" ]; } \
  || die 3 "this release predates the port binding and PRoot settings (D117.6/D117.7): its compose would publish on all interfaces with PRoot on. Install a newer release"
logged sh "$INSTALLER_ROOT/os/developer-env.sh" write --dir "$DIR" --bind "$BIND" --proot "$PROOT_HOST" || die 1 "cannot record the port binding and PRoot setting in $DIR/.env"
ok "deployment settings in $DIR/.env (gitignored): port $BIND, PRoot $([ "$PROOT_HOST" = true ] && echo on || echo off)"
write_data
ok "first-boot handoff written (system-mode developer, source.json${CONFIG:+, infrastructure seed})"
say "Building and starting AuraOS (docker compose; BuildKit)"
BUILD=--build
if [ -f "$STATE_DIR/compose.secrets.yml" ]; then
  # Build secrets (D94): only the build reads compose.secrets.yml. Compose records every -f file of the `up` on the
  # shell (config_files), and an update refuses when a recorded one is gone: the shell starts without it.
  # shellcheck disable=SC2046
  if ! AURA_HOST_WORKSPACE="$DIR" AURA_SYSTEM_ID="$SYSTEM_ID" AURA_SCOPE="$SCOPE" DOCKER_BUILDKIT=1 logged docker compose -p "$P" --project-directory "$DIR" $(compose_files "$DIR") build; then
    tail -30 "$LOG"
    die 1 "docker compose build failed (see above)"
  fi
  rm -rf "$STATE_DIR/rendered/secrets" "$STATE_DIR/compose.secrets.yml"
  BUILD=--no-build
fi
# shellcheck disable=SC2046
if ! AURA_HOST_WORKSPACE="$DIR" AURA_SYSTEM_ID="$SYSTEM_ID" AURA_SCOPE="$SCOPE" DOCKER_BUILDKIT=1 logged docker compose -p "$P" --project-directory "$DIR" $(compose_files "$DIR") up -d $BUILD; then
  tail -30 "$LOG"
  die 1 "docker compose up failed (see above)"
fi
rm -rf "$STATE_DIR/rendered/secrets" "$STATE_DIR/compose.secrets.yml"
wait_ready
finish_credentials
say ""
case $BIND in 0.0.0.0) WHERE='http://<this host>:3000 (all interfaces)' ;; *) WHERE="http://$BIND:3000" ;; esac
say "AuraOS ${REL_VERSION:-$REL_COMMIT} is running (Developer Mode, $PROV) at $WHERE"
say "PRoot on this host: $([ "$PROOT_HOST" = true ] && echo 'on (--proot)' || echo 'off (apps run in containers)')"
say "Owner setup code: docker exec $SHELL_CTR aura setup-code"
[ -f "$STATE_DIR/compose.infra.yml" ] && say "Manual rebuilds with this config: docker compose -p $P --project-directory $DIR $(compose_files "$DIR") up -d --build"
exit 0
