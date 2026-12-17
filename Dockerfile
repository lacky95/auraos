# ─── Build inputs (D94 IC-3) ──────────────────────────────────────────────────
# BuildKit only (compose builds with it; the shell's BaseImage uses buildx).
# Every RUN that downloads something sources os/infra/build-env.sh with:
#   - the named context `aura-infra-public`: the infrastructure config's public
#     render (proxy URLs without credentials, NO_PROXY, the CA bundle, npm/git/
#     apt config, download rewrites). install.sh passes it with
#     `additional_contexts`; without one it is the empty stage below, and the
#     build is exactly the public default.
#   - BuildKit secrets (infra_proxy[_http], infra_apt_auth, infra_npmrc,
#     infra_npm_basic, infra_git, infra_mtls: the install-time client keys),
#     mounted for that RUN only: nothing secret
#     reaches a layer, an ENV, an ARG or the history.
# No corporate CA and no mirror is baked into an image (O7): both are only
# mounted while a step runs.
# DOCKER_IO_REGISTRY is the Docker Hub prefix of the base images
# (registries.oci.mirrors["docker.io"]; the daemon pulls them, D94 §6.5).
ARG DOCKER_IO_REGISTRY=docker.io

# pnpm, pinned (no @latest) by version AND sha512 (owner decision D94-PNPM,
# option C): npm installs it from registries.npm (the build's npmrc: registry,
# credentials, proxy, CA) with `npm ci --ignore-scripts` from os/pnpm's lock.
# os/pnpm/install.mjs fails the build unless the lock, PNPM_INTEGRITY below and
# the registry's packument agree, and npm checks every tarball against the lock.
# Not corepack: it reads the registry's version document, which a Nexus npm
# proxy answers with a wrong dist.tarball. Declared once here: the same pin in
# the shell image (base) and the app/Terminal image (aura-base, owner C14 C2).
ARG PNPM_VERSION=12.18.0
ARG PNPM_INTEGRITY=sha512-nXiC1dyCFH7PxOBiqjSDTgrQKWcQoYN6ERWuASEn02txCeMhrBWYod0KZVl2gbHpmRfhLtDXSerpEYeUM2O+sw==

FROM scratch AS aura-infra-public

# Valkey binaries come from the official image (see the base stage).
FROM ${DOCKER_IO_REGISTRY}/valkey/valkey:8.1.3-bookworm@sha256:fea8b3e67b15729d4bb70589eb03367bab9ad1ee89c876f54327fc7c6e618571 AS valkey

# ─── Stage: aura-base ─────────────────────────────────────────────────────────
# Sibling-container image used by ContainerRunner. Rooted at the FULL Debian
# Bookworm node:22 image (not -slim) so apps get the familiar Debian
# environment with apt indexes, perl, gnupg, full procps, build tools, etc.
# preinstalled — fewer `aura cap install` round-trips for everyday utilities,
# and an interactive shell behaves the way Debian users expect.
# Build with:
#   docker build -t aura-base -f Dockerfile --target aura-base .
# Pinned to an exact Node 22 release (bump deliberately, with the lockfile).
FROM ${DOCKER_IO_REGISTRY}/library/node:22.23.5-bookworm AS aura-base
# Keep the explicit `apt-get install` line for the AuraOS-specific extras
# that aren't in the full node:22 base (ssh client+server, htop, dnsutils,
# iproute2). Most of bash/coreutils/curl/git/procps/nano/less is already
# present in node:22 so this layer is small.
#
# tmux is not a user convenience here — com.aura.terminal runs every shell
# inside a tmux session so the shell's lifetime is decoupled from the PTY's
# (see apps/com.aura.terminal/tmux.conf). Without it in the image the terminal
# silently falls back to a bare shell that dies with its PTY on every app
# restart or code reload.
#
# pip (owner C14 C2): Debian's python3-pip, pinned to bookworm's version (apt
# verifies the archive signature; the source is registries.apt through
# build-env.sh). Its index, CA and proxy at runtime are the D94 python adapter's
# system layer ($XDG_CONFIG_DIRS/pip/pip.conf); Debian's EXTERNALLY-MANAGED
# marker stays (normal semantics: a venv, --user or --target). python3-venv is
# not pinned: it is a metapackage that follows the image's python3 (bookworm).
ARG PIP_DEB_VERSION=23.0.1+dfsg-1
RUN --mount=type=bind,source=os/infra/build-env.sh,target=/run/aura-infra/build-env.sh \
    --mount=type=bind,from=aura-infra-public,target=/etc/aura/infra \
    --mount=type=secret,id=infra_proxy --mount=type=secret,id=infra_proxy_http --mount=type=secret,id=infra_mtls \
    --mount=type=tmpfs,target=/run/aura-build \
    --mount=type=secret,id=infra_apt_auth,mode=0444 \
    . /run/aura-infra/build-env.sh \
 && apt-get update && apt-get install -y --no-install-recommends \
    openssh-client \
    openssh-server \
    tmux \
    htop \
    lsof \
    dnsutils \
    iproute2 \
    python3-pip=${PIP_DEB_VERSION} \
    python3-venv \
  && rm -rf /var/lib/apt/lists/*

# Zot — OCI Distribution registry, baked in so com.aura.registry doesn't
# pay a first-boot download tax (decision in plan: bake-in over fetch).
# Static binary from the GitHub releases, for the build's architecture
# (`dpkg --print-architecture` gives zot's names: amd64, arm64). Bump
# ZOT_VERSION to pull in upstream fixes — no source changes needed; just
# rebuild aura-base.
ARG ZOT_VERSION=v2.1.7
RUN --mount=type=bind,source=os/infra/build-env.sh,target=/run/aura-infra/build-env.sh \
    --mount=type=bind,from=aura-infra-public,target=/etc/aura/infra \
    --mount=type=secret,id=infra_proxy --mount=type=secret,id=infra_proxy_http --mount=type=secret,id=infra_mtls \
    --mount=type=tmpfs,target=/run/aura-build \
    . /run/aura-infra/build-env.sh \
 && ARCH=$(dpkg --print-architecture) \
 && curl -fsSL "$(aura_url "https://github.com/project-zot/zot/releases/download/${ZOT_VERSION}/zot-linux-${ARCH}-minimal")" -o /usr/local/bin/zot \
 && chmod +x /usr/local/bin/zot \
 && zot --version

# uv (owner C14 C2): the upstream static release for the build's architecture,
# pinned by version AND sha256 (the release's own .sha256, recorded here; the
# build fails on any other digest). Downloaded through registries.artifacts
# (aura_url), unpacked in the step's tmpfs. At runtime its index, CA and proxy
# are the D94 python adapter's system layer ($XDG_CONFIG_DIRS/uv/uv.toml).
ARG UV_VERSION=0.13.10
ARG UV_SHA256_AMD64=bf65ac1a0af10f92c522d91ac096c7c0a39657647b155577e7836c2cbbb4526c
ARG UV_SHA256_ARM64=14590f644805a6234ffe071154340669e38137f38e60aa9629690119704107d2
RUN --mount=type=bind,source=os/infra/build-env.sh,target=/run/aura-infra/build-env.sh \
    --mount=type=bind,from=aura-infra-public,target=/etc/aura/infra \
    --mount=type=secret,id=infra_proxy --mount=type=secret,id=infra_proxy_http --mount=type=secret,id=infra_mtls \
    --mount=type=tmpfs,target=/run/aura-build \
    . /run/aura-infra/build-env.sh \
 && case "$(dpkg --print-architecture)" in \
      amd64) UV_T=x86_64; UV_SUM=${UV_SHA256_AMD64} ;; \
      arm64) UV_T=aarch64; UV_SUM=${UV_SHA256_ARM64} ;; \
      *) echo "uv: no pinned release for $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "$(aura_url "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${UV_T}-unknown-linux-gnu.tar.gz")" -o /run/aura-build/uv.tgz \
 && echo "${UV_SUM}  /run/aura-build/uv.tgz" | sha256sum -c - \
 && tar -xzf /run/aura-build/uv.tgz -C /run/aura-build \
 && install -m 0755 "/run/aura-build/uv-${UV_T}-unknown-linux-gnu/uv" "/run/aura-build/uv-${UV_T}-unknown-linux-gnu/uvx" /usr/local/bin/ \
 && [ "$(uv --version | cut -d' ' -f2)" = "${UV_VERSION}" ]

# pnpm (owner C14 C2): the same pinned install as the shell image (base stage,
# global ARGs above). npm and npx are the image's Node's own (node:22), unchanged.
ARG PNPM_VERSION
ARG PNPM_INTEGRITY
RUN --mount=type=bind,source=os/infra/build-env.sh,target=/run/aura-infra/build-env.sh \
    --mount=type=bind,from=aura-infra-public,target=/etc/aura/infra \
    --mount=type=secret,id=infra_proxy --mount=type=secret,id=infra_proxy_http --mount=type=secret,id=infra_mtls \
    --mount=type=tmpfs,target=/run/aura-build \
    --mount=type=secret,id=infra_npmrc \
    --mount=type=bind,source=os/pnpm,target=/run/aura-pnpm \
    . /run/aura-infra/build-env.sh \
 && node /run/aura-pnpm/install.mjs "pnpm@${PNPM_VERSION}" "${PNPM_INTEGRITY}" \
 && [ "$(pnpm --version)" = "${PNPM_VERSION}" ]

# Stream T2 (owner decision 2026-11-27): the System Terminal's session launcher. The Terminal container
# starts it as root with only SETUID/SETGID (and no-new-privileges); it runs the Terminal server as the
# non-login service uid and every session command (tmux, the shells) as the session user, for the server only.
# `aura-term-tmux` (a link) is the server's tmux. See os/term-launch/term-launch.c.
COPY os/term-launch/term-launch.c /tmp/term-launch.c
RUN mkdir -p /usr/local/libexec \
 && cc -std=gnu11 -O2 -Wall -Wextra -Werror -static -o /usr/local/libexec/aura-term-launch /tmp/term-launch.c \
 && ln -s aura-term-launch /usr/local/libexec/aura-term-tmux \
 && rm /tmp/term-launch.c

# D115: the Terminal filesystem API's one executor (os/fs-op/aura-fs.c): an unprivileged static program
# (no setuid, no capability) the Terminal runs as the session user through `aura-term-launch run`.
COPY os/fs-op/aura-fs.c /tmp/aura-fs.c
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -static -o /usr/local/libexec/aura-fs /tmp/aura-fs.c \
 && chmod 0755 /usr/local/libexec/aura-fs \
 && rm /tmp/aura-fs.c

# ─── Stage: base-rootfs ───────────────────────────────────────────────────────
# Debian-slim filesystem with the tools an app sandbox needs, exported as a
# raw rootfs that PRoot can pivot into. Using debian-slim (not Alpine) keeps
# glibc compatibility with host-side binaries bind-mounted into the rootfs.
FROM ${DOCKER_IO_REGISTRY}/library/debian:bookworm-slim AS base-rootfs

# Base-rootfs essentials — every proot inherits these at /usr/bin via its own
# rootfs (no cap-system involvement, on PATH by default). Anything more
# specialised (gh, ripgrep, bun, agent CLIs, …) stays in the toolchain store and
# is opt-in per app via `aura cap grant`.
#
# Network tooling (ssh*, nslookup), filesystem/process introspection (lsof,
# htop, ps), and a baseline editor + pager (nano, less) are present so an
# operator dropped into ANY app's terminal can debug, edit, and reach the
# outside world without first installing a thing.
RUN --mount=type=bind,source=os/infra/build-env.sh,target=/run/aura-infra/build-env.sh \
    --mount=type=bind,from=aura-infra-public,target=/etc/aura/infra \
    --mount=type=secret,id=infra_proxy --mount=type=secret,id=infra_proxy_http --mount=type=secret,id=infra_mtls \
    --mount=type=tmpfs,target=/run/aura-build \
    --mount=type=secret,id=infra_apt_auth,mode=0444 \
    . /run/aura-infra/build-env.sh \
 && apt-get update && apt-get install -y --no-install-recommends \
    bash \
    coreutils \
    curl \
    git \
    ca-certificates \
    procps \
    nodejs \
    npm \
    openssh-client \
    openssh-server \
    nano \
    less \
    htop \
    lsof \
    dnsutils \
    iproute2 \
  && rm -rf /var/lib/apt/lists/*

# ─── Stage: base ──────────────────────────────────────────────────────────────
# Same exact Node 22 release as aura-base.
FROM ${DOCKER_IO_REGISTRY}/library/node:22.23.5-bookworm-slim AS base

RUN --mount=type=bind,source=os/infra/build-env.sh,target=/run/aura-infra/build-env.sh \
    --mount=type=bind,from=aura-infra-public,target=/etc/aura/infra \
    --mount=type=secret,id=infra_proxy --mount=type=secret,id=infra_proxy_http --mount=type=secret,id=infra_mtls \
    --mount=type=tmpfs,target=/run/aura-build \
    --mount=type=secret,id=infra_apt_auth,mode=0444 \
    . /run/aura-infra/build-env.sh \
 && apt-get update && apt-get install -y --no-install-recommends \
    proot \
    bash \
    curl \
    wget \
    ca-certificates \
    git \
    procps \
    attr \
    python3 \
    make \
    g++ \
    build-essential \
    libtalloc-dev \
    pkg-config \
  && rm -rf /var/lib/apt/lists/*

# Valkey — the embedded KV store the shell spawns as a child process
# (`packages/kv-store/src/server.ts`). BSD-licensed drop-in for Redis, wire-
# and config-compatible, so `ioredis` and every consumer are unaffected.
# Copied from the official image rather than apt-installed: bookworm has no
# valkey package, and this pins the exact version. All of its shared-library
# deps (libssl3, libsystemd0, libgcrypt20, liblzma5, libzstd1, liblz4-1,
# libcap2) are already in node:22-slim's bookworm base. The valkey stage is pinned by
# tag and digest (Phase 6 G); auraos-e2e diagnose/valkey-version checks what runs.
COPY --from=valkey /usr/local/bin/valkey-server /usr/local/bin/valkey-server
COPY --from=valkey /usr/local/bin/valkey-cli    /usr/local/bin/valkey-cli

# Docker CLI — ContainerRunner uses this to drive sibling-container spawns
# via the host's docker daemon (socket bind-mounted from compose). Static
# binary from docker.com so it works on any host without adding repos.
# Arch resolved at build time via `uname -m` so the same Dockerfile produces
# a correct binary on both x86_64 hosts and Apple Silicon (linux/arm64 ⇒ aarch64).
ARG DOCKER_VERSION=29.3.1
RUN --mount=type=bind,source=os/infra/build-env.sh,target=/run/aura-infra/build-env.sh \
    --mount=type=bind,from=aura-infra-public,target=/etc/aura/infra \
    --mount=type=secret,id=infra_proxy --mount=type=secret,id=infra_proxy_http --mount=type=secret,id=infra_mtls \
    --mount=type=tmpfs,target=/run/aura-build \
    . /run/aura-infra/build-env.sh \
 && ARCH=$(uname -m) \
 && curl -fsSL "$(aura_url "https://download.docker.com/linux/static/stable/${ARCH}/docker-${DOCKER_VERSION}.tgz")" -o /tmp/docker.tgz \
 && tar -xzf /tmp/docker.tgz -C /tmp \
 && install -m 0755 /tmp/docker/docker /usr/local/bin/docker \
 && rm -rf /tmp/docker.tgz /tmp/docker \
 && docker --version

# oras — OCI Registry Access tool. Nexus uses it to push/pull both apps
# (oras push <ref> bundle.tar.gz) and @aura/* SDK packages. Static binary
# from the GitHub releases, for the build's architecture (oras names them
# like dpkg: amd64, arm64). ORAS_VERSION is build-arg-bumpable; the artifact
# format is OCI Distribution v1.1 which has been stable since 2023.
ARG ORAS_VERSION=1.2.0
RUN --mount=type=bind,source=os/infra/build-env.sh,target=/run/aura-infra/build-env.sh \
    --mount=type=bind,from=aura-infra-public,target=/etc/aura/infra \
    --mount=type=secret,id=infra_proxy --mount=type=secret,id=infra_proxy_http --mount=type=secret,id=infra_mtls \
    --mount=type=tmpfs,target=/run/aura-build \
    . /run/aura-infra/build-env.sh \
 && ARCH=$(dpkg --print-architecture) \
 && curl -fsSL "$(aura_url "https://github.com/oras-project/oras/releases/download/v${ORAS_VERSION}/oras_${ORAS_VERSION}_linux_${ARCH}.tar.gz")" -o /tmp/oras.tgz \
 && tar -xzf /tmp/oras.tgz -C /tmp oras \
 && install -m 0755 /tmp/oras /usr/local/bin/oras \
 && rm -f /tmp/oras.tgz /tmp/oras \
 && oras version

# Docker Compose plugin. Needed by SELF-UPDATE (Settings → About): the updater
# runs as a sibling container from THIS image and rebuilds the shell with
# `docker compose up -d --build`, so compose has to exist inside the image —
# the static docker CLI installed above ships no plugins. Same static-binary
# approach as the docker CLI: no repos, works on any host, arch resolved at
# build time.
ARG COMPOSE_VERSION=2.40.3
RUN --mount=type=bind,source=os/infra/build-env.sh,target=/run/aura-infra/build-env.sh \
    --mount=type=bind,from=aura-infra-public,target=/etc/aura/infra \
    --mount=type=secret,id=infra_proxy --mount=type=secret,id=infra_proxy_http --mount=type=secret,id=infra_mtls \
    --mount=type=tmpfs,target=/run/aura-build \
    . /run/aura-infra/build-env.sh \
 && ARCH=$(uname -m) \
 && curl -fsSL "$(aura_url "https://github.com/docker/compose/releases/download/v${COMPOSE_VERSION}/docker-compose-linux-${ARCH}")" \
      -o /usr/local/lib/docker/cli-plugins/docker-compose --create-dirs \
 && chmod +x /usr/local/lib/docker/cli-plugins/docker-compose \
 && docker compose version

# Docker buildx plugin (D94 IC-3, G5): BuildKit for the in-shell build paths
# (BaseImage, and the release builder), so secret mounts and the named
# infrastructure context work there too, not only in the host's compose build.
ARG BUILDX_VERSION=0.29.1
RUN --mount=type=bind,source=os/infra/build-env.sh,target=/run/aura-infra/build-env.sh \
    --mount=type=bind,from=aura-infra-public,target=/etc/aura/infra \
    --mount=type=secret,id=infra_proxy --mount=type=secret,id=infra_proxy_http --mount=type=secret,id=infra_mtls \
    --mount=type=tmpfs,target=/run/aura-build \
    . /run/aura-infra/build-env.sh \
 && ARCH=$(dpkg --print-architecture) \
 && curl -fsSL "$(aura_url "https://github.com/docker/buildx/releases/download/v${BUILDX_VERSION}/buildx-v${BUILDX_VERSION}.linux-${ARCH}")" \
      -o /usr/local/lib/docker/cli-plugins/docker-buildx \
 && chmod +x /usr/local/lib/docker/cli-plugins/docker-buildx \
 && docker buildx version

# Replace Debian's proot (5.3.x with EFAULT on Rust-compiled native modules
# like Tailwind 4 Oxide / jiti) with a fresh build from upstream proot-me.
# /usr/local/bin precedes /usr/bin in PATH, so this version wins everywhere
# `proot` is invoked by name. Without this, apps with native deps that hit
# the EFAULT bug must opt out via `useProot: false` in their manifest —
# which defeats the per-app-sandbox isolation we want.
# The clone goes through registries.git.rewrites (the rendered gitconfig).
RUN --mount=type=bind,source=os/infra/build-env.sh,target=/run/aura-infra/build-env.sh \
    --mount=type=bind,from=aura-infra-public,target=/etc/aura/infra \
    --mount=type=secret,id=infra_proxy --mount=type=secret,id=infra_proxy_http --mount=type=secret,id=infra_mtls \
    --mount=type=tmpfs,target=/run/aura-build \
    --mount=type=secret,id=infra_git \
    . /run/aura-infra/build-env.sh \
 && git clone --depth 1 https://github.com/proot-me/proot /tmp/proot-src \
 && make -C /tmp/proot-src/src -j$(nproc) \
 && install -m 0755 /tmp/proot-src/src/proot /usr/local/bin/proot \
 && rm -rf /tmp/proot-src

# pnpm: the pinned install (global ARGs at the top, D94-PNPM). yarn stays on
# corepack as before.
ARG PNPM_VERSION
ARG PNPM_INTEGRITY
RUN --mount=type=bind,source=os/infra/build-env.sh,target=/run/aura-infra/build-env.sh \
    --mount=type=bind,from=aura-infra-public,target=/etc/aura/infra \
    --mount=type=secret,id=infra_proxy --mount=type=secret,id=infra_proxy_http --mount=type=secret,id=infra_mtls \
    --mount=type=tmpfs,target=/run/aura-build \
    --mount=type=secret,id=infra_npmrc \
    --mount=type=bind,source=os/pnpm,target=/run/aura-pnpm \
    . /run/aura-infra/build-env.sh \
 && corepack enable yarn \
 && node /run/aura-pnpm/install.mjs "pnpm@${PNPM_VERSION}" "${PNPM_INTEGRITY}" \
 && [ "$(pnpm --version)" = "${PNPM_VERSION}" ]

WORKDIR /workspace

# ─── Stage: toolchain ─────────────────────────────────────────────────────────
# Builds /os/toolchain — shared tool layer bind-mounted into every PRoot app
FROM base AS toolchain

RUN mkdir -p /os/toolchain/bin /os/toolchain/lib

# Copy system tools into toolchain so PRoot apps can bind-mount them selectively.
# docker is here as a client binary only: no app gets the Docker socket (J.7;
# only the shell and an approved root tab hold it), so for an app that lists
# 'docker' or '*' in tools[] it has no daemon to talk to.
RUN cp $(which git) /os/toolchain/bin/git && \
    cp $(which curl) /os/toolchain/bin/curl && \
    cp $(which bash) /os/toolchain/bin/bash && \
    cp $(which docker) /os/toolchain/bin/docker && \
    cp $(which oras) /os/toolchain/bin/oras

# Debian-slim base rootfs for PRoot apps (shared, glibc-compatible)
COPY --from=base-rootfs / /os/base-rootfs

# The in-environment session launcher (stream J, D74): a static binary the
# shell stages for the session broker (core SessionBroker.ts).
COPY os/session-enter/ /os/session-enter/
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -static -o /os/session-enter/aura-session-enter /os/session-enter/session-enter.c
# D115 Stage B: the filesystem executor the broker stages next to it (`aura-session-enter fs` execs it in a jump session).
COPY os/fs-op/ /os/fs-op/
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -static -o /os/fs-op/aura-fs /os/fs-op/aura-fs.c
# The atomic app-tree switch of installs (Phase 7a, core nexus/Installer.ts):
# renameat2(RENAME_EXCHANGE) + fsync. No runtime fallback: without it installs refuse.
COPY os/rename-exchange/ /os/rename-exchange/
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -static -o /os/rename-exchange/aura-rename-exchange /os/rename-exchange/rename-exchange.c

# ─── Stage: deps ──────────────────────────────────────────────────────────────
FROM base AS deps

COPY package.json pnpm-workspace.yaml ./

# Copy package manifests for workspace packages
COPY packages/core/package.json ./packages/core/package.json
COPY packages/kv-store/package.json ./packages/kv-store/package.json
COPY packages/shell/package.json ./packages/shell/package.json
COPY packages/app-sdk/package.json ./packages/app-sdk/package.json
COPY packages/ui/package.json ./packages/ui/package.json
COPY packages/aura-cli/package.json ./packages/aura-cli/package.json

RUN --mount=type=bind,source=os/infra/build-env.sh,target=/run/aura-infra/build-env.sh \
    --mount=type=bind,from=aura-infra-public,target=/etc/aura/infra \
    --mount=type=secret,id=infra_proxy --mount=type=secret,id=infra_proxy_http --mount=type=secret,id=infra_mtls \
    --mount=type=tmpfs,target=/run/aura-build \
    --mount=type=secret,id=infra_npmrc \
    . /run/aura-infra/build-env.sh \
 && pnpm install

# ─── Stage: build ─────────────────────────────────────────────────────────────
FROM deps AS build

COPY . .

RUN pnpm --filter @aura/core build
RUN pnpm --filter @aura/kv-store build
RUN pnpm --filter @aura/ui build
RUN pnpm --filter @aura/app-sdk build
RUN pnpm --filter @aura/cli build
RUN pnpm --filter @aura/shell build

# ─── Stage: development ───────────────────────────────────────────────────────
# Used by docker-compose for local dev — code is volume-mounted from host
FROM base AS development

ENV NODE_ENV=development
ENV AURA_APPS_DIR=/workspace/apps
ENV AURA_DATA_DIR=/data
ENV AURA_BASE_ROOTFS=/os/base-rootfs
ENV AURA_TOOLCHAIN_DIR=/os/toolchain
ENV AURA_APP_PORT_START=4001
ENV AURA_APP_PORT_END=4999

EXPOSE 3000
EXPOSE 4001-4100

# The toolchain at dev image build time. The host's bash/git/curl are still
# copied into /os/toolchain/bin/ for opt-in per-app bind-mounts, but the
# base-rootfs below also has its own copies (apps default to those). Agent
# CLIs are not baked in: they come through the capability
# system (`aura cap install`, the toolchain store on /data; audit #8).
RUN mkdir -p /os/toolchain/bin /os/toolchain/lib && \
    cp $(which git) /os/toolchain/bin/git && \
    cp $(which curl) /os/toolchain/bin/curl && \
    cp $(which bash) /os/toolchain/bin/bash && \
    cp $(which docker) /os/toolchain/bin/docker

# Debian-slim PRoot base rootfs (glibc-compatible — same libc as host binaries)
COPY --from=base-rootfs / /os/base-rootfs

# The in-environment session launcher (stream J, D74; core SessionBroker.ts).
# Without it (an image from before J) the shell compiles the same source once.
COPY os/session-enter/ /os/session-enter/
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -static -o /os/session-enter/aura-session-enter /os/session-enter/session-enter.c
# D115 Stage B: the filesystem executor the broker stages next to it (`aura-session-enter fs` execs it in a jump session).
COPY os/fs-op/ /os/fs-op/
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -static -o /os/fs-op/aura-fs /os/fs-op/aura-fs.c
# The atomic app-tree switch of installs (Phase 7a, core nexus/Installer.ts):
# renameat2(RENAME_EXCHANGE) + fsync. No runtime fallback: without it installs refuse.
COPY os/rename-exchange/ /os/rename-exchange/
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -static -o /os/rename-exchange/aura-rename-exchange /os/rename-exchange/rename-exchange.c

# Master-container PATH. aura-shell is the OS itself, not a sandbox, so it
# gets the whole toolchain instead of a per-app `tools[]` allowlist — see
# os/toolchain-path.sh for the reasoning and why it's the volume mirror
# rather than /os/toolchain/bin. ENV covers the shell process and its
# children plus `bash -i` (what `aura jump --master` execs); the profile.d
# copy covers LOGIN shells, where Debian's /etc/profile hard-resets root's
# PATH and would otherwise drop this. Kept as the last layers before CMD so
# editing them doesn't invalidate the expensive npm/rootfs layers above.
ENV PATH=$PATH:/data/aura/toolchain/bin
COPY os/toolchain-path.sh /etc/profile.d/aura-toolchain.sh

# Master-container HOME. The master's own filesystem is an image layer, so a
# $HOME of /root means every tool's state — CLI logins and session
# history, `gh auth`, ssh keys, any dotfile any future tool writes — is
# destroyed by the next rebuild, recreate, or host reboot that recreates the
# container. Pointing HOME at the app-data volume makes tool state persist for
# EVERY tool at once, with no per-tool list of "paths worth keeping" to
# maintain and no work needed when a new tool shows up.
#
# Same philosophy as a user's home, DIFFERENT home: the master is the OS
# operator context, not a user, so it gets its own home
# (/data/aura/home/master) and never sees a user's Private Home (D116 M-e:
# the former /home/aura link to the owner's home is gone; personal sessions
# get /home/<account> through the Home Resolver). See
# packages/core/src/homes/HomeResolver.ts.
#
# Symlinks rather than compose `volume-subpath` mounts: a subpath mount fails
# on a first boot when the dir doesn't exist yet. The CMD creates the master's
# dir before anything reads HOME; the user's Private Home is created by the
# kernel Home Resolver as its user (D65, D70), never here as root.
ENV HOME=/home/master

# Corepack (yarn only since D94-PNPM; pnpm is os/pnpm's npm install, which
# has no cache under $HOME) caches what it downloads under $HOME. Moving HOME
# onto the volume once made corepack re-download and BLOCK on its interactive
# "Do you want to continue? [Y/n]" prompt (compose gives this container a TTY),
# so the OS never finished booting. Pin COREPACK_HOME at the image's cache and
# disable the prompt: the package manager belongs to the IMAGE, only
# user/tool state belongs to the volume.
ENV COREPACK_HOME=/root/.cache/node/corepack
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

WORKDIR /workspace

# The aura CLI is built from /workspace (volume-mounted in dev). Initial build
# + wrapper-script install + esbuild watcher in the background → every edit
# under packages/aura-cli/src/ rebuilds dist/aura.cjs in place, and the wrapper
# script always execs the current build.
#
# IMPORTANT: install /usr/local/bin/aura and /os/toolchain/bin/aura as
# wrapper SCRIPTS, not symlinks. PRoot binds the toolchain entry into each
# sandbox at /usr/local/bin/aura; if the bind source is a symlink, `lstat`
# inside the PRoot sees the destination as a symlink but `readlink` returns
# EINVAL → Node's `realpathSync` in run_main blows up. A wrapper script is
# a regular file, bind cleanly, and execs `node` with the final path so
# Node never has to readlink the bind destination.
# NOTE: every workspace package under packages/* is now consumed via its
# built dist/ (main → ./dist/index.js, @aura/app-sdk/integration →
# ./dist/integration.mjs, @aura/ui styles, …), so the shell dev server (and
# app astro.config.mjs files that import @aura/app-sdk/integration) crash on a
# fresh clone / bind-mount unless the packages are built first. Build ALL of
# packages/* via a single recursive, dependency-ordered pnpm run so this never
# drifts again when a package is added or flips to dist exports — an earlier
# hardcoded core/kv-store/cli list silently missed @aura/ui and @aura/app-sdk.
# The steps live in os/boot.sh (from the checkout), which also serves the
# "AuraOS is starting" splash on :3000 while they run (os/boot-splash.mjs)
# and logs every step to /data/aura/boot/boot.log.
CMD ["sh", "/workspace/os/boot.sh"]

# ─── Stage: release ───────────────────────────────────────────────────────────
# The Normal layout's image (Phase 6 L; docker-compose.release.yml), built by the
# release builder per release (os/release/builder.mjs, SHELL_TARGET). The
# development image plus the entry and host-recovery scripts: no source, no
# build. The release tree comes from the data volume, read-only at
# /releases/<id>; os/release-entry.sh links it at /workspace and starts the
# shell. os/release-ctl.sh is the host recovery (status, rollback, use <id>),
# run from any kept tag with only the data volume and the socket; it uses the
# image's own copies of the dependency-free release modules, never a release's.
FROM development AS release
COPY os/release/layout.mjs os/release/lock.mjs os/release/durable.mjs os/release/activate.mjs os/release/floor.mjs /os/release/
# activate.mjs (stream U: the one pointer writer; release-ctl.sh imports it) needs the verifier beside it,
# and both the main-module check.
COPY os/release-verify.mjs os/main-module.mjs /os/
COPY os/release-entry.sh os/release-ctl.sh /os/
RUN chmod 0755 /os/release-entry.sh /os/release-ctl.sh
ENV NODE_ENV=production
CMD ["/os/release-entry.sh"]
