#!/bin/bash
# Install as /usr/local/sbin/pasineh-release, owned by root. The SSH key forces this command.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077

if (( EUID != 0 || $# != 0 )); then
  printf '%s\n' 'The release command accepts credentials and a pinned image digest on stdin.' >&2
  exit 2
fi
if ! IFS= read -r -n 72 -t 10 digest || [[ ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  printf '%s\n' 'A pinned Pasineh image digest is required.' >&2
  exit 2
fi
if ! IFS= read -r -n 128 -t 10 registry_user || [[ ! "$registry_user" =~ ^[A-Za-z0-9._-]{1,100}(\[bot\])?$ ]]; then
  printf '%s\n' 'A GitHub registry username is required.' >&2
  exit 2
fi
if ! IFS= read -r -n 2049 -t 10 registry_token || [[ ! "$registry_token" =~ ^[[:graph:]]{20,2048}$ ]]; then
  printf '%s\n' 'A short-lived GitHub registry token is required.' >&2
  exit 2
fi

docker_config=$(/usr/bin/mktemp -d /tmp/pasineh-registry.XXXXXXXX)
trap '/usr/bin/rm -rf -- "$docker_config"' EXIT
registry_auth=$(printf '%s:%s' "$registry_user" "$registry_token" | /usr/bin/base64 -w0)
printf '{"auths":{"ghcr.io":{"auth":"%s"}}}\n' "$registry_auth" > "$docker_config/config.json"
unset registry_auth registry_token

/usr/bin/env -i PATH="$PATH" HOME=/root DOCKER_CONFIG="$docker_config" \
  /usr/bin/python3 -I /opt/logitrack/scripts/release.py --production --project logitrack \
  apply "ghcr.io/shayantq/logitrack@$digest"
