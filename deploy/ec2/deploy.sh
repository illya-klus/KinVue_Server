#!/bin/bash
# (Re)deploy the KinVue demo stack on the EC2 host. Runs as root.
# First run: called by bootstrap.sh. Later runs: CI/CD through SSM
# (`node deploy/ec2/aws/kinvue-ec2.mjs deploy`) or by hand over SSM shell.
#
#   deploy.sh [server-ref] [client-ref]   # empty ref = keep the current one
#
# Images are built on the host: no registry, nothing to pay for or log in to.
set -euo pipefail
exec > >(tee -a /var/log/kinvue-deploy.log) 2>&1

ROOT=/opt/kinvue
# shellcheck source=/dev/null
. "$ROOT/host.env" # REGION, PREFIX, STORAGE
SERVER_REF="${1:-}"
CLIENT_REF="${2:-}"
STEP="start"
# One deploy at a time (Server and Client pipelines may fire together).
if [ -z "${KINVUE_DEPLOY_LOCKED:-}" ]; then
  exec 9>/var/lock/kinvue-deploy.lock
  flock 9
  export KINVUE_DEPLOY_LOCKED=1
fi
export PATH="/snap/bin:$PATH"

put() { # name value [type]
  aws ssm put-parameter --region "$REGION" --name "$PREFIX/$1" --value "$2" \
    --type "${3:-String}" --overwrite >/dev/null || true
}
status() { STEP="$1"; echo "=== $(date -Is) $1"; put status "$1"; }
trap 'put status "failed at: $STEP (see /var/log/kinvue-deploy.log)"' ERR

checkout() { # dir ref
  [ -n "$2" ] || return 0
  git -C "$1" fetch --depth 1 origin "$2"
  git -C "$1" checkout -q --force FETCH_HEAD
}

if [ -n "$SERVER_REF$CLIENT_REF" ]; then
  status "fetching code"
  checkout "$ROOT/KinVue_Server" "$SERVER_REF"
  checkout "$ROOT/KinVue_Client" "$CLIENT_REF"
  # This file may have just changed: continue with the new version.
  exec bash "$ROOT/KinVue_Server/deploy/ec2/deploy.sh"
fi
put server-commit "$(git -C "$ROOT/KinVue_Server" rev-parse --short HEAD)"
put client-commit "$(git -C "$ROOT/KinVue_Client" rev-parse --short HEAD)"

cd "$ROOT/KinVue_Server"
FILES=(-f docker-compose.yml -f deploy/ec2/compose.demo.yml -f deploy/ec2/compose.demo.ec2.yml)
[ "$STORAGE" = "s3" ] && FILES+=(-f deploy/ec2/compose.demo.s3.yml)
C=(docker compose "${FILES[@]}" --env-file .env.example --env-file "$ROOT/demo.env")
retry() { for attempt in 1 2 3; do "$@" && return 0; echo "retry $attempt: $*"; sleep 10; done; return 1; }

status "building images"
# One at a time: parallel builds of 8 Node images do not fit in 8 GB.
for service in gateway users movie rooms notification transcode-worker auth web; do
  retry "${C[@]}" --profile apps build "$service"
done
retry "${C[@]}" --profile tools build tools

status "starting data plane"
# retry: a fresh RabbitMQ volume can fail its first boot (.erlang.cookie
# eacces) and comes up healthy after its restart; seen on a local stack.
DATA=(postgres movie-postgres notifications-postgres rooms-postgres users-mongo rooms-redis rabbitmq meilisearch)
if [ "$STORAGE" = "s3" ]; then
  retry "${C[@]}" up -d --wait --wait-timeout 300 "${DATA[@]}"
else
  retry "${C[@]}" up -d --wait --wait-timeout 300 "${DATA[@]}" minio
  "${C[@]}" run --rm minio-init
fi

status "running migrations"
"${C[@]}" --profile tools run --rm tools

status "starting services"
"${C[@]}" --profile apps up -d --wait --wait-timeout 600 --remove-orphans

# Keep the small disk small: drop build cache and replaced images.
docker builder prune -af --filter "until=1h" >/dev/null || true
docker image prune -f >/dev/null || true

status "ready"
