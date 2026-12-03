#!/usr/bin/env bash
set -euo pipefail
export ACCEPTANCE_STATE_DIR
ACCEPTANCE_STATE_DIR=$(mktemp -d)
trap 'if [[ -n "${server:-}" ]]; then kill "$server" 2>/dev/null || true; fi; rm -rf "$ACCEPTANCE_STATE_DIR"' EXIT
mkdir "$ACCEPTANCE_STATE_DIR/remotes"
for repo in gespann-demo extra-demo; do
  git init -q --bare --initial-branch=main "$ACCEPTANCE_STATE_DIR/remotes/$repo.git"
done
git init -q --initial-branch=main "$ACCEPTANCE_STATE_DIR/source"
git -C "$ACCEPTANCE_STATE_DIR/source" -c user.name=Fixture -c user.email=fixture@example.test commit -qm seed --allow-empty
for repo in gespann-demo extra-demo; do
  git -C "$ACCEPTANCE_STATE_DIR/source" push -q "$ACCEPTANCE_STATE_DIR/remotes/$repo.git" main refs/heads/main:refs/pull/42/head
done
bash /acceptance/git-https-fixture.sh &
server=$!
for ((attempt=0; attempt<100; attempt++)); do
  if curl --silent --max-time 1 --output /dev/null https://github.com/; then break; fi
  kill -0 "$server"
  sleep 0.05
done
export HOME=/dev/null XDG_CONFIG_HOME=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=https
for repo in gespann-demo extra-demo; do
  git clone -q "https://github.com/acceptance-fixture/$repo.git" "$ACCEPTANCE_STATE_DIR/$repo"
  git -C "$ACCEPTANCE_STATE_DIR/$repo" fetch -q origin refs/pull/42/head
  test "$(git -C "$ACCEPTANCE_STATE_DIR/$repo" rev-parse HEAD)" = "$(git -C "$ACCEPTANCE_STATE_DIR/$repo" rev-parse FETCH_HEAD)"
done
