import { spawn, spawnSync } from 'node:child_process';

/**
 * The daemon-side preparation of the `aura-base` safety-net build with an infrastructure config (builds/BaseImage.ts
 * prepareDaemon), the same two engine operations the release builder runs before its image build
 * (os/release/builder.mjs pullBases and checkBuildResolver): pull a registry base by the DAEMON (its proxy, mirrors
 * and login, D94 §6.5), and read the daemon's resolver as a default-bridge container sees it (D94-DNS-1). The policy
 * (which bases, when to check, what passes) stays in BaseImage; the Docker vocabulary stays here (G1 ratchet
 * `kernel-docker-call-site`). The shape is `BaseImageDeps` pull/resolvConf, structurally (no import from `builds`).
 */
export interface BaseImageDaemonOps {
  pull(ref: string): Promise<{ ok: boolean; out: string }>;
  resolvConf(ref: string): Promise<{ ok: boolean; out: string }>;
}

function capture(args: string[], timeoutMs: number): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let out = '';
    const timer = setTimeout(() => { out += `\n[aura] docker ${args[0]} timed out`; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { out += d.toString(); });
    child.on('error', (err) => { out += `\n[aura] could not run docker: ${err.message}`; });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, out }); });
  });
}

export function baseImageDaemonOps(o: { pullTimeoutMs: number }): BaseImageDaemonOps {
  return {
    pull(ref) {
      if (spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', ref], { stdio: 'ignore', timeout: 15_000 }).status === 0) return Promise.resolve({ ok: true, out: '' });
      return capture(['pull', '-q', ref], o.pullTimeoutMs);
    },
    resolvConf(ref) {
      return capture(['run', '--rm', '--network', 'bridge', '--entrypoint', 'cat', ref, '/etc/resolv.conf'], 120_000);
    },
  };
}
