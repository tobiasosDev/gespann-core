#!/bin/bash
# gespann lite: runs Xvfb, the UI and the orchestrator side by side; when any stops, the container stops
# (and `--restart unless-stopped` brings them back).
set -eu
# Verify this container can reach the host's Docker engine for recipe compose stacks.
docker version --format '{{.Server.Version}}' >/dev/null
mkdir -p "$DATA_DIR"
if [ -n "${SANDBOX_ROOT:-}" ]; then
  mkdir -p "$SANDBOX_ROOT"
  # Sandboxes outlive the container, but their pids belonged to the last one and may be reused now: forget
  # them, so screens and recordings start afresh and an interrupted command reads as lost (its exit file stays).
  rm -f "$SANDBOX_ROOT"/*/.gespann-display "$SANDBOX_ROOT"/*/.gespann-display.pid "$SANDBOX_ROOT"/*/.gespann-display.size \
    "$SANDBOX_ROOT"/*/.gespann-display.n "$SANDBOX_ROOT"/*/.gespann-recording.pid "$SANDBOX_ROOT"/*/.gespann-foreground/* \
    "$SANDBOX_ROOT"/*/.gespann-proc/*.pid
fi
if [ -z "${SESSION_SECRET:-}" ]; then
  # Supply the local volume's secret to both services.
  SESSION_SECRET="$(node --input-type=module -e '
    import { localSessionSecret } from "/app/dist/server/session-secret.js";
    process.stdout.write(localSessionSecret(process.env.DATABASE_PATH ?? `${process.env.DATA_DIR}/gespann.sqlite`));
  ')"
  export SESSION_SECRET
fi
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
Xvfb :99 -screen 0 1440x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
xvfb=$!
export LITE_STARTED_MS="$(date +%s%3N)"
node /app/dist/bin.js serve &
ui=$!
gespann-orchestrator &
orchestrator=$!
code=1
stopping=0
trap 'code=0; stopping=1; kill -TERM "$ui" "$orchestrator" "$xvfb" 2>/dev/null || true' TERM INT
# Whichever ends first ends the container (an error unless `docker stop` asked); the others get SIGTERM
# and drain: the orchestrator leaves running tests to be picked up after the restart.
wait -n "$ui" "$orchestrator" "$xvfb" || true
if [ "$stopping" -eq 0 ] && ! kill -0 "$xvfb" 2>/dev/null; then
  echo 'Xvfb stopped.' >&2
  tail -n 20 /tmp/xvfb.log >&2 || true
fi
kill -TERM "$ui" "$orchestrator" "$xvfb" 2>/dev/null || true
wait "$ui" 2>/dev/null || true
wait "$orchestrator" 2>/dev/null || true
wait "$xvfb" 2>/dev/null || true
exit "$code"
