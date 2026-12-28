// The D94 inputs as git takes them, for every fetch of the release source: the builder's mirror fetch and the release
// lines' (lines.mjs `list` and `plan`). In its own module because builder.mjs imports lines.mjs.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { splitKeys as splitMtlsKeys } from '../infra/adapters/mtls.mjs';
import { writeFileDurable } from './durable.mjs';

/** Normalised D94 build inputs (`--infra FILE`); no config = today's behaviour. */
export function infraInputs(x) {
  const i = x ?? {};
  return {
    digest: i.digest ?? null,
    buildArgs: i.buildArgs ?? {},
    env: i.env ?? {},
    secrets: i.secrets ?? {},        // { id: file } BuildKit secret files (never args, env or layers)
    publicContext: i.publicContext ?? null,
    caBundle: i.caBundle ?? null,
    gitConfig: i.gitConfig ?? null,
    network: i.network ?? null,      // D94-DNS-1: { view, restricted, shares } (os/infra/config.mjs resolveNetwork)
  };
}

/**
 * git's environment for a fetch of the release source (D94): the render's git config, the credential-bearing
 * proxy (infra_proxy), the git credential store (infra_git) and the client certificates
 * (infra_mtls, keys split into `dir`, 0600) of this run only. Nothing of it reaches argv.
 */
export function infraGitEnv(infra, dir, base = process.env) {
  const env = { ...base, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' };
  if (infra.gitConfig) env.GIT_CONFIG_GLOBAL = infra.gitConfig;
  if (infra.secrets.infra_proxy) {
    const p = readFileSync(infra.secrets.infra_proxy, 'utf8').trim();
    env.https_proxy = env.HTTPS_PROXY = p;
    env.http_proxy = env.HTTP_PROXY = infra.secrets.infra_proxy_http ? readFileSync(infra.secrets.infra_proxy_http, 'utf8').trim() : p;
  }
  const cfg = [];
  if (infra.secrets.infra_git) cfg.push(['credential.helper', `store --file=${infra.secrets.infra_git}`]);
  const keys = mtlsKeys(infra, join(dir, 'mtls'));
  for (const { host, cert, key } of keys) cfg.push([`http.https://${host}/.sslCert`, cert], [`http.https://${host}/.sslKey`, key]);
  if (cfg.length) {
    env.GIT_CONFIG_COUNT = String(cfg.length);
    cfg.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  }
  return env;
}

/**
 * The client certificates of a build (IC-8): `[{ name, host, cert, key }]` with each key split out
 * of infra_mtls into `dir` (0600) and its public certificate from the render (mtls/<name>.crt).
 * `paths(name)` maps both to where a container sees them (default: these host paths).
 */
export function mtlsKeys(infra, dir, paths = null) {
  if (!infra.secrets.infra_mtls || !infra.publicContext) return [];
  let clients = '';
  try { clients = readFileSync(join(infra.publicContext, 'mtls', 'clients'), 'utf8'); } catch { return []; }
  const keys = splitMtlsKeys(readFileSync(infra.secrets.infra_mtls, 'utf8'));
  const out = [];
  for (const line of clients.split('\n').filter(Boolean)) {
    const [name, host] = line.split('\t');
    if (!keys[name] || !host) continue;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = join(dir, `${name}.key`);
    if (!existsSync(key)) writeFileDurable(key, keys[name], { mode: 0o600 });
    const p = paths ? paths(name) : { cert: join(infra.publicContext, 'mtls', `${name}.crt`), key };
    out.push({ name, host, ...p });
  }
  return out;
}
