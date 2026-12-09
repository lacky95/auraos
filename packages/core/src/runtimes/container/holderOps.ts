/**
 * The container runtime's operations for the trusted holder that acts WITHOUT the kernel (D121): the updater
 * container. Its generated scripts (core/src/updater/SelfUpdater.ts) stop, replace, roll back and recover the
 * master while the kernel is down, so they cannot call the kernel's runtime module over the API; they embed these
 * shell functions instead. The Docker vocabulary stays here, in the container runtime (ARI provider, G1 owner
 * guardrail 2026-12-07 and its decision G1-ARI-1 2026-12-09): the updater names an operation, this module says how
 * the engine does it. Plain bash + the docker CLI the updater image already carries; no node, no kernel, no API.
 *
 * Contract (every function): arguments only, never the caller's variables; exit status is the engine's. They run
 * under the caller's `set -uo pipefail` (the updater scripts): no match and a vanished container are not failures.
 *   rt_containers_binding <hostPath>        names (one line, space separated) of the RUNNING containers that bind
 *                                           <hostPath> or anything below it, read-only or writable (D80 Option A:
 *                                           no container may keep the Developer checkout after a switch to Normal).
 *                                           Read on the containers themselves, never on the kernel's word.
 *                                           Fails closed: exit 1 when the engine refuses the listing (socket or
 *                                           SELinux denial), never an empty "nothing binds it". A container that
 *                                           goes away between the listing and its inspect binds nothing.
 *   rt_compose_up_no_build <dir> <project> <service> [compose file args...]
 *                                           (re)starts <service> of the compose project from <dir>, its host path,
 *                                           without a build (the Developer layout's recovery start, D80).
 */
export function containerHolderShellOps(): string {
  return `# ── container runtime: holder operations (core/src/runtimes/container/holderOps.ts) ──
rt_containers_binding() {
  local path="$1" ids c
  ids=$(docker ps -q) || return 1
  for c in $ids; do
    docker inspect -f '{{.Name}} {{range .Mounts}}{{.Type}}:{{.Source}}:{{.Destination}}:{{.RW}} {{end}}' "$c" 2>/dev/null || true
  done | { grep -F -e " bind:$path/" -e " bind:$path:" || true; } | awk '{print $1}' | tr '\\n' ' '
}
rt_compose_up_no_build() {
  local dir="$1" project="$2" service="$3"; shift 3
  (cd "$dir" && docker compose -p "$project" "$@" --project-directory "$dir" up -d --no-build "$service")
}`;
}
