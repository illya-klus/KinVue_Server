#!/bin/bash
# EC2 user data for the KinVue single-host demo (Ubuntu 24.04, runs as root).
# deploy/ec2/aws/kinvue-ec2.mjs fills the placeholders (double underscores) before launch.
# Progress goes to SSM Parameter Store under __PARAM_PREFIX__/ and to
# /var/log/kinvue-bootstrap.log on the instance. Builds and restarts are in
# deploy/ec2/deploy.sh, which CI/CD reuses for every later deploy.
set -euo pipefail
exec > >(tee -a /var/log/kinvue-bootstrap.log) 2>&1

REGION="__REGION__"
PREFIX="__PARAM_PREFIX__"
SERVER_REF="__SERVER_REF__"
CLIENT_REF="__CLIENT_REF__"
SERVER_REPO="__SERVER_REPO__" # owner/name on public GitHub
CLIENT_REPO="__CLIENT_REPO__"
TTL_HOURS="__TTL_HOURS__"
ADMIN_EMAIL="__ADMIN_EMAIL__"
STORAGE="__STORAGE__"     # s3 | silo
S3_BUCKET="__S3_BUCKET__" # empty for silo
STEP="start"

# Self-destruct: the instance is launched with shutdown behaviour "terminate",
# so this removes the instance and its disk even if nobody runs `down`.
# The TTL is derived from the budget by the launcher. A scheduled shutdown does
# not survive a reboot, so cron re-arms it at boot and checks it every hour.
if [ ! -f /etc/kinvue-expires-at ]; then
  echo $(( $(date +%s) + TTL_HOURS * 3600 )) > /etc/kinvue-expires-at
fi
cat > /usr/local/sbin/kinvue-ttl <<'EOF'
#!/bin/bash
# Power off (= terminate) at the deadline in /etc/kinvue-expires-at.
expires=$(cat /etc/kinvue-expires-at)
left=$(( expires - $(date +%s) ))
if [ "$left" -le 0 ]; then
  shutdown -h now "KinVue demo TTL reached"
else
  shutdown -h "+$(( (left + 59) / 60 ))" "KinVue demo TTL reached"
fi
EOF
chmod 755 /usr/local/sbin/kinvue-ttl
printf '%s\n' '@reboot root /usr/local/sbin/kinvue-ttl' \
  '17 * * * * root /usr/local/sbin/kinvue-ttl' > /etc/cron.d/kinvue-ttl
/usr/local/sbin/kinvue-ttl

put() { # name value [type]
  aws ssm put-parameter --region "$REGION" --name "$PREFIX/$1" --value "$2" \
    --type "${3:-String}" --overwrite >/dev/null || true
}
status() { STEP="$1"; echo "=== $(date -Is) $1"; put status "$1"; }
trap 'put status "failed at: $STEP (see /var/log/kinvue-bootstrap.log)"' ERR

export PATH="/snap/bin:$PATH"
snap install aws-cli --classic
put expires-at "$(date -u -d "@$(cat /etc/kinvue-expires-at)" -Is)"
status "installing docker"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq ca-certificates curl git openssl
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update -q
apt-get install -yq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
# Small logs: the disk is small on purpose.
cat > /etc/docker/daemon.json <<'EOF'
{ "log-driver": "local", "log-opts": { "max-size": "10m", "max-file": "3" } }
EOF
systemctl enable --now docker
systemctl restart docker

# Headroom for image builds and FFmpeg peaks (8 GB host; harmless on 16 GB).
if [ ! -f /swapfile ]; then
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

status "resolving public address"
IMDS_TOKEN=$(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H "X-aws-ec2-metadata-token-ttl-seconds: 300")
PUBLIC_IP=$(curl -fsS -H "X-aws-ec2-metadata-token: $IMDS_TOKEN" http://169.254.169.254/latest/meta-data/public-ipv4)
DASHED=${PUBLIC_IP//./-}
APP_HOST="app-$DASHED.sslip.io"
S3_HOST="s3-$DASHED.sslip.io"
put app-url "https://$APP_HOST"

status "cloning repositories"
mkdir -p /opt/kinvue && cd /opt/kinvue
[ -d KinVue_Server ] || git clone --depth 1 --branch "$SERVER_REF" "https://github.com/$SERVER_REPO.git" KinVue_Server
[ -d KinVue_Client ] || git clone --depth 1 --branch "$CLIENT_REF" "https://github.com/$CLIENT_REPO.git" KinVue_Client

umask 077
cat > /opt/kinvue/host.env <<EOF
REGION=$REGION
PREFIX=$PREFIX
STORAGE=$STORAGE
EOF

status "generating secrets"
if [ ! -f /opt/kinvue/demo.env ]; then
  secret() { openssl rand -hex 24; }
  ADMIN_PASSWORD="Kv-$(openssl rand -hex 10)-Aa1!"
  JWT_KEY=$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null | awk 'BEGIN{ORS="\\n"} {print}')
  if [ "$STORAGE" = "s3" ]; then
    STORAGE_ENV="S3_BUCKET=$S3_BUCKET
S3_REGION=$REGION"
  else
    STORAGE_ENV="S3_SITE=$S3_HOST
S3_PUBLIC_ENDPOINT=https://$S3_HOST
S3_SECRET_KEY=$(secret)"
  fi
  cat > /opt/kinvue/demo.env <<EOF
APP_SITE=$APP_HOST
APP_ORIGIN=https://$APP_HOST
ROOMS_WS_URL=wss://$APP_HOST/rooms
$STORAGE_ENV
AUTH_POSTGRES_PASSWORD=$(secret)
MOVIE_POSTGRES_PASSWORD=$(secret)
NOTIFICATIONS_POSTGRES_PASSWORD=$(secret)
ROOMS_POSTGRES_PASSWORD=$(secret)
RABBITMQ_PASSWORD=$(secret)
MEILISEARCH_MASTER_KEY=$(secret)
MOVIE_INTERNAL_TOKEN=$(secret)
JWT_REFRESH_SECRET=$(secret)
AUTH_JWT_KEY_ID=demo-$(date +%Y%m%d)
AUTH_JWT_PRIVATE_KEY="$JWT_KEY"
DEMO_ADMIN_EMAIL=$ADMIN_EMAIL
DEMO_ADMIN_PASSWORD=$ADMIN_PASSWORD
EOF
  put admin-email "$ADMIN_EMAIL"
  put admin-password "$ADMIN_PASSWORD" SecureString
fi
umask 022

status "deploying stack (10-20 min)"
trap - ERR
bash /opt/kinvue/KinVue_Server/deploy/ec2/deploy.sh
trap 'put status "failed at: $STEP (see /var/log/kinvue-bootstrap.log)"' ERR

cd /opt/kinvue/KinVue_Server
FILES=(-f docker-compose.yml -f deploy/ec2/compose.demo.yml -f deploy/ec2/compose.demo.ec2.yml)
[ "$STORAGE" = "s3" ] && FILES+=(-f deploy/ec2/compose.demo.s3.yml)
C=(docker compose "${FILES[@]}" --env-file .env.example --env-file /opt/kinvue/demo.env)

status "creating admin"
retry() { for attempt in 1 2 3; do "$@" && return 0; echo "retry $attempt: $*"; sleep 10; done; return 1; }
retry "${C[@]}" --profile tools run --rm tools node deploy/ec2/create-admin.mjs

status "waiting for https"
for attempt in $(seq 1 60); do
  curl -fsS -o /dev/null "https://$APP_HOST/" && break
  sleep 5
done

status "ready"
