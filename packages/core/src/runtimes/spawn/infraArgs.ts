/**
 * The D94 infrastructure defaults reaching a workload (H5-1 seam, IC-5): the non-secret render
 * (CA bundle, npmrc, pip/uv/git config) read-only at /etc/aura/infra, and its env (proxy without
 * credentials, NO_PROXY, the CA and config pointers). What a start gets is decided by the kernel
 * (`SpawnContext.infra`, AppManager: the rendered config and D64 `infra-inherit`); the runtimes
 * only turn it into argv. No config (or `infra-inherit=none`): nothing at all, the argv is
 * byte-identical to today's (golden spawn args; D94 acceptance 6). Never a credential (O4).
 */
import { join } from 'node:path';
import type { InfraNetworkConsumer, InfraNetworkRefusal, InfraNetworkShare, InfraSpawnView } from '../../infra/types.js';
import { INFRA_ROOT } from '../../infra/types.js';

/** NO_PROXY/no_proxy with this workload's own internal names (its container, its sidecars). */
export function infraEnvFor(infra: InfraSpawnView | null | undefined, noProxyExtra: readonly string[] = []): Record<string, string> {
  if (!infra) return {};
  return withNoProxy(infra.env, noProxyExtra);
}

/** `env` with `extra` added (de-duplicated) to the NO_PROXY/no_proxy it already has; keys it lacks stay absent. */
export function withNoProxy(env: Readonly<Record<string, string>>, extra: readonly string[]): Record<string, string> {
  const out = { ...env };
  for (const k of ['NO_PROXY', 'no_proxy']) {
    if (out[k] === undefined || !extra.length) continue;
    out[k] = [...new Set([...out[k]!.split(',').filter(Boolean), ...extra])].join(',');
  }
  return out;
}

/** Container: the read-only render at /etc/aura/infra (a subpath of the app-data volume). */
export function containerInfraMount(o: { infra?: InfraSpawnView | null; appDataVolume: string }): string[] {
  if (!o.infra) return [];
  return ['--mount', `type=volume,source=${o.appDataVolume},target=${INFRA_ROOT},volume-subpath=${o.infra.subpath},readonly`];
}

/** D94-DNS-1: a start refused because its runtime can not resolve names as configured (D105: code, message, fix). */
export class InfraNetworkRefusedError extends Error {
  readonly code: string;
  readonly category = 'config' as const;
  readonly fix: string;
  constructor(r: InfraNetworkRefusal) {
    super(`${r.message}: ${r.fix}`);
    this.name = 'InfraNetworkRefusedError';
    this.code = r.code;
    this.fix = r.fix;
  }
}

/** One consumer's share of the resolved name resolution (null: none configured); throws its refusal (fail closed). */
export function networkShare(infra: InfraSpawnView | null | undefined, consumer: InfraNetworkConsumer): InfraNetworkShare | null {
  const net = infra?.network;
  if (!net) return null;
  const share = net.shares[consumer];
  // A resolved config without this consumer's share would silently drop it: refused instead.
  if (!share) throw new InfraNetworkRefusedError({ code: 'infra-not-propagated', message: `the name resolution was not resolved for ${consumer}`, fix: 'restart the workload; if it persists run aura admin infra doctor' });
  if (share.refused) throw new InfraNetworkRefusedError(share.refused);
  return share;
}

/**
 * Container (Docker): the consumer's `apply` share as `--dns`, `--dns-search` and `--add-host`. On a
 * user-defined network Docker's embedded resolver keeps the service names and forwards the rest to
 * these servers. None configured: nothing (argv unchanged).
 */
export function containerDnsArgs(infra: InfraSpawnView | null | undefined, consumer: InfraNetworkConsumer): string[] {
  const s = networkShare(infra, consumer);
  if (!s) return [];
  return [
    ...s.apply.servers.flatMap((x) => ['--dns', x]),
    ...s.apply.search.flatMap((x) => ['--dns-search', x]),
    ...s.apply.hosts.flatMap((h) => ['--add-host', `${h.name}:${h.ip}`]),
  ];
}

/**
 * Container: the render and its env as `-e` (the updater). An app start puts the env in its env
 * file instead (runtimes/container/envFile.ts), next to the Context keys that must come after it.
 */
export function containerInfraArgs(o: {
  infra?: InfraSpawnView | null; appDataVolume: string; noProxyExtra?: readonly string[];
  /** D94-DNS-1: whose name-resolution share this start takes (`--dns`, `--add-host`); absent: none. */
  network?: InfraNetworkConsumer;
}): string[] {
  if (!o.infra) return [];
  return [
    ...(o.network ? containerDnsArgs(o.infra, o.network) : []),
    ...containerInfraMount(o),
    ...Object.entries(infraEnvFor(o.infra, o.noProxyExtra)).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
  ];
}

/** PRoot: the render bound at /etc/aura/infra (the master's data dir). */
export function prootInfraBinds(o: { infra?: InfraSpawnView | null; dataDir: string }): string[] {
  if (!o.infra) return [];
  // D94-DNS-1: PRoot shares the shell's network namespace and binds its resolv.conf; host mappings come
  // through the shell's hosts file (checked when the view was resolved: a shell without them refuses).
  const s = networkShare(o.infra, 'proot');
  return [`--bind=${join(o.dataDir, o.infra.subpath)}:${INFRA_ROOT}`, ...(s?.verify.hosts.length ? ['--bind=/etc/hosts:/etc/hosts'] : [])];
}

/** A sidecar (a foreign image, no render mounted): the proxy env only, never a file pointer. */
export function sidecarInfraEnv(infra: InfraSpawnView | null | undefined, noProxyExtra: readonly string[] = []): Record<string, string> {
  const env = infraEnvFor(infra, noProxyExtra);
  return Object.fromEntries(Object.entries(env).filter(([k]) => /^(https?_proxy|no_proxy)$/i.test(k)));
}
