#!/usr/bin/env bash
# Prepares a fresh Ubuntu VM and starts the hosted KinVue stack from this checkout.
# Usage: PUBLIC_HOST=kinvue.example.org ACME_EMAIL=operator@example.org \
#   bash infra/hosted/bootstrap-vm.sh [--env-only]
set -euo pipefail

: "${PUBLIC_HOST:?set PUBLIC_HOST to the public DNS name of this VM}"
: "${ACME_EMAIL:?set ACME_EMAIL for the TLS certificate account}"

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
client_dir="${KINVUE_CLIENT_DIR:-$(dirname -- "$repo")/KinVue_Client}"
client_repo="${KINVUE_CLIENT_REPO:-https://github.com/illya-klus/KinVue_Client.git}"
client_ref="${KINVUE_CLIENT_REF:-main}"
env_file="${KINVUE_ENV_FILE:-$HOME/kinvue-hosted.env}"
swap_gb="${KINVUE_SWAP_GB:-4}"

secret() { openssl rand -hex "${1:-32}"; }

write_env() {
  if [[ -f $env_file ]]; then
    # Database volumes are initialised with these secrets; never regenerate.
    printf 'Reusing %s\n' "$env_file"
    return
  fi
  # A rebuilt VM restores the same secrets from the vault when one is named.
  if [[ -n ${KINVUE_KEY_VAULT:-} ]]; then
    local pulled=0
    bash "$repo/infra/hosted/keyvault-env.sh" pull "$env_file" || pulled=$?
    if [[ $pulled == 0 ]]; then return; fi
    # Only "no such secret" may lead to new secrets; any other failure stops.
    if [[ $pulled != 3 ]]; then exit "$pulled"; fi
  fi
  local jwt_key
  jwt_key=$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null |
    awk '{printf "%s\\n", $0}')
  (
    umask 077
    cat >"$env_file" <<EOF
PUBLIC_HOST=$PUBLIC_HOST
WEB_ORIGIN=https://$PUBLIC_HOST
ROOMS_WS_PUBLIC_URL=wss://$PUBLIC_HOST/rooms
ACME_EMAIL=$ACME_EMAIL
KINVUE_CLIENT_DIR=$client_dir

AUTH_POSTGRES_PASSWORD=$(secret)
MOVIE_POSTGRES_USER=kinvue_movie
MOVIE_POSTGRES_PASSWORD=$(secret)
MOVIE_POSTGRES_DB=kinvue_movie
NOTIFICATIONS_POSTGRES_USER=kinvue_notifications
NOTIFICATIONS_POSTGRES_PASSWORD=$(secret)
NOTIFICATIONS_POSTGRES_DB=kinvue_notifications
ROOMS_POSTGRES_USER=kinvue_rooms
ROOMS_POSTGRES_PASSWORD=$(secret)
ROOMS_POSTGRES_DB=kinvue_rooms

GOOGLE_CLIENT_ID=${GOOGLE_CLIENT_ID:-not-configured.invalid}
JWT_REFRESH_SECRET=$(secret)
AUTH_JWT_KEY_ID=kinvue-hosted-1
AUTH_JWT_PRIVATE_KEY='$jwt_key'
RABBITMQ_USER=kinvue
RABBITMQ_PASSWORD=$(secret)
MEILISEARCH_MASTER_KEY=$(secret)
MOVIE_INTERNAL_TOKEN=$(secret)
S3_ACCESS_KEY=$(secret 10)
S3_SECRET_KEY=$(secret)
S3_BUCKET=kinvue-media
GRAFANA_ADMIN_USER=kinvue-admin
GRAFANA_ADMIN_PASSWORD=$(secret 16)
EOF
  )
  printf 'Wrote %s\n' "$env_file"
  if [[ -n ${KINVUE_KEY_VAULT:-} ]]; then
    bash "$repo/infra/hosted/keyvault-env.sh" push "$env_file"
  fi
}

install_docker() {
  if docker compose version >/dev/null 2>&1; then return; fi
  sudo apt-get update
  sudo apt-get install -y ca-certificates curl git openssl
  sudo install -m 0755 -d /etc/apt/keyrings
  sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
    -o /etc/apt/keyrings/docker.asc
  sudo chmod a+r /etc/apt/keyrings/docker.asc
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu %s stable\n' \
    "$(dpkg --print-architecture)" "$(. /etc/os-release && printf '%s' "$VERSION_CODENAME")" |
    sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
  sudo apt-get update
  sudo apt-get install -y docker-ce docker-ce-cli containerd.io \
    docker-buildx-plugin docker-compose-plugin
  sudo usermod -aG docker "$USER"
}

add_swap() {
  if [[ $swap_gb == 0 || -n $(swapon --show --noheadings) ]]; then return; fi
  sudo fallocate -l "${swap_gb}G" /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  printf '/swapfile none swap sw 0 0\n' | sudo tee -a /etc/fstab >/dev/null
}

sync_client() {
  if [[ ! -d $client_dir/.git ]]; then
    git clone --quiet "$client_repo" "$client_dir"
  fi
  git -C "$client_dir" fetch --quiet origin "$client_ref"
  git -C "$client_dir" checkout --quiet --detach FETCH_HEAD
}

if [[ ${1:-} == --env-only ]]; then
  write_env
  exit 0
fi

install_docker
add_swap
sync_client
write_env
printf 'Server %s\nClient %s\n' \
  "$(git -C "$repo" rev-parse HEAD)" "$(git -C "$client_dir" rev-parse HEAD)"

# The docker group applies only to new logins, so fall back to sudo once.
if docker info >/dev/null 2>&1; then
  bash "$repo/infra/hosted/deploy.sh" "$env_file"
else
  sudo bash "$repo/infra/hosted/deploy.sh" "$env_file"
fi
printf 'KinVue is starting at https://%s\n' "$PUBLIC_HOST"
