#!/bin/bash
# Install as /usr/local/sbin/pasineh-release, owned by root. The SSH key forces this command.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077

if (( EUID != 0 || $# != 0 )); then
  printf '%s\n' 'The release command accepts a pinned image digest on stdin.' >&2
  exit 2
fi
if ! IFS= read -r -n 72 -t 10 digest || [[ ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  printf '%s\n' 'A pinned Pasineh image digest is required.' >&2
  exit 2
fi
docker_config=$(/usr/bin/mktemp -d /tmp/pasineh-registry.XXXXXXXX)
trap '/usr/bin/rm -rf -- "$docker_config"' EXIT

/usr/bin/env -i PATH="$PATH" HOME=/root DOCKER_CONFIG="$docker_config" \
  /usr/bin/python3 -I /opt/logitrack/scripts/release.py --production --project logitrack \
  apply "ghcr.io/shayantq/logitrack@$digest"
