import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DOCKER_SOCKET_PATH } from '../spawn/socketArgs.js';

const execFileAsync = promisify(execFile);

/**
 * The session broker's container, as the container runtime realises it (kernel/Docker boundary audit, C15). The
 * kernel's SessionBroker (sessions/SessionBroker.ts) keeps the policy: when the broker is needed, that an existing
 * container of that name must be this installation's broker (label and systemId), records and reconcile. How the
 * engine inspects, creates and starts that container is here, with the Docker vocabulary (G1 ratchet
 * `kernel-docker-call-site`). Handed to the SessionBroker by the container runner (`brokerContainer`).
 */
export const SESSION_BROKER_LABEL = 'aura.helper';
export const SESSION_BROKER_LABEL_VALUE = 'session-broker';

export interface BrokerRunSpec { appDataVolume: string; dataDir: string; image: string; name: string; labels: readonly string[] }

/** The broker container operations the SessionBroker uses (plain strings in, plain strings out). */
export interface BrokerContainerOps {
  /**
   * `<running> <helper label> <aura.system-id> <id> <startedAt>` of the container `name` (space separated), or
   * '' when there is none (or the engine does not answer).
   */
  state(name: string): Promise<string>;
  /** Create and start the broker container (`brokerRunArgs`). */
  create(spec: BrokerRunSpec): Promise<void>;
  /** Start the existing (stopped) broker container. */
  start(name: string): Promise<void>;
}

/**
 * `docker run` of the broker (golden-tested; nothing here comes from a request). D121 O3/C9: its name is this
 * installation's `aura-<scope>-session-broker` and it carries the installation's D-11 ownership labels (`labels`),
 * both handed in by the container runtime (names.ts `sessionBrokerName`, the runner's ownership metadata).
 */
export function brokerRunArgs(o: BrokerRunSpec): string[] {
  return [
    'run', '-d', '--name', o.name,
    '--label', `${SESSION_BROKER_LABEL}=${SESSION_BROKER_LABEL_VALUE}`, ...o.labels,
    '--privileged', '--pid=host', '--cgroupns=host', '--network', 'none',
    '--restart', 'unless-stopped',
    // The homes it clones (open_tree) and the staged helper, at the shell's own paths.
    '--mount', `type=volume,source=${o.appDataVolume},target=${o.dataDir}`,
    // Root tabs only (J.6): cloned into that session's mount namespace, never anywhere else.
    '-v', `${DOCKER_SOCKET_PATH}:${DOCKER_SOCKET_PATH}`,
    '--entrypoint', 'sleep',
    o.image, 'infinity',
  ];
}

/** The engine CLI the broker ops run (tests hand in a fake). */
export type DockerCli = (args: string[]) => Promise<string>;

const dockerCli: DockerCli = (args) => execFileAsync('docker', args, { timeout: 60_000, maxBuffer: 1024 * 1024 }).then((r) => r.stdout);

export function containerBrokerOps(docker: DockerCli = dockerCli): BrokerContainerOps {
  return {
    async state(name) {
      try {
        return (await docker(['inspect', '-f',
          `{{.State.Running}} {{index .Config.Labels "${SESSION_BROKER_LABEL}"}} {{index .Config.Labels "aura.system-id"}} {{.Id}} {{.State.StartedAt}}`, name])).trim();
      } catch { return ''; /* not there yet */ }
    },
    async create(spec) { await docker(brokerRunArgs(spec)); },
    async start(name) { await docker(['start', name]); },
  };
}
