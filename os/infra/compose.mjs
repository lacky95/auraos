// The image build's D94 inputs as compose keys: the ONE rendering of the named context `aura-infra-public`, the
// base-image registry arg, the host mappings and the BuildKit secrets for `docker compose` builds of the Developer
// layout. install.sh uses it for its overrides (os/install/installer.mjs), the kernel for the per-job override of
// a desktop/CLI update or rebuild (core updater/developerBuild.ts). The release builder passes the same inputs as
// buildx flags (os/release/builder.mjs). Values never hold a secret: a secret is named by the path of its file.
// Dependency-free (see config.mjs).
import { toYaml } from './config.mjs';

/** The compose services whose images AuraOS builds (docker-compose.yml). */
export const BUILD_SERVICES = ['aura-base', 'aura-os'];

/** The `build:` keys of both services. `hosts`: the release-image share's `[{ name, ip }]`. */
export function composeBuild({ buildArgs = {}, publicDir, hosts = [] }) {
  return {
    ...(Object.keys(buildArgs).length ? { args: buildArgs } : {}),
    additional_contexts: { 'aura-infra-public': publicDir },
    ...(hosts.length ? { extra_hosts: hosts.map((h) => `${h.name}:${h.ip}`) } : {}),
  };
}

/** `{ id: file }` as compose secrets: the ids each build uses and the top-level declarations. */
export function composeSecrets(files) {
  const ids = Object.keys(files).sort();
  return { ids, secrets: Object.fromEntries(ids.map((id) => [id, { file: files[id] }])) };
}

/**
 * The override of ONE update or rebuild job: build keys only (no runtime key), from the release build's inputs
 * (core infra/build.ts releaseBuildInfra). It is passed to `docker compose build` alone, never to `up`, so it is
 * never recorded in the shell's config_files label. The recorded files may hold the build keys of an OLDER config
 * (install.sh's compose.infra.yml), so this one decides every D94 key: compose would keep a missing arg and append
 * extra_hosts, hence the explicit public default and `!override` (an empty list removes them).
 */
export function renderBuildOverride({ buildArgs, publicContext, hosts, secrets }) {
  const s = composeSecrets(secrets);
  const args = { DOCKER_IO_REGISTRY: 'docker.io', ...buildArgs };
  const build = { ...composeBuild({ buildArgs: args, publicDir: publicContext, hosts }), extra_hosts: hosts.map((h) => `${h.name}:${h.ip}`), ...(s.ids.length ? { secrets: s.ids } : {}) };
  return '# Rendered for one AuraOS update or rebuild (D94); removed when the job ends.\n'
    + toYaml({ services: Object.fromEntries(BUILD_SERVICES.map((n) => [n, { build }])), ...(s.ids.length ? { secrets: s.secrets } : {}) })
      .replace(/^( +extra_hosts:)/gm, '$1 !override');
}
