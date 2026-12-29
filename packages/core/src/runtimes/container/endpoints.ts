/**
 * The container module's `endpoints` group (5b-2 D-P): port exposure through
 * forwarder containers, moved here from PortManager unchanged. PortManager
 * keeps the policy (ids, declarations, replay, reaping dead owners); this
 * file owns the Docker mechanism.
 *
 * A forwarder is a tiny throwaway container running a node TCP pipe proxy
 * (`node -e`, node is guaranteed in `aura-base`). It is parameterised entirely
 * through env vars, so no user-controlled string is ever interpolated into a
 * shell.
 *
 *   into <targetApp>: the forwarder JOINS the target's network namespace
 *     (`--network container:aura-<target>`) and listens on the target's
 *     127.0.0.1:<port>, forwarding to `aura-<source>:<sourcePort>` over
 *     aura-net. Nothing new is published anywhere — the port appears only on
 *     the target's own loopback.
 *
 *   host: the forwarder stays on aura-net and docker PUBLISHES a host port
 *     (`-p <bindAddr>:<hostPort>:5000`) that forwards to
 *     `aura-<source>:<sourcePort>`. Default bind is 127.0.0.1 (host loopback
 *     only); 0.0.0.0 or a NIC IP must be asked for explicitly.
 *
 * Docker is authoritative for what runs: each forwarder carries `aura.port=1`
 * (so the generic sidecar reaper skips it) plus `aura.port.spec=<json>` holding
 * its full record, so a shell restart rehydrates the live set with one
 * `docker ps`. The `aura.parent=<ownerInstanceId>` label ties a forwarder to
 * its owner: the runner's `reapSiblingsOf` removes it when the owner restarts.
 *
 * D121 (F2): a forwarder carries this installation's ownership labels (kind
 * `forwarder`, logical `<ownerInstanceId>/<exposure id>`, parent = its owner).
 * `list` is this installation's own forwarders only (filtered by systemId and
 * kind, each row classified), so "already exposed" and the dead-owner reap
 * count owned ones only; `remove` re-verifies ownership on an inspect and
 * removes by the container id; a foreign or ambiguous holder is never removed
 * (D105 `runtime-ownership-collision`).
 */
import { execFileSync } from 'node:child_process';
import type { RuntimeEndpoints, RuntimeExposure } from '../ari.js';
import { OWNERSHIP_PS_COLUMNS, containerName, instanceAlias, labelArgs, ownedFilterArgs } from './names.js';
import { OWNERSHIP_KEYS, classifyOwnership, ownershipFromFields, ownershipMetadata } from '../ownership.js';
import { deriveScope } from './ownership.js';
import { RuntimeOwnershipError } from '../types.js';

/** The runtime facts a forwarder is created with (the container runner's). */
export interface ForwarderFacts {
  /** The image (node is in it): the base image. */
  image: string;
  /** The shared app network a `host` forwarder joins. */
  network: string;
  /** The raw-socket flags every container of this runtime gets (`--cap-drop NET_RAW`). */
  rawSocketArgs: readonly string[];
}

/**
 * The forwarder body. A bidirectional TCP pipe: everything the listener accepts
 * is spliced to a fresh upstream connection and back. Target host/port are
 * re-resolved per connection, so a source container that restarts (new IP, same
 * name) keeps working. Kept to a single line so it survives `node -e` intact.
 */
const PROXY_JS =
  'const net=require("net");' +
  'net.createServer(c=>{' +
  'const u=net.connect(+process.env.PF_TARGET_PORT,process.env.PF_TARGET_HOST);' +
  'c.pipe(u);u.pipe(c);' +
  'const k=()=>{c.destroy();u.destroy()};c.on("error",k);u.on("error",k);' +
  '}).listen(+process.env.PF_LISTEN_PORT,process.env.PF_LISTEN_HOST);';

function sanitizeToken(s: string): string {
  return s.replace(/[^a-zA-Z0-9_.-]/g, '_');
}

/** A forwarder's container, in this installation's physical scope (D121 O6): `aura-<scope>-port--<owner>--<port>`, `aura-<scope>-porth--<addr>--<port>`. */
function forwarderName(scope: string, kind: RuntimeExposure['kind'], ownerInstanceId: string, bindAddr: string, port: number): string {
  if (kind === 'host') return containerName(scope, `porth--${sanitizeToken(bindAddr)}--${port}`);
  return containerName(scope, `port--${sanitizeToken(ownerInstanceId)}--${port}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stderrOf(err: unknown): string {
  const e = err as { stderr?: Buffer | string; message?: string };
  const s = e?.stderr ? e.stderr.toString() : '';
  return (s || e?.message || String(err)).trim();
}

function isContainerRunning(name: string): boolean {
  try {
    const out = execFileSync('docker', ['inspect', '-f', '{{.State.Running}}', name],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, encoding: 'utf-8' });
    return out.trim() === 'true';
  } catch { return false; }
}

function containerLogs(name: string): string {
  try {
    return execFileSync('docker', ['logs', '--tail', '20', name],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, encoding: 'utf-8' }).trim();
  } catch { return ''; }
}

/** Removes a container by its exact id (one this module created, or one an inspect verified as owned). */
function forceRemove(id: string): void {
  execFileSync('docker', ['rm', '-f', id], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
}

/** A container's id and labels; null when there is no such container. */
function inspectLabels(name: string): { id: string; labels: Record<string, string> } | null {
  let out: string;
  try {
    out = execFileSync('docker', ['inspect', '--type', 'container', '--format', '{{.Id}}\t{{json .Config.Labels}}', name],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, encoding: 'utf-8' }).toString().trim();
  } catch (err) {
    if (/no such (object|container)/i.test(stderrOf(err))) return null;
    throw err;
  }
  const tab = out.indexOf('\t');
  const id = tab < 0 ? out : out.slice(0, tab);
  let labels: Record<string, string> = {};
  try { labels = (JSON.parse(tab < 0 ? 'null' : out.slice(tab + 1)) ?? {}) as Record<string, string>; } catch { /* none: ambiguous */ }
  return id ? { id, labels } : null;
}

/** `deps.systemId`: this installation's D47 systemId (D121): its forwarders carry it; only those are listed and removed. */
export function containerEndpoints(facts: () => ForwarderFacts, deps: { systemId: () => string }): RuntimeEndpoints {
  return {
    list(opts) {
      let out = '';
      let systemId = '';
      try {
        systemId = deps.systemId();
        out = execFileSync(
          'docker',
          ['ps', '-a', '--filter', 'label=aura.port=1', ...ownedFilterArgs(systemId, 'forwarder'),
            '--format', `{{.Label "aura.port.spec"}}\t${OWNERSHIP_PS_COLUMNS}`],
          { stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, encoding: 'utf-8' },
        );
      } catch (err) {
        if (opts?.strict) throw new Error(`the port exposures can't be read: ${stderrOf(err)}`);
        console.warn(`[PortManager] snapshot failed: ${(err as Error).message}`);
        return [];
      }
      const exposes: RuntimeExposure[] = [];
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        const [spec, ...own] = line.split('\t');
        // D121 (F2): each row classified on its own labels; a foreign or ambiguous forwarder is never listed.
        if (classifyOwnership(ownershipFromFields(own), systemId, { expectKind: 'forwarder' }).class !== 'owned') continue;
        try {
          exposes.push(JSON.parse(spec ?? '') as RuntimeExposure);
        } catch {
          /* a forwarder without a parseable spec label — ignore */
        }
      }
      return exposes;
    },

    async expose(req) {
      const { image, network, rawSocketArgs } = facts();
      const { id, kind, ownerInstanceId, port } = req;
      const bindAddr = req.bindAddr ?? '127.0.0.1';
      const name = forwarderName(deriveScope(deps.systemId()), kind, ownerInstanceId, bindAddr, port);
      const record: RuntimeExposure = {
        id, kind, ownerInstanceId,
        sourceAppId: req.sourceAppId, sourceInstanceId: req.sourceInstanceId,
        sourcePort: req.sourcePort, port,
        ...(kind === 'host' ? { bindAddr } : {}),
        sticky: req.sticky,
        containerName: name,
        createdAt: new Date().toISOString(),
      };
      const labels = [
        '--label', 'aura.port=1',
        // D121 (F2): system ownership, the lifecycle parent (aura.parent = the owner) and the app; throws when invalid.
        ...labelArgs(ownershipMetadata({ systemId: deps.systemId(), kind: 'forwarder', logical: `${ownerInstanceId}/${id}`, parent: ownerInstanceId, app: req.sourceAppId })),
        '--label', `aura.port.spec=${JSON.stringify(record)}`,
      ];
      const env = [
        // D121 O6: the source instance's network alias (DNS), its container's own name is scoped.
        '-e', `PF_TARGET_HOST=${instanceAlias(req.sourceInstanceId)}`,
        '-e', `PF_TARGET_PORT=${req.sourcePort}`,
      ];

      let args: string[];
      if (kind === 'into') {
        args = [
          'create', '--name', name,
          '--network', `container:${containerName(deriveScope(deps.systemId()), ownerInstanceId)}`,
          ...rawSocketArgs,
          '--restart', 'unless-stopped',
          ...labels,
          ...env,
          '-e', 'PF_LISTEN_HOST=127.0.0.1',
          '-e', `PF_LISTEN_PORT=${port}`,
          image, 'node', '-e', PROXY_JS,
        ];
      } else {
        // Docker publishes in the daemon host's network namespace. A Node bind
        // probe here would test the shell container instead, falsely rejecting
        // host NIC addresses with EADDRNOTAVAIL (and missing real host conflicts).
        // Let Docker's atomic bind operation be the authority.
        args = [
          'create', '--name', name,
          '--network', network,
          ...rawSocketArgs,
          '-p', `${bindAddr}:${port}:5000`,
          '--restart', 'unless-stopped',
          ...labels,
          ...env,
          '-e', 'PF_LISTEN_HOST=0.0.0.0',
          '-e', 'PF_LISTEN_PORT=5000',
          image, 'node', '-e', PROXY_JS,
        ];
      }

      let createdId: string | undefined;
      try {
        // Separate create/start so a failed host bind can be cleaned up by its
        // exact new ID. Never delete a pre-existing container on a name conflict.
        createdId = execFileSync('docker', args,
          { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, encoding: 'utf-8' }).toString().trim();
        execFileSync('docker', ['start', createdId],
          { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
      } catch (err) {
        let msg = stderrOf(err);
        if (createdId) {
          try { forceRemove(createdId); }
          catch (cleanupError) { msg += `; forwarder cleanup failed: ${stderrOf(cleanupError)}`; }
        }
        throw new Error(/already in use|already allocated|Conflict/i.test(msg) ? `${id} conflicts: ${msg}` : `could not start forwarder: ${msg}`);
      }

      // The proxy can bind-fail INSIDE the netns (e.g. the port is already taken
      // there) and exit after `docker start` has already returned success. Confirm
      // it is still up; if not, surface its logs and clean up.
      await sleep(400);
      const created = createdId as string;
      if (!isContainerRunning(created)) {
        const logs = containerLogs(created);
        forceRemove(created);
        throw new Error(`forwarder for ${id} exited immediately: ${logs || '(no output)'}`);
      }
      return record;
    },

    // D121 (F2): removal only after an inspect that re-verifies ownership, by the container's exact id.
    remove(name) {
      const found = inspectLabels(name);
      if (!found) throw new Error(`no forwarder ${name}`);
      const systemId = deps.systemId();
      const v = classifyOwnership(found.labels, systemId, { expectKind: 'forwarder' });
      if (v.class !== 'owned') {
        throw new RuntimeOwnershipError('runtime-ownership-collision', 'container',
          `${name} is held by ${v.class} container ${found.id.slice(0, 12)} (${v.reason}); it is not removed`,
          'aura runtime ownership names it; adopt it (`aura runtime adopt`), or remove it outside Aura if it is not needed',
          { ref: `container:${found.id}`, name, kind: found.labels[OWNERSHIP_KEYS.kind] ?? 'forwarder', class: v.class, reason: v.reason, ...(v.systemId ? { systemId: v.systemId } : {}) });
      }
      forceRemove(found.id);
    },
  };
}
