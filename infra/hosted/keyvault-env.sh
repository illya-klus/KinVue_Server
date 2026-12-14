#!/usr/bin/env bash
# Keeps the hosted env file in Azure Key Vault as one secret.
# Runs on the VM and signs in with its managed identity, so no credential is
# stored anywhere. Secret values are never printed.
# Usage: KINVUE_KEY_VAULT=<vault-name> bash infra/hosted/keyvault-env.sh push|pull|check [env-file]
# Exit status 3: the vault answered and holds no such secret.
set -euo pipefail

action="${1:-}"
env_file="${2:-${KINVUE_ENV_FILE:-$HOME/kinvue-hosted.env}}"
vault="${KINVUE_KEY_VAULT:?set KINVUE_KEY_VAULT to the Key Vault name}"
secret_name="${KINVUE_KEY_VAULT_SECRET:-kinvue-hosted-env}"
secret_url="https://$vault.vault.azure.net/secrets/$secret_name?api-version=7.4"
identity_url='http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fvault.azure.net'

work=$(umask 077 && mktemp -d)
trap 'rm -rf "$work"' EXIT

json_field() { python3 -c 'import json, sys; sys.stdout.write(json.load(sys.stdin)[sys.argv[1]])' "$1"; }

# The token goes to curl through a config on stdin, not through argv.
# Saves the response body and prints the HTTP status.
vault_request() {
  local token
  token=$(curl -fsS -H Metadata:true "$identity_url" | json_field access_token)
  curl -sS -o "$work/response" -w '%{http_code}' --config - <<EOF
request = "$1"
url = "$secret_url"
header = "Authorization: Bearer $token"
header = "Content-Type: application/json"
${2:+data-binary = "@$2"}
EOF
}

fail_status() {
  printf 'Key Vault %s answered HTTP %s\n' "$vault" "$1" >&2
  exit 1
}

fetch() {
  local status
  status=$(vault_request GET)
  case "$status" in
    200) json_field value <"$work/response" >"$work/remote" ;;
    404)
      printf 'No secret %s in %s\n' "$secret_name" "$vault" >&2
      exit 3
      ;;
    *) fail_status "$status" ;;
  esac
}

digest() { sha256sum "$1" | cut -d' ' -f1; }

case "$action" in
  push)
    python3 -c 'import json, sys; json.dump({"value": open(sys.argv[1]).read(), "contentType": "text/x-dotenv"}, sys.stdout)' \
      "$env_file" >"$work/body"
    status=$(vault_request PUT "$work/body")
    [[ $status == 200 ]] || fail_status "$status"
    printf 'Stored %s as %s in %s\n' "$env_file" "$secret_name" "$vault"
    ;;
  pull)
    if [[ -e $env_file && ${KINVUE_ENV_OVERWRITE:-0} != 1 ]]; then
      printf '%s exists; set KINVUE_ENV_OVERWRITE=1 to replace it\n' "$env_file" >&2
      exit 1
    fi
    fetch
    install -m 600 "$work/remote" "$env_file"
    printf 'Wrote %s from %s in %s\n' "$env_file" "$secret_name" "$vault"
    ;;
  check)
    fetch
    if [[ $(digest "$work/remote") == "$(digest "$env_file")" ]]; then
      printf 'match: %s equals %s in %s\n' "$env_file" "$secret_name" "$vault"
    else
      printf 'differ: %s does not equal %s in %s\n' "$env_file" "$secret_name" "$vault" >&2
      exit 1
    fi
    ;;
  *)
    printf 'Usage: KINVUE_KEY_VAULT=<vault-name> bash %s push|pull|check [env-file]\n' "$0" >&2
    exit 2
    ;;
esac
