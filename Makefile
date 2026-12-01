.PHONY: aura-base identity up down restart logs ps

## aura-base — build the sibling-container image that ContainerRunner spawns
## from (the `aura-base` stage of the Dockerfile). `docker compose up` builds
## it too (build-only `aura-base` service), so this target is only a shortcut.
## Re-run it whenever you change that stage.
aura-base:
	docker compose build aura-base

## identity — D121 O3: the installation identity in .env (AURA_SYSTEM_ID, AURA_SCOPE, COMPOSE_PROJECT_NAME=aura-<scope>),
## created once before any installation-owned resource; the compose file names everything aura-<scope>-<logical>.
identity:
	@sh os/install/identity-env.sh .env

## up — bring AuraOS up; compose builds aura-base first (depends_on). The checkout's .env must record the
## port binding and PRoot setting (D117.6/D117.7): os/developer-env.sh write --dir . --bind 127.0.0.1 --proot false
up: identity
	sh os/developer-env.sh check --dir .
	docker compose up -d --build aura-os

down:
	docker compose down

restart:
	docker compose restart aura-os

logs:
	docker compose logs -f aura-os

ps:
	@# D121 (C14): Aura-managed workloads by their ownership label (never by a name prefix); the system-id column tells installations apart.
	docker ps --filter 'label=aura.managed-by=auraos' --format 'table {{.Names}}\t{{.Label "aura.kind"}}\t{{.Label "aura.system-id"}}\t{{.Status}}\t{{.Ports}}'
