#!/usr/bin/env bash
set -euo pipefail

transport=$1
image=$2
state="$transport/lite"
repo="$state/repos/lite-demo"
label="gespann.acceptance.run=${GESPANN_RUN:?}"
container="gespann-acceptance-$GESPANN_RUN-lite"
url=$(cat "$transport/lite-url")

install -d -m 1777 "$state"
# A retry of the same acceptance run can reuse the complete, read-only seed.
if [[ ! -d "$repo/.git" ]]; then
  install -d "$state/repos"
  seed=$(mktemp -d "$state/repos/.seed.XXXXXX")
  trap 'rm -rf -- "$seed"' EXIT
  install -d "$seed/.gespann"
  git init --quiet --initial-branch=main "$seed"
  export GIT_AUTHOR_NAME='Acceptance Fixture' GIT_AUTHOR_EMAIL='fixture@example.test'
  export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
  git -C "$seed" config core.hooksPath /dev/null
  git -C "$seed" config commit.gpgSign false
  cp "$GESPANN_PROJECT/lite-demo.yml" "$seed/.gespann/verify.yml"
  cp "$GESPANN_PROJECT/lite-demo.mjs" "$seed/site.mjs"
  printf '<!doctype html><meta charset="utf-8"><title>Lite demo</title><h1>Lite demo on main</h1>\n' > "$seed/index.html"
  git -C "$seed" add .
  git -C "$seed" commit --quiet -m 'Serve the Lite demo on main'
  git -C "$seed" switch --quiet -c welcome
  printf '<!doctype html><meta charset="utf-8"><title>Lite demo</title><h1>Welcome from the Lite topic branch</h1>\n' > "$seed/index.html"
  git -C "$seed" commit --quiet -am 'Show the welcome heading'
  git -C "$seed" switch --quiet main
  chmod 755 "$seed"
  mv -T "$seed" "$repo"
  trap - EXIT
fi

# Resolve the worker's core checkout against the revision staged by copy.sh.
git config --file "$state/fixture.gitconfig" \
  url.file:///opt/fixture/gespann-core.git.insteadOf https://github.com/tobiasosDev/gespann-core.git
socket=/var/run/docker.sock
network=none
if [[ -n "${CODEX_AUTH_JSON:-}" ]]; then network=bridge; fi
sandbox_args="--network $network --shm-size 128m --label $label --env DISPLAY=:99 --env ACCEPTANCE_LITE_SANDBOX=1"
sandbox_args+=" --mount 'type=bind,source=$GESPANN_PROJECT,target=/acceptance,readonly'"
sandbox_args+=" --mount 'type=bind,source=$state/fixture.gitconfig,target=/fixture-state/fixture.gitconfig,readonly'"

docker run --detach --init --name "$container" --label "$label" --network none \
  --group-add "$(stat -c %g "$socket")" \
  --mount "type=bind,source=$socket,target=$socket" \
  --mount "type=bind,source=$GESPANN_PROJECT,target=/acceptance,readonly" \
  --mount "type=bind,source=$state,target=/transport" \
  --mount "type=bind,source=$state/repos,target=/lite-repos,readonly" \
  --env LITE=1 --env LITE_ROOT=/lite-repos --env "BASE_URL=$url" --env 'UI_URL=http://127.0.0.1:3000' \
  --env MAX_PARALLEL_JOBS=1 --env HEALTH_PORT=3001 --env CODEX_AUTH_JSON \
  --env SANDBOX_PROVIDER=docker --env "SANDBOX_IMAGE=$image" \
  --env SANDBOX_USER=node --env SANDBOX_HOME=/home/node \
  --env 'SANDBOX_COMMAND=Xvfb :99 -screen 0 1440x900x24 -nolisten tcp' \
  --env "SANDBOX_DOCKER_ARGS=$sandbox_args" --env "GESPANN_REF=$(git rev-parse HEAD)" \
  "$image" node /acceptance/lite-serve.mjs

for ((attempt=0; attempt<150; attempt++)); do
  if curl --silent --fail --max-time 1 "$url/healthz" >/dev/null; then exit 0; fi
  if [[ "$(docker inspect --format '{{.State.Running}}' "$container")" != true ]]; then break; fi
  sleep 0.2
done
docker logs "$container" >&2
exit 1
