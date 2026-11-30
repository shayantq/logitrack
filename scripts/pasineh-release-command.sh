#!/bin/bash
# Install as /usr/local/sbin/pasineh-release, owned by root. The SSH key forces this command.
set -euo pipefail
if (( EUID != 0 || $# != 0 )); then
  printf '%s\n' 'The release command accepts one image digest on stdin.' >&2
  exit 2
fi
if ! IFS= read -r -n 72 -t 10 digest || [[ ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  printf '%s\n' 'A pinned Pasineh image digest is required.' >&2
  exit 2
fi
exec /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root \
  /usr/bin/python3 -I /opt/logitrack/scripts/release.py --production --project logitrack \
  apply "ghcr.io/shayantq/logitrack@$digest"
