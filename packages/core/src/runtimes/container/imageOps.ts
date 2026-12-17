import { spawn, spawnSync } from 'node:child_process';
import { dirname } from 'node:path';

/**
 * The container runtime's image operations for the `aura-base` safety net (builds/BaseImage.ts). The kernel side
 * (BaseImage) keeps the policy: when to check, when to build, the state files, the Node requirement, the
 * notification. How the engine answers "does the image exist", "which Node does it carry" and "build it" is the
 * provider's, so the Docker vocabulary stays here (kernel/Docker boundary audit, C15; G1 ratchet `kernel-docker-call-site`).
 *
 * The shape is `BaseImageDeps` (builds/BaseImage.ts), structurally: this file imports nothing from `builds`, so no
 * module cycle. The composition root (system/bootstrap.ts) and the container runner hand it to `new BaseImage`.
 */
export interface ContainerImageOps {
  exists(image: string): boolean;
  nodeVersion(image: string): string | null;
  build(image: string, dockerfile: string, onLine: (line: string) => void): Promise<number>;
}

export function containerImageOps(o: { target: string; timeoutMs: number }): ContainerImageOps {
  return {
    exists(image) {
      const r = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { stdio: 'ignore', timeout: 15_000 });
      return r.status === 0;
    },
    // The official node images set NODE_VERSION: read it, never run the image.
    nodeVersion(image) {
      const r = spawnSync('docker', ['image', 'inspect', '--format', '{{range .Config.Env}}{{println .}}{{end}}', image], { encoding: 'utf-8', timeout: 15_000 });
      if (r.status !== 0) return null;
      const line = r.stdout.split('\n').find((l) => l.startsWith('NODE_VERSION='));
      return line ? line.slice('NODE_VERSION='.length).trim() || null : null;
    },
    build(image, dockerfile, onLine) {
      return new Promise((resolve) => {
        if (spawnSync('docker', ['buildx', 'version'], { stdio: 'ignore', timeout: 15_000 }).status !== 0) {
          onLine('[aura] this shell image has no docker buildx plugin, and the aura-base stage needs BuildKit: rebuild on the host (docker compose up -d --build)');
          resolve(1);
          return;
        }
        const child = spawn('docker', ['buildx', 'build', '--progress=plain', '--load', '-t', image, '--target', o.target,
          '-f', dockerfile, dirname(dockerfile)], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
        const timer = setTimeout(() => { onLine(`[aura] build timed out after ${o.timeoutMs / 60_000} min`); child.kill('SIGKILL'); }, o.timeoutMs);
        let buf = '';
        const feed = (d: Buffer) => {
          buf += d.toString();
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? '';
          for (const l of lines) onLine(l);
        };
        child.stdout.on('data', feed);
        child.stderr.on('data', feed);
        child.on('error', (err) => { onLine(`[aura] could not run docker: ${err.message}`); });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (buf) onLine(buf);
          resolve(code ?? 1);
        });
      });
    },
  };
}
