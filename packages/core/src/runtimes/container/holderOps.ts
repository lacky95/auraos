import { execFile, spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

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
 *   rt_container_id <name>                  the full id of the container with exactly this name; exit 1 for none.
 *   rt_containers_binding <hostPath> [<id>] names (one line, space separated) of the RUNNING containers that bind
 *                                           <hostPath> or anything below it, read-only or writable (D80 Option A:
 *                                           no container may keep the Developer checkout after a switch to Normal).
 *                                           Read on the containers themselves, never on the kernel's word.
 *                                           Fails closed: exit 1 when the engine refuses the listing (socket or
 *                                           SELinux denial), never an empty "nothing binds it". A container that
 *                                           goes away between the listing and its inspect binds nothing.
 *                                           <id>: the one container left out, by its full id (the updater that
 *                                           asks: it works from the checkout and ends with its job). Anything
 *                                           else, a name or a short id too, leaves nothing out.
 *   rt_compose_up_no_build <dir> <project> <service> [compose file args...]
 *                                           (re)starts <service> of the compose project from <dir>, its host path,
 *                                           without a build (the Developer layout's recovery start, D80).
 */
export function containerHolderShellOps(): string {
  return `# ── container runtime: holder operations (core/src/runtimes/container/holderOps.ts) ──
rt_container_id() {
  local id name
  read -r id name < <(docker inspect -f '{{.Id}} {{.Name}}' "$1" 2>/dev/null) && [ "$name" = "/$1" ] && printf '%s' "$id"
}
rt_containers_binding() {
  local path="$1" own="\${2:-}" ids c
  ids=$(docker ps -q --no-trunc) || return 1
  for c in $ids; do
    [ "$c" = "$own" ] && continue
    docker inspect -f '{{.Name}} {{range .Mounts}}{{.Type}}:{{.Source}}:{{.Destination}}:{{.RW}} {{end}}' "$c" 2>/dev/null || true
  done | { grep -F -e " bind:$path/" -e " bind:$path:" || true; } | awk '{print $1}' | tr '\\n' ' '
}
rt_compose_up_no_build() {
  local dir="$1" project="$2" service="$3"; shift 3
  (cd "$dir" && docker compose -p "$project" "$@" --project-directory "$dir" up -d --no-build "$service")
}`;
}

/**
 * The image build of a Developer-layout update or rebuild with an infrastructure config (D94), embedded only then:
 *   rt_pull_missing <ref>...                pulls each image the engine does not have, by the DAEMON (its proxy,
 *                                           mirrors and login, D94 6.5), as the release builder before its build.
 *   rt_compose_build <dir> <project> <override> [compose file args...]
 *                                           builds the AuraOS images (aura-base, aura-os) of the project with the
 *                                           per-job override on top. Only the build reads the override: the start
 *                                           (rt_compose_up_no_build) names the recorded files alone, so the
 *                                           recreated container's config_files label stays as it was.
 */
export function containerBuildShellOps(): string {
  return `# ── container runtime: image build with an infrastructure config (core/src/runtimes/container/holderOps.ts) ──
rt_pull_missing() {
  local ref
  for ref in "$@"; do
    docker image inspect "$ref" >/dev/null 2>&1 && continue
    echo "pull $ref (by the daemon)"
    docker pull -q "$ref" || return 1
  done
}
rt_compose_build() {
  local dir="$1" project="$2" override="$3"; shift 3
  (cd "$dir" && docker compose -p "$project" "$@" -f "$override" --project-directory "$dir" build aura-base aura-os)
}`;
}

/** True only when the engine answers that no container `name` exists (any state); an engine error is false. */
export function holderContainerGone(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('docker', ['container', 'ls', '-a', '--format', '{{.Names}}'], { timeout: 15_000 },
      (err, stdout) => resolve(!err && !stdout.split('\n').some((l) => l.split(',').includes(name))));
  });
}

/**
 * Launches a holder container (the updater, the release builder) from the kernel: `docker <runArgs>`, detached, so
 * it survives the kernel being killed by the very recreate it performs (D121; G1-ARI-1: the Docker CLI call lives
 * here, in the container runtime, not in core/src/updater). The kernel names what to run; this module runs it.
 *
 * Unwatched: output ignored, nothing reported (the updater reports through its own job record).
 * Watched (D94-DNS-1, the builder): stdout/stderr appended to `watch.logFile`, and `watch.onExit` gets the engine's
 * exit code exactly once: the container's status, 125 (engine refusal), 126/127 (cannot run), or `null` when the
 * docker CLI itself could not be started (missing helper). The caller turns a non-zero/null into a failed record:
 * fails closed, never silent. A throwing `onExit` is ignored (the record is observability).
 * Throws only when the launch itself throws synchronously (the caller reports "could not launch").
 */
export function launchHolderContainer(runArgs: readonly string[],
  watch?: { logFile: string; onExit: (code: number | null) => void }): void {
  if (!watch) {
    spawn('docker', [...runArgs], { stdio: 'ignore', detached: true }).unref();
    return;
  }
  mkdirSync(dirname(watch.logFile), { recursive: true });
  const fd = openSync(watch.logFile, 'a');
  let child: ReturnType<typeof spawn>;
  try { child = spawn('docker', [...runArgs], { stdio: ['ignore', fd, fd], detached: true }); } finally { closeSync(fd); }
  let reported = false;
  const report = (code: number | null) => { if (reported) return; reported = true; try { watch.onExit(code); } catch { /* best effort: the record is observability */ } };
  child.on('exit', (code) => report(code));
  child.on('error', () => report(null));
  child.unref();
}
