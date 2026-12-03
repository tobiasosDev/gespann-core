#!/bin/sh
# gespann lite: runs the UI and the orchestrator side by side; when either stops, the container stops
# (and `--restart unless-stopped` brings both back).
set -eu
# Verify this container can reach the same engine that will create its sibling sandboxes.
docker version --format '{{.Server.Version}}' >/dev/null
mkdir -p "$DATA_DIR"
if [ -z "${SESSION_SECRET:-}" ]; then
  # Made once and kept in the volume: it seals the stored Codex sign-in and signs the internal calls.
  f="$DATA_DIR/.session-secret"
  if [ ! -s "$f" ]; then
    (umask 077 && od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$f.tmp" && mv "$f.tmp" "$f")
  fi
  SESSION_SECRET="$(cat "$f")"
  export SESSION_SECRET
fi
export LITE_STARTED_MS="$(date +%s%3N)"
node /app/dist/bin.js serve &
ui=$!
gespann-orchestrator &
orchestrator=$!
code=1
trap 'code=0; kill -TERM "$ui" "$orchestrator" 2>/dev/null || true' TERM INT
# Whichever ends first ends the container (an error unless `docker stop` asked); the other gets SIGTERM
# and drains: the orchestrator leaves running tests to be picked up after the restart.
while kill -0 "$ui" 2>/dev/null && kill -0 "$orchestrator" 2>/dev/null; do
  sleep 1
done
kill -TERM "$ui" "$orchestrator" 2>/dev/null || true
wait "$ui" 2>/dev/null || true
wait "$orchestrator" 2>/dev/null || true
exit "$code"
