#!/bin/sh
# Container start-up: make sure the server can write to /data, then run it as the unprivileged "node" user.
# Used by the Dockerfile (ENTRYPOINT); "$@" is the Dockerfile's CMD (node dist/index.js). The CI docker job
# (.github/workflows/ci.yml) checks that the server really ends up running as "node".
set -e

if [ "$(id -u)" = "0" ]; then
  # A host folder mounted at /data is usually owned by root. Hand it to the app user (only if needed, so a big
  # folder isn't re-chowned on every start).
  if [ "$(stat -c %U /data)" != "node" ]; then
    chown -R node:node /data
  fi
  chmod 700 /data
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi

# Already started as a normal user (for example `docker run --user ...`): just run.
exec "$@"
