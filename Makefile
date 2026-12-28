# Optional: run from WSL/Linux with `make`. On Windows use scripts\bootstrap.ps1.
COMPOSE = docker compose --env-file infra/.env -f infra/docker-compose.yml

.PHONY: up down restart ps logs db airflow verify train cache serve test

up:
	$(COMPOSE) up -d --wait

down:
	$(COMPOSE) down

restart:
	$(COMPOSE) restart

ps:
	$(COMPOSE) ps

logs:
	$(COMPOSE) logs -f

db:
	$(COMPOSE) exec postgres psql -U hazard -d hazard

airflow:
	$(COMPOSE) logs -f airflow

verify:
	$(COMPOSE) exec -T postgres psql -U hazard -d hazard -c "SELECT PostGIS_Version();"

train:
	python -m ml.train
	python -m serving.cache_warmer

serve:
	$(COMPOSE) --profile serving up -d --wait --build api web

test:
	python -m pytest -q
