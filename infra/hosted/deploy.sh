#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || ! -f $1 ]]; then
  printf 'Usage: bash infra/hosted/deploy.sh /path/to/hosted.env\n' >&2
  exit 2
fi

env_file=$(realpath -- "$1")
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
export COMPOSE_PARALLEL_LIMIT="${COMPOSE_PARALLEL_LIMIT:-1}"
compose=(docker compose --project-directory "$repo" --env-file "$env_file"
  -f "$repo/docker-compose.yml" -f "$repo/compose.hosted.yml" --profile apps)

"${compose[@]}" config --quiet
"${compose[@]}" build auth users movie rooms gateway notification transcode-worker web
"${compose[@]}" up -d --wait --wait-timeout 240 postgres notifications-postgres \
  rooms-postgres movie-postgres users-mongo rooms-redis rabbitmq meilisearch minio
"${compose[@]}" run --rm minio-init
"${compose[@]}" run --build --rm migrations
"${compose[@]}" up -d --no-build --wait --wait-timeout 240 \
  auth users movie rooms gateway notification transcode-worker web prometheus grafana
"${compose[@]}" up -d --no-build ingress
"${compose[@]}" ps
