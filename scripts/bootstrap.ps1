# Phase 0 bootstrap — safe to re-run.
$ErrorActionPreference = 'Stop'

$root    = Split-Path -Parent $PSScriptRoot
$compose = Join-Path $root 'infra\docker-compose.yml'
$envFile = Join-Path $root 'infra\.env'
$example = Join-Path $root 'infra\.env.example'

if (-not (Test-Path $envFile)) {
    Copy-Item $example $envFile
    Write-Host 'Created infra/.env from .env.example' -ForegroundColor Yellow
}

function Get-EnvValue([string]$key, [string]$default) {
    $line = Get-Content $envFile | Where-Object { $_ -match "^\s*$key=" } | Select-Object -First 1
    if ($null -eq $line) { return $default }
    return ($line -split '=', 2)[1].Trim()
}

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    throw 'Docker not found. Install Docker Desktop and enable the WSL2 backend.'
}
docker info *> $null
if ($LASTEXITCODE -ne 0) { throw 'Docker is not running. Start Docker Desktop first.' }

Write-Host 'Starting the $0 stack (first run can take a few minutes)...'
docker compose --env-file $envFile -f $compose up -d --wait
if ($LASTEXITCODE -ne 0) {
    throw "Stack did not become healthy. Inspect with: docker compose --env-file infra\.env -f infra\docker-compose.yml logs"
}

$db   = Get-EnvValue 'POSTGRES_DB' 'hazard'
$user = Get-EnvValue 'POSTGRES_USER' 'hazard'

Write-Host "`nVerifying PostGIS..." -ForegroundColor Cyan
docker compose --env-file $envFile -f $compose exec -T postgres `
    psql -U $user -d $db -c 'SELECT PostGIS_Version();'

Write-Host "`nStack is up." -ForegroundColor Green
Write-Host "  Postgres   localhost:$(Get-EnvValue 'POSTGRES_PORT' '5432')  (db=$db, user=$user)"
Write-Host "  Redis      localhost:$(Get-EnvValue 'REDIS_PORT' '6379')"
Write-Host "  MinIO      localhost:$(Get-EnvValue 'MINIO_API_PORT' '9000')  console :$(Get-EnvValue 'MINIO_CONSOLE_PORT' '9001')"
Write-Host "  Airflow    http://localhost:$(Get-EnvValue 'AIRFLOW_PORT' '8080')"
Write-Host "`nAirflow standalone prints a generated admin password in its logs:"
Write-Host '  docker compose --env-file infra\.env -f infra\docker-compose.yml logs airflow' -ForegroundColor DarkGray
