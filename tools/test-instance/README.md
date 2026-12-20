# AuraOS test instance

Run the test instance on a **separate VM or Docker host**. Do not run it on the live Docker daemon.

## Why the same daemon is unsupported

Every AuraOS installation names its Docker resources after its own scope (`aura-<scope>-shell`, `aura-<scope>-net`, `aura-<scope>-app-data`, ...; the scope is derived from the `systemId` in `aura/system.json`) and labels them `aura.system-id=<systemId>`. That keeps the names of two installations apart, but labels are not a security boundary: the shell gets root-equivalent access through its Docker socket, and a copy next to its source on one daemon is not supported in the alpha. So:

- Never give the test instance the live host's `/var/run/docker.sock`.
- Never run its `docker compose` with `DOCKER_HOST` or a context that points at the live daemon. The compose socket mount resolves on whichever daemon runs it.
- Never publish its port on an untrusted network.

## Prerequisites

- A Linux VM or host with its own Docker Engine and a current Compose v2 that supports `!override` (checked with v2.40.3).
- Named volumes with `volume-subpath` support, which AuraOS uses for app mounts (Docker Engine 26 or later).
- Disk for the images, the checkout, and the data copy.
- `bash`, GNU `find`, `tar`, and coreutils wherever you run these tools.

If you clone a VM image, give it a new Docker engine ID. A cloned ID makes the preflight refuse.

## 1. Record the daemon IDs

On the **live host**:

```sh
docker info --format '{{.ID}}'                # LIVE_ID
docker exec aura-<scope>-shell git -C /workspace rev-parse HEAD   # COMMIT (the live shell's name; `make ps` lists it)
```

On the **test host**, set both values and record the test daemon's ID:

```sh
export LIVE_ID=<live id> COMMIT=<commit>
export TEST_ID=$(docker info --format '{{.ID}}')
```

## 2. A checkout of its own

Run everything on the test host, so compose bind paths resolve there. The test instance always gets its **own** checkout: never point it at the checkout (or the `.env`) of another installation, because the shell writes build outputs into its checkout and an in-instance Rebuild or Update recreates whatever its `.env` declares.

```sh
sudo install -d -o "$USER" /srv/auraos-test
git clone <https-repo-url> /srv/auraos-test
cd /srv/auraos-test
git checkout --detach "$COMMIT"
```

Do not copy Git credentials to this host. Use a read-only HTTPS remote.

## 3. Choose the port and URL

The shell listens on port 3000 in its container. Record the binding (this host only) and the PRoot setting in the checkout's `.env`; `make up` refuses without them:

```sh
sh os/developer-env.sh write --dir . --bind 127.0.0.1 --proot false
```

From your workstation, open a tunnel and use `http://127.0.0.1:13000`:

```sh
ssh -N -L 13000:127.0.0.1:3000 user@test-vm
```

Keep app ports (4001-4999) closed at the VM firewall as well.

## 4. Verify isolation before first boot

```sh
tools/test-instance/check-isolation.sh \
  --docker-host unix:///var/run/docker.sock --live-id "$LIVE_ID"
```

| Exit code | Meaning |
|---|---|
| `0` | A different daemon with no AuraOS resources |
| `1` | Refused: the live daemon, or existing AuraOS resources |
| `2` | Could not verify. Treat as unsafe |

The script is read-only. It runs `docker info`, `ps`, `volume ls`, and `network ls`. Do not continue unless it exits `0`.

After first boot, the test daemon has AuraOS resources. Pass the ID you recorded **before** first boot with `--allow-test-instance "$TEST_ID"`. This flag cannot accept the live daemon ID.

## 5. A clean instance

Skip to step 7: `make up` writes a new identity into `.env` (`os/install/identity-env.sh`, once) before anything is created.

## 6. An instance from a data copy

A copy must never come up under its source's identity. The order is fixed: copy, **reidentify** (data only), then **redeclare** the copy's own deployment from the new identity, then boot.

### 6.1 Make the copy

Valkey is live on a running system, so never copy a running `/data`. Use one of these sources:

1. **Filesystem or VM snapshot (preferred).** Take an atomic snapshot of the volume that holds `/data` and mount it read-only. Find it on the live host with `docker volume inspect -f '{{.Mountpoint}}' aura-<scope>-app-data`.
2. **Stopped instance.** In a planned maintenance window, stop the shell **and** every sibling app and sidecar container. Sibling containers also write to this volume.

Preview first, then apply:

```sh
tools/test-instance/copy-data.sh --source /mnt/aura-snapshot --dest /srv/aura-copy
tools/test-instance/copy-data.sh --source /mnt/aura-snapshot --dest /srv/aura-copy \
  --apply --confirm-stopped-snapshot
```

`--confirm-stopped-snapshot` overrides heuristics only, such as recent KV writes. The script always refuses if it observes a Valkey process or running container on the source.

**What is copied:** `scopes/`, `apps/`, and `nexus/`. Everything else is left behind.

**Always excluded:** `aura/secrets/`, `context/.masterkey`, `kv-redis-backup.orig`, `kv-migration.json`, `aura/runtime`, `aura/mounts`, `aura/warm-pool.json`, `aura/boot`, and `aura/update`.

**Optional:**

- `--include-kv` copies `kv/`.
- Homes are personal (D96 RC6): no Private Home (`aura/home`) or App Home (`aura/apphomes`) content is copied unless a tree inside one is named with `--include-home PATH` (repeatable, e.g. `aura/home/default/work`). Inside a named tree no hidden entry (dotfiles, dot-dirs; `.git` excepted) and none of the credential names below is copied, so an unknown tool's login stays behind too.

**Credential names are excluded at any depth in every copied root**, case-insensitively: `.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `*credential*`, `*secret*`, `*token*`, `auth.json`, Git configs, `.ssh`, `.docker`, `.claude*`, `.codex`, `.config`, `.gitconfig`, shell histories, `.netrc`, `.gnupg`, `.aws`, `.kube`, `.azure`, `.gemini`, `.npmrc`, `.pypirc`, and `.pgpass`. The match is deliberately broad, so harmless names such as `node_modules/js-tokens` are left out too. Reinstall dependencies on the test instance. The summary lists excluded names, never contents.

**The master key and KV are a pair.** Context values in KV are sealed with `context/.masterkey`. By default both are excluded, so **Context secrets are not copied**. With `--include-kv`, the sealed values are present but cannot be decrypted, and AuraOS generates a new key.

**App data may still embed tokens** in databases, caches, or logs. The script excludes by name and cannot detect tokens inside files. Review the copy and keep it private.

Symlinks are kept only if they are relative and resolve inside copied data. A hardlink is copied only if every name of its file is in the copy set. Sockets, FIFOs, and devices are not copied.

### 6.2 Reidentify

`aura system reidentify` gives the copy a new `systemId` and new keys and invalidates its sessions and tokens. It changes data only: no `.env`, no `compose.env`, no Docker resource. `copy-data.sh` runs it on the destination when the `aura` CLI is on `PATH`; otherwise run it yourself before seeding:

```sh
AURA_DATA_DIR=/srv/aura-copy aura system reidentify --yes
```

### 6.3 Seed a neutral volume

Move the copy to the test host if you made it elsewhere. Put it into a **neutral** volume: unlabelled, and not named like an AuraOS resource (no `aura-` prefix). `AURA_HELPER_IMAGE` below is any local image with `sh` and `cp` (for example a `node` or `debian` image you already pulled):

```sh
docker volume create test-copy-data
docker run --rm --network none -v test-copy-data:/data -v /srv/aura-copy:/src:ro \
  --entrypoint sh "$AURA_HELPER_IMAGE" -c 'find /src -mindepth 1 -maxdepth 1 -exec cp -a {} /data/ \;'
```

### 6.4 Redeclare the checkout's identity from the copy

```sh
cd /srv/auraos-test
AURA_HELPER_IMAGE="$AURA_HELPER_IMAGE" sh os/install/identity-env.sh --redeclare-from --volume test-copy-data .env
```

It reads `aura/system.json` from the volume in a one-off container (`--network none`, read-only) and writes `AURA_SYSTEM_ID`, `AURA_SCOPE` and `COMPOSE_PROJECT_NAME` for that identity into `.env` (atomically; every other line is kept). It refuses (exit 3, nothing written) when:

- `system.json` on the volume is missing or not a valid identity;
- the volume is labelled `aura.system-id` for another installation;
- a container of another installation uses the volume (any kind, stopped included);
- this may be the original: an unlabelled container uses the volume (an older shell carries no labels), or any container (any state), volume or network labelled with the `systemId` the `.env` declared before still exists on this daemon. On a separate test host there is none. `--orphan-runtime --confirm-orphan <previous systemId>` (none declared: `--confirm-orphan <volume>`) leaves them behind deliberately; they are listed.

The helper image must already be on the host (`--pull never`). A daemon that cannot be reached exits 1.

When `.env` already declares that identity it changes nothing (exit 0). `make up` and `make identity` never redeclare.

### 6.5 Move the data into the instance's own volume

Compose creates `aura-<scope>-app-data`, labelled for the copy's `systemId`. Copy the neutral volume into it, then remove the neutral one:

```sh
docker compose build
docker compose create
SCOPE=$(sed -n 's/^AURA_SCOPE=//p' .env)
docker run --rm --network none -v test-copy-data:/src:ro -v "aura-$SCOPE-app-data:/data" \
  --entrypoint sh "$AURA_HELPER_IMAGE" -c 'find /src -mindepth 1 -maxdepth 1 -exec cp -a {} /data/ \;'
docker volume rm test-copy-data
```

### 6.6 Normal layout

A copy of a Normal-layout installation follows the same order, with the release tools instead of the checkout (the copy's daemon needs the release images): restore into a neutral volume, reidentify, create `aura-<scope>-app-data` with the copy's labels and copy into it (or keep the neutral volume), then redeclare `compose.env` with its one writer and start it. `<C>` is the copy's new `systemId` (`aura/system.json` after step 6.2) and `<scope>` its scope (the first 8 hex of `sha256("aura-scope/1:<C>")`); the labels are the ones `install.sh` gives the data volume:

```sh
docker volume create --label aura.system-id=<C> --label aura.managed-by=auraos --label aura.kind=volume \
  --label aura.logical=app-data --label aura.contract=1 aura-<scope>-app-data
# copy the neutral volume into it as in step 6.5, then:
docker run --rm --security-opt label=disable -e AURA_APP_DATA_VOLUME=<volume> -v <volume>:/data \
  -v /var/run/docker.sock:/var/run/docker.sock <release image> /os/release-ctl.sh env --redeclare --confirm redeclare
docker run --rm --security-opt label=disable -v <volume>:/data \
  -v /var/run/docker.sock:/var/run/docker.sock <release image> /os/release-ctl.sh up
```

`AURA_APP_DATA_VOLUME` must name the volume mounted at `/data`. The refusals are those of step 6.4 (the override is the same `--orphan-runtime --confirm-orphan <previous systemId>`), plus: a started deployment whose `compose.env` declares no `systemId` is a pre-D121 installation and moves with the D121 migration (`release-ctl.sh migrate-d121`), never with a redeclare.

## 7. First boot

```sh
make up
docker logs -f "aura-$(sed -n 's/^AURA_SCOPE=//p' .env)-shell"
```

`make up` keeps the identity in `.env`, checks the recorded binding and creates `aura-<scope>-net`, `aura-<scope>-node-modules` and `aura-<scope>-shell`, all labelled for this instance's `systemId`. A Rebuild or Update inside the instance acts on these only.

Run the smoke test from a checkout that includes `tools/smoke`:

```sh
pnpm smoke --target http://127.0.0.1:13000 --tier test-instance
```

Because the instance has no Context secrets, apps that need them may fail until you add test-only values.

Do not use Settings -> Update on the test instance unless you are testing updates. It fetches from the checkout's Git remote.

## Nested Docker caveats

Prefer a VM. If the test daemon runs inside a container (Docker-in-Docker):

- **`AURA_HOST_WORKSPACE` must be a path the test daemon can see.** `ContainerRunner` passes it to `docker -v` as the bind source for system apps. Compose defaults it to `$PWD`. If the path exists only outside the nested daemon, Docker creates an empty directory and apps see an empty `/workspace`. Run compose inside the nested environment, from the checkout at that path.
- **The socket must be the nested daemon's.** The compose mount `/var/run/docker.sock` resolves in the daemon's filesystem. Check it with step 4.
- **Cross-app mounts need mount propagation.** `canPropagateMounts()` (`ContainerRunner.ts:419`) requires `/data` in the shell to be `shared:` or `master:`. `MountManager` also starts a privileged helper with `-v /:/host:rshared`, which needs the daemon's `/` to be a shared mount. In the nested environment, run `mount --make-rshared /` before starting its daemon. Verify from the test host:

  ```sh
  docker exec "aura-$(sed -n 's/^AURA_SCOPE=//p' .env)-shell" grep ' /data ' /proc/self/mountinfo
  ```

  The line must include `shared:` or `master:`. If not, mounts are reported as unavailable.

## Reset and destroy

Run these **on the test host only**. Each block starts with the guard, so a failed check stops it.

**Reset** (removes containers and data, keeps the checkout and copy):

```sh
cd /srv/auraos-test
tools/test-instance/check-isolation.sh --docker-host unix:///var/run/docker.sock \
  --live-id "$LIVE_ID" --allow-test-instance "$TEST_ID" || exit 1
SID=$(sed -n 's/^AURA_SYSTEM_ID=//p' .env)
[ -n "$SID" ] || exit 1
docker compose stop aura-os
docker ps -aq --filter "label=aura.system-id=$SID" | xargs -r docker rm -f
docker compose down -v --remove-orphans
docker volume ls -q --filter "label=aura.system-id=$SID" | xargs -r docker volume rm
docker network ls -q --filter "label=aura.system-id=$SID" | xargs -r docker network rm
```

Only resources labelled with this instance's `systemId` are removed, never by a name prefix. Then repeat step 6 (or step 5) and the first boot.

**Destroy:** run the reset, then remove the local files and images, or delete the VM:

```sh
docker image rm aura-base "aura-$(sed -n 's/^AURA_SCOPE=//p' .env)-shell:dev"
sudo rm -rf /srv/auraos-test /srv/aura-copy
```
