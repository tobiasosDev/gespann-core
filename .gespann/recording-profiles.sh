#!/usr/bin/env bash
set -euo pipefail

action=$1
transport=$2
label="gespann.acceptance.run=${GESPANN_RUN:?}"
wait_for_profile() {
  local container=$1 url=$2 profile=$3
  for ((attempt=0; attempt<300; attempt++)); do
    if curl --silent --fail --max-time 1 --cookie "acceptance_profile=$profile" "$url/healthz" >/dev/null; then return; fi
    if [[ "$(docker inspect --format '{{.State.Running}}' "$container")" != true ]]; then break; fi
    sleep 0.2
  done
  docker logs "$container" >&2
  return 1
}

start_ssh_host() {
  local name=$1 state=$2 redis=$3
  local -a fixture_flags=(
    --env "ACCEPTANCE_REDIS=$redis"
    --env "ACCEPTANCE_DATA_REPAIR=${ACCEPTANCE_DATA_REPAIR:-0}"
    --env "ACCEPTANCE_REPAIR_RETEST=${ACCEPTANCE_REPAIR_RETEST:-0}"
    --env "ACCEPTANCE_DEFERRED_REPAIR=${ACCEPTANCE_DEFERRED_REPAIR:-0}"
    --env "ACCEPTANCE_RECORDING=${ACCEPTANCE_RECORDING:-0}"
    --env "ACCEPTANCE_SCREENSHOT_GALLERY=${ACCEPTANCE_SCREENSHOT_GALLERY:-0}"
    --env "ACCEPTANCE_COMMIT_APPROVAL=${ACCEPTANCE_COMMIT_APPROVAL:-0}"
    --env "ACCEPTANCE_PRE_EXISTING=${ACCEPTANCE_PRE_EXISTING:-0}"
  )
  SSH_AUTHORIZED_KEY=$client_pub docker run --detach --init --name "$name" \
    --label "$label" --network "$fixture_network" --add-host github.com:127.0.0.1 --user root --shm-size 128m \
    --mount "type=bind,source=$GESPANN_PROJECT,target=/acceptance,readonly" \
    --mount "type=bind,source=$state,target=/fixture-state" \
    --env SSH_AUTHORIZED_KEY "${fixture_flags[@]}" "$image" /acceptance/recording-screen.sh ssh

  for ((attempt=0; attempt<100; attempt++)); do
    if docker exec "$name" test -f /run/fixture-ssh/ready; then return; fi
    sleep 0.2
  done
  docker logs "$name" >&2
  return 1
}

case "$action" in
  up)
    image=$3
    fixture_network=none
    if [[ -n "${MACOS_SANDBOX_JSON:-}" || -n "${LINEAR_API_KEY:-}" || -n "${JIRA_API_TOKEN:-}" || -n "${COPILOT_GITHUB_TOKEN:-}" || -n "${CODEX_AUTH_JSON:-}" || -n "${GITHUB_COMPARE_TOKEN:-}" ]]; then fixture_network=bridge; fi
    profiles=()
    if [[ "${ACCEPTANCE_CAPTURE_PROFILES:-0}" == 1 ]]; then profiles+=(ssh docker); fi
    if [[ "${ACCEPTANCE_ROUTING_PROFILES:-0}" == 1 ]]; then profiles+=(module-ssh ssh-only); fi
    if [[ "${ACCEPTANCE_REMOTE_PROFILE:-0}" == 1 ]]; then profiles+=(remote); fi
    if [[ "${ACCEPTANCE_EXTERNAL_WORKER:-0}" == 1 || "${ACCEPTANCE_RUST_ONLY:-0}" == 1 ]]; then profiles+=(external); fi
    client_key="$GESPANN_WORK/fixture-ssh-key"
    ssh-keygen -q -t ed25519 -N '' -f "$client_key"
    export SSH_PRIVATE_KEY
    SSH_PRIVATE_KEY=$(cat "$client_key")
    client_pub=$(cat "$client_key.pub")
    rm -f "$client_key" "$client_key.pub"

    url=$(cat "$transport/url")
    for profile in "${profiles[@]}"; do
      name="gespann-acceptance-$GESPANN_RUN-$profile"
      profile_dir="$transport/$profile"
      profile_cookie=$profile
      redis=0
      if [[ "$profile" == external && "${ACCEPTANCE_RUST_ONLY:-0}" == 1 ]]; then
        name="gespann-acceptance-$GESPANN_RUN"
        profile_dir="$transport"
        profile_cookie=.
        redis=${ACCEPTANCE_REDIS:-0}
      fi
      state="$profile_dir/state"
      install -d -m 1777 "$profile_dir" "$state"
      startup=(node /acceptance/supervise.mjs)
      if [[ "$profile" == remote ]]; then
        provider_args=(--network "$fixture_network" --add-host github.com:127.0.0.1 --user root)
        startup=(bash /acceptance/recording-screen.sh remote)
      elif [[ "$profile" != docker ]]; then
        ssh_host="$name-host"
        start_ssh_host "$ssh_host" "$state" "$redis"
        host_key=$(docker exec "$ssh_host" cat /run/fixture-ssh/host.pub)
        provider_args=(--network "container:$ssh_host" --env SSH_PRIVATE_KEY
          --env SSH_HOST=node@127.0.0.1 --env "SSH_KNOWN_HOSTS=127.0.0.1 $host_key"
          --env SANDBOX_ROOT=/home/node/fixture-sandboxes)
      else
        # The trusted app can create sandboxes on the local engine. Inner sandboxes get
        # the fixture scripts and state, with a private network namespace and no engine socket.
        socket=/var/run/docker.sock
        provider_args=(--network "$fixture_network" --group-add "$(stat -c %g "$socket")"
          --mount "type=bind,source=$socket,target=$socket"
          --env "SANDBOX_IMAGE=$image" --env SANDBOX_HOME=/home/node
          --env 'SANDBOX_COMMAND=/acceptance/recording-screen.sh docker'
          --env "SANDBOX_DOCKER_ARGS=--network $fixture_network --shm-size 128m --label $label --env DISPLAY=:99 --env ACCEPTANCE_CAPTURE_PROFILE=docker --env ACCEPTANCE_STATE_DIR=/fixture-state --env ACCEPTANCE_SCREENSHOT_GALLERY=${ACCEPTANCE_SCREENSHOT_GALLERY:-0} --env ACCEPTANCE_PRE_EXISTING=${ACCEPTANCE_PRE_EXISTING:-0} --mount 'type=bind,source=$GESPANN_PROJECT,target=/acceptance,readonly' --mount 'type=bind,source=$state,target=/fixture-state'")
      fi
      worker_args=()
      if [[ "$profile" == external || "${ACCEPTANCE_RUST_ONLY:-0}" == 1 ]]; then
        worker_args=(--env WORKER=external
          --env "ACCEPTANCE_RUST_ONLY=${ACCEPTANCE_RUST_ONLY:-0}"
          --env "ACCEPTANCE_COMMIT_APPROVAL=${ACCEPTANCE_COMMIT_APPROVAL:-0}"
          --env "ACCEPTANCE_CODEX_MODEL=${ACCEPTANCE_CODEX_MODEL:-0}"
          --env "GESPANN_REF=$(git rev-parse HEAD)")
      fi
      remote_args=(--env SANDBOX_PROVIDER=remote
        --env SANDBOX_REMOTE_URL=http://127.0.0.1:3080
        --env SANDBOX_REMOTE_TOKEN=gespann-acceptance-fake-sandbox-token)
      case "$profile" in
        ssh|docker)
          profile_args=(--env SANDBOX_TRUSTED_OWNER=acceptance-tester --env "SANDBOX_PROVIDER=$profile" --env "ACCEPTANCE_CAPTURE_PROFILE=$profile"
            --env "MAX_PARALLEL_JOBS=${MAX_PARALLEL_JOBS:-}")
          ;;
        module-ssh|ssh-only)
          profile_args=(--env ACCEPTANCE_ROUTING_PROFILE=1 --env SANDBOX_PROVIDER_BY_USER=acceptance-tester=ssh
            --env MAX_PARALLEL_JOBS=1)
          if [[ "$profile" == module-ssh ]]; then
            profile_args+=(--env ACCEPTANCE_QUEUE_PROJECT=1)
            if [[ "${ACCEPTANCE_RUST_ONLY:-0}" == 1 ]]; then
              profile_args+=("${remote_args[@]}" --env ACCEPTANCE_REMOTE_KIND=fixture-module --env ACCEPTANCE_REMOTE_JOBS=1)
            else
              profile_args+=(--env "SANDBOX_PROVIDER=${SANDBOX_PROVIDER:?expected the fixture module provider}")
            fi
          else
            profile_args+=(--env SANDBOX_PROVIDER=)
          fi
          ;;
        remote)
          profile_args=("${remote_args[@]}" --env ACCEPTANCE_REMOTE_KIND=fixture-http --env ACCEPTANCE_REMOTE_JOBS=3 --env MACOS_SANDBOX_JSON)
          ;;
        external)
          profile_args=(--env SANDBOX_TRUSTED_OWNER=acceptance-tester --env SANDBOX_PROVIDER=ssh --env "MAX_PARALLEL_JOBS=${MAX_PARALLEL_JOBS:-}"
            --env "ACCEPTANCE_RICH_SETTINGS=${ACCEPTANCE_RICH_SETTINGS:-0}" \
      --env "ACCEPTANCE_JOB_CAP=${ACCEPTANCE_JOB_CAP:-0}")
          ;;
      esac

      docker run --detach --init --name "$name" --label "$label" --shm-size 128m \
        "${provider_args[@]}" "${worker_args[@]}" "${profile_args[@]}" \
        --mount "type=bind,source=$GESPANN_PROJECT,target=/acceptance,readonly" \
        --mount "type=bind,source=$profile_dir,target=/transport" \
        --mount "type=bind,source=$state,target=/fixture-state" \
        --env "ACCEPTANCE_REDIS=$redis" \
        --env "ACCEPTANCE_DATA_REPAIR=${ACCEPTANCE_DATA_REPAIR:-0}" \
        --env "ACCEPTANCE_REPAIR_RETEST=${ACCEPTANCE_REPAIR_RETEST:-0}" \
        --env "ACCEPTANCE_DEFERRED_REPAIR=${ACCEPTANCE_DEFERRED_REPAIR:-0}" \
        --env "ACCEPTANCE_LITE=${ACCEPTANCE_LITE:-0}" \
        --env "ACCEPTANCE_URL=$url" \
        --env "SERVER_MODULE=${SERVER_MODULE:-}" \
        --env "ACCEPTANCE_MODULE_FIRST_RUN=${ACCEPTANCE_MODULE_FIRST_RUN:-0}" \
        --env "ACCEPTANCE_SETTINGS_FIELD=${ACCEPTANCE_SETTINGS_FIELD:-0}" \
        --env "ACCEPTANCE_MODULE_QUEUE=${ACCEPTANCE_MODULE_QUEUE:-0}" \
        --env "ACCEPTANCE_QUEUE_PROJECT=$([[ "$profile" == module-ssh || "${ACCEPTANCE_MODULE_QUEUE:-0}" == 1 ]] && printf 1 || printf 0)" \
        --env ACCEPTANCE_STATE_DIR=/fixture-state \
        --env "ACCEPTANCE_ALLOWLIST=${ACCEPTANCE_ALLOWLIST:-0}" \
      --env "ACCEPTANCE_SILENT_PREPARE=${ACCEPTANCE_SILENT_PREPARE:-0}" \
        --env "ACCEPTANCE_SCREENSHOT_GALLERY=${ACCEPTANCE_SCREENSHOT_GALLERY:-0}" \
        --env "ACCEPTANCE_PRE_EXISTING=${ACCEPTANCE_PRE_EXISTING:-0}" \
        --env "ACCEPTANCE_BASE_RETEST=${ACCEPTANCE_BASE_RETEST:-0}" \
        --env "LINEAR_API_KEY=${LINEAR_API_KEY:-}" --env "ACCEPTANCE_LINEAR=${ACCEPTANCE_LINEAR:-0}" \
        --env "JIRA_API_TOKEN=${JIRA_API_TOKEN:-}" --env "ACCEPTANCE_JIRA=${ACCEPTANCE_JIRA:-0}" \
        --env "ACCEPTANCE_JIRA_CLOUD=${ACCEPTANCE_JIRA_CLOUD:-0}" \
        --env "COPILOT_GITHUB_TOKEN=${COPILOT_GITHUB_TOKEN:-}" --env "CODEX_AUTH_JSON=${CODEX_AUTH_JSON:-}" --env "GITHUB_COMPARE_TOKEN=${GITHUB_COMPARE_TOKEN:-}" \
        --env "ACCEPTANCE_ISSUE_GOALS=${ACCEPTANCE_ISSUE_GOALS:-0}" \
        --env "ACCEPTANCE_UPSTREAM_CI=${ACCEPTANCE_UPSTREAM_CI:-0}" \
        --env "ACCEPTANCE_PR_GOAL=${ACCEPTANCE_PR_GOAL:-0}" \
        --env "ACCEPTANCE_CI_SCOPE=${ACCEPTANCE_CI_SCOPE:-0}" \
        --env "ACCEPTANCE_OPENROUTER=${ACCEPTANCE_OPENROUTER:-0}" \
        --env "ACCEPTANCE_FORK_ENDPOINT=${ACCEPTANCE_FORK_ENDPOINT:-0}" \
        --env "ACCEPTANCE_SSH_FORKS=${ACCEPTANCE_SSH_FORKS:-0}" \
        "$image" "${startup[@]}"
      wait_for_profile "$name" "$url" "$profile_cookie"
      if (("${#worker_args[@]}" > 0)); then
        for ((attempt=0; attempt<100; attempt++)); do
          if curl --silent --fail --max-time 1 --cookie "acceptance_profile=$profile_cookie" "$url/fixture/restart" |
            grep -F 'Orchestrator is ready' >/dev/null; then break; fi
          sleep 0.2
        done
        if ((attempt == 100)); then
          docker logs "$name" >&2
          exit 1
        fi
      fi
    done
    ;;
  down)
    # Stop the workers first so they cannot allocate another sandbox during teardown.
    for profile in lite docker ssh module-ssh ssh-only remote external; do
      name="gespann-acceptance-$GESPANN_RUN-$profile"
      if [[ "$(docker container ls -a --format '{{.Names}}' --filter "name=^/${name}$")" == "$name" ]]; then
        docker rm -fv "$name"
      fi
    done
    docker container ls -aq --filter "label=$label" | xargs -r docker rm -fv
    for profile in lite ssh docker module-ssh ssh-only remote external; do
      rm -f "$transport/$profile/"{app.sock,restart.sock,state/openrouter.sock}
    done
    rm -f "$transport/state/openrouter.sock"
    rm -f "$GESPANN_WORK/fixture-ssh-key"{,.pub}
    ;;
esac
