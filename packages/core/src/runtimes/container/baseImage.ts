/**
 * The container runtime's base image (D-10: a shared, unscoped image, never a resource of one installation): its
 * name and the Docker side of the first-boot safety net (`builds/BaseImage.ts` keeps the state machine, progress
 * and notifications and is handed these operations). Image reads are `docker image inspect` only; the build is
 * BuildKit through the image's buildx plugin (D94 IC-3).
 */
import { spawn, spawnSync } from 'node:child_process';
import { dirname } from 'node:path';

/** The image every `sandbox: "container"` app and helper runs from (`AURA_BASE_IMAGE` overrides it). */
export const BASE_IMAGE = process.env['AURA_BASE_IMAGE'] ?? 'aura-base';
/** The Dockerfile stage that builds it. */
export const BASE_IMAGE_TARGET = 'aura-base';

/** The engine operations the base-image safety net needs (tests inject fakes). */
export interface BaseImageEngine {
  /** True when the image exists locally. */
  exists(image: string): boolean;
  /** The image's Node version (read, never run); null or absent: unknown, not checked. */
  nodeVersion?(image: string): string | null;
  /** Run the build; call `onLine` per output line; resolve with the exit code. */
  build(image: string, dockerfile: string, onLine: (line: string) => void): Promise<number>;
}

const BUILD_TIMEOUT_MS = 30 * 60_000;

/** The base-image operations over the docker CLI. */
export const dockerBaseImageEngine: BaseImageEngine = {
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
        onLine(`[aura] this shell image has no docker buildx plugin, and the ${BASE_IMAGE_TARGET} stage needs BuildKit: rebuild on the host (docker compose up -d --build)`);
        resolve(1);
        return;
      }
      const child = spawn('docker', ['buildx', 'build', '--progress=plain', '--load', '-t', image, '--target', BASE_IMAGE_TARGET,
        '-f', dockerfile, dirname(dockerfile)], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
      const timer = setTimeout(() => { onLine(`[aura] build timed out after ${BUILD_TIMEOUT_MS / 60_000} min`); child.kill('SIGKILL'); }, BUILD_TIMEOUT_MS);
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
