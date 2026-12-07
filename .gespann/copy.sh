#!/usr/bin/env bash
set -euo pipefail

container="gespann-acceptance-${GESPANN_RUN:?}"
transport=$(realpath -m "${GESPANN_WORK:?}/transport")
image_file="$GESPANN_WORK/image"

probe_config() {
  local probe=$1
  shift
  # These probes only inspect capabilities. Keep config loading from writing a
  # session secret to the image's app directory.
  docker run --rm --network none "$@" "$(cat "$image_file")" node --input-type=module -e '
    import { randomBytes } from "node:crypto";
    import { loadConfig } from "./dist/server/config.js";
    const probeConfig = (overrides = {}) => loadConfig({
      SESSION_SECRET: randomBytes(32).toString("hex"), ...overrides,
    });
  '"$probe" >> "$GESPANN_ENV"
}

case "${1:?expected build, provider, server-module, allowlist, up or down}" in
  build)
    # Stable build input paths let file-backed Docker caches survive a new run directory.
    # Keep them outside the app's build context and lock them for the whole build.
    build_dir="$GESPANN_WORK/build-inputs"
    if command -v flock >/dev/null; then
      git_dir=$(git rev-parse --absolute-git-dir)
      exec 9>"$git_dir/gespann-acceptance-build.lock"
      flock 9
      build_dir="$git_dir/gespann-acceptance-build"
    fi
    rm -rf "$build_dir"
    trap 'rm -rf "$build_dir"' EXIT
    core_context="$build_dir/core-context"
    revision=$(git rev-parse HEAD)
    core_remote="$core_context/gespann-core.git"
    git init --quiet --bare --initial-branch=main "$core_remote"
    git --git-dir="$core_remote" fetch --quiet --no-tags "$PWD" "+$revision:refs/heads/main"
    git --git-dir="$core_remote" show HEAD:package.json > "$core_context/package.json"
    git --git-dir="$core_remote" show HEAD:package-lock.json > "$core_context/package-lock.json"
    revision=$(git rev-parse --short=12 HEAD)
    production="gespann-acceptance:$revision"
    image="gespann-acceptance-runtime:$revision"
    cp -R "$GESPANN_PROJECT/fixture-tools" "$core_context/fixture-tools"
    install -d "$core_context/comment-renderer"
    cp "$GESPANN_PROJECT"/comment-renderer/{package.json,package-lock.json,comment-markdown.mjs} "$core_context/comment-renderer/"
    node "$GESPANN_PROJECT/cache-build.mjs" Dockerfile > "$build_dir/App.Dockerfile"
    if [[ -f Dockerfile.dockerignore ]]; then
      cp Dockerfile.dockerignore "$build_dir/App.Dockerfile.dockerignore"
    fi
    docker build --file "$build_dir/App.Dockerfile" --tag "$production" .
    target=fixture
    if [[ "${ACCEPTANCE_CAPTURE_PROFILES:-0}" == 1 || "${ACCEPTANCE_ROUTING_PROFILES:-0}" == 1 ]]; then target=recording; fi
    copilot_real=0
    if [[ -n "${COPILOT_GITHUB_TOKEN:-}" ]]; then copilot_real=1; fi
    codex_real=0
    if [[ -n "${CODEX_AUTH_JSON:-}" ]]; then codex_real=1; fi
    build_args=(--build-arg "CODEX_REAL=$codex_real" --build-arg "APP_IMAGE=$production" --build-arg "COPILOT_REAL=$copilot_real")
    if [[ "${ACCEPTANCE_EXTERNAL_WORKER:-0}" == 1 || "${ACCEPTANCE_RUST_ONLY:-0}" == 1 || "${ACCEPTANCE_LITE:-0}" == 1 ]]; then
      orch_tree=$(git rev-parse HEAD:orchestrator 2>/dev/null || printf '%s' "$revision")
      orchestrator="gespann-acceptance-orchestrator:${orch_tree:0:12}"
      if ! docker image inspect "$orchestrator" >/dev/null 2>&1; then
        node "$GESPANN_PROJECT/cache-build.mjs" orchestrator/Dockerfile > "$build_dir/Orchestrator.Dockerfile"
        if [[ -f orchestrator/Dockerfile.dockerignore ]]; then
          cp orchestrator/Dockerfile.dockerignore "$build_dir/Orchestrator.Dockerfile.dockerignore"
        fi
        docker build --file "$build_dir/Orchestrator.Dockerfile" --tag "$orchestrator" .
      fi
      build_args+=(--build-arg "ORCHESTRATOR_IMAGE=$orchestrator")
      target=external
    fi
    cp "$GESPANN_PROJECT/Fixture.Dockerfile" "$build_dir/Fixture.Dockerfile"
    if [[ -f "$GESPANN_PROJECT/Fixture.Dockerfile.dockerignore" ]]; then
      cp "$GESPANN_PROJECT/Fixture.Dockerfile.dockerignore" "$build_dir/Fixture.Dockerfile.dockerignore"
    fi
    # FROM the two images built above: another builder cannot see local images.
    docker build --builder default --target "$target" --file "$build_dir/Fixture.Dockerfile" "${build_args[@]}" --tag "$image" "$core_context"
    # Keep the exact image ID for this run even if another build updates the tag.
    docker image inspect --format '{{.Id}}' "$image" > "$image_file"
    install -d -m 1777 "$transport"
    ;;
  provider)
    # Ask the built config parser whether this revision supports module providers.
    probe_config '
      const provider = process.env.SANDBOX_PROVIDER;
      let supported;
      try {
        supported = probeConfig({ SANDBOX_PROVIDER: provider }).sandboxProvider === provider;
      } catch (error) {
        if (!error.message.startsWith(`SANDBOX_PROVIDER ${provider} is not `)) throw error;
      }
      console.log(`SANDBOX_PROVIDER=${supported ? provider : ""}`);
    ' --env SANDBOX_PROVIDER=module:/acceptance/sandboxes.mjs
    ;;
  server-module)
    probe_config '
      import { existsSync } from "node:fs";
      const fixture = process.env.SERVER_MODULE;
      const supported = probeConfig({ SERVER_MODULE: fixture }).serverModule === fixture &&
        existsSync("./dist/server/extension.js");
      console.log(`SERVER_MODULE=${supported ? fixture : ""}`);
      const jobCap = supported && typeof (await import("./dist/server/extension.js")).capFor === "function";
      console.log(`ACCEPTANCE_JOB_CAP=${jobCap ? 1 : 0}`);
      const queue = supported && typeof (await import("./dist/server/extension.js")).priorityFor === "function" && typeof (await import("./dist/server/extension.js")).isWait === "function";
      console.log(`ACCEPTANCE_MODULE_QUEUE=${queue ? 1 : 0}`);
      const firstRun = supported && typeof (await import("./dist/server/extension.js")).firstRunFor === "function";
      console.log(`ACCEPTANCE_MODULE_FIRST_RUN=${firstRun ? 1 : 0}`);
    ' --env SERVER_MODULE=/acceptance/server-module.mjs
    ;;
  allowlist)
    probe_config '
      console.log(`ACCEPTANCE_ALLOWLIST=${Object.hasOwn(probeConfig(), "allowedUsers") ? 1 : 0}`);
    '
    ;;
  up)
    url=$(cat "$transport/url")
    if [[ "${ACCEPTANCE_LITE:-0}" == 1 ]]; then
      "$GESPANN_PROJECT/lite-profile.sh" "$transport" "$(cat "$image_file")"
    fi
    if [[ "${ACCEPTANCE_CAPTURE_PROFILES:-0}" == 1 || "${ACCEPTANCE_ROUTING_PROFILES:-0}" == 1 ||
      "${ACCEPTANCE_REMOTE_PROFILE:-0}" == 1 ||
      "${ACCEPTANCE_EXTERNAL_WORKER:-0}" == 1 || "${ACCEPTANCE_RUST_ONLY:-0}" == 1 ]]; then
      "$GESPANN_PROJECT/recording-profiles.sh" up "$transport" "$(cat "$image_file")"
    fi
    if [[ "${ACCEPTANCE_RUST_ONLY:-0}" == 1 ]]; then
      printf 'WEB_URL=%s\n' "$url" >> "$GESPANN_ENV"
      exit 0
    fi
    network=none
    if [[ -n "${LINEAR_API_KEY:-}" || -n "${JIRA_API_TOKEN:-}" || -n "${COPILOT_GITHUB_TOKEN:-}" || -n "${GITHUB_COMPARE_TOKEN:-}" || -n "${CODEX_AUTH_JSON:-}" ]]; then network=bridge; fi
    docker run --detach --init --name "$container" --label "gespann.acceptance.run=$GESPANN_RUN" --network "$network" --shm-size 128m \
      --mount "type=bind,source=$GESPANN_PROJECT,target=/acceptance,readonly" \
      --mount "type=bind,source=$transport,target=/transport" \
      --env "ACCEPTANCE_LITE=${ACCEPTANCE_LITE:-0}" \
      --env "ACCEPTANCE_URL=$url" --env "SANDBOX_PROVIDER=${SANDBOX_PROVIDER:-}" \
      --env "SERVER_MODULE=${SERVER_MODULE:-}" \
      --env "ACCEPTANCE_MODULE_FIRST_RUN=${ACCEPTANCE_MODULE_FIRST_RUN:-0}" \
      --env "ACCEPTANCE_RICH_SETTINGS=${ACCEPTANCE_RICH_SETTINGS:-0}" \
      --env "ACCEPTANCE_SETTINGS_FIELD=${ACCEPTANCE_SETTINGS_FIELD:-0}" \
      --env "ACCEPTANCE_JOB_CAP=${ACCEPTANCE_JOB_CAP:-0}" \
      --env "ACCEPTANCE_MODULE_QUEUE=${ACCEPTANCE_MODULE_QUEUE:-0}" --env "ACCEPTANCE_QUEUE_PROJECT=${ACCEPTANCE_MODULE_QUEUE:-0}" \
      --env "MAX_PARALLEL_JOBS=${MAX_PARALLEL_JOBS:-}" \
      --env "ACCEPTANCE_ALLOWLIST=${ACCEPTANCE_ALLOWLIST:-0}" \
      --env "ACCEPTANCE_RECORDING=${ACCEPTANCE_RECORDING:-0}" \
      --env "ACCEPTANCE_SCREENSHOT_GALLERY=${ACCEPTANCE_SCREENSHOT_GALLERY:-0}" \
      --env "LINEAR_API_KEY=${LINEAR_API_KEY:-}" --env "ACCEPTANCE_LINEAR=${ACCEPTANCE_LINEAR:-0}" \
      --env "JIRA_API_TOKEN=${JIRA_API_TOKEN:-}" --env "ACCEPTANCE_JIRA=${ACCEPTANCE_JIRA:-0}" \
      --env "ACCEPTANCE_JIRA_CLOUD=${ACCEPTANCE_JIRA_CLOUD:-0}" \
      --env "COPILOT_GITHUB_TOKEN=${COPILOT_GITHUB_TOKEN:-}" --env "CODEX_AUTH_JSON=${CODEX_AUTH_JSON:-}" \
      --env "GITHUB_COMPARE_TOKEN=${GITHUB_COMPARE_TOKEN:-}" \
      --env "ACCEPTANCE_ISSUE_GOALS=${ACCEPTANCE_ISSUE_GOALS:-0}" \
      --env "ACCEPTANCE_UPSTREAM_CI=${ACCEPTANCE_UPSTREAM_CI:-0}" \
      --env "ACCEPTANCE_CI_SCOPE=${ACCEPTANCE_CI_SCOPE:-0}" \
      --env "ACCEPTANCE_COMMIT_APPROVAL=${ACCEPTANCE_COMMIT_APPROVAL:-0}" \
      --env "ACCEPTANCE_PRE_EXISTING=${ACCEPTANCE_PRE_EXISTING:-0}" \
      --env "ACCEPTANCE_BASE_RETEST=${ACCEPTANCE_BASE_RETEST:-0}" \
      --env "ACCEPTANCE_DATA_REPAIR=${ACCEPTANCE_DATA_REPAIR:-0}" \
      --env "ACCEPTANCE_REPAIR_RETEST=${ACCEPTANCE_REPAIR_RETEST:-0}" \
      --env "ACCEPTANCE_DEFERRED_REPAIR=${ACCEPTANCE_DEFERRED_REPAIR:-0}" \
      --env "ACCEPTANCE_SECOND_TRY=${ACCEPTANCE_SECOND_TRY:-0}" \
      --env "ACCEPTANCE_SILENT_PREPARE=${ACCEPTANCE_SILENT_PREPARE:-0}" \
      --env "ACCEPTANCE_MIXED_RETRY=${ACCEPTANCE_MIXED_RETRY:-0}" \
      --env "ACCEPTANCE_BASE_TIP=${ACCEPTANCE_BASE_TIP:-0}" \
      --env "ACCEPTANCE_CODEX_MODEL=${ACCEPTANCE_CODEX_MODEL:-0}" \
      --env "ACCEPTANCE_OPENROUTER=${ACCEPTANCE_OPENROUTER:-0}" \
      "$(cat "$image_file")" node /acceptance/supervise.mjs
    for ((attempt=0; attempt<100; attempt++)); do
      if curl --silent --fail --max-time 1 "$url/healthz" >/dev/null; then
        printf 'WEB_URL=%s\n' "$url" >> "$GESPANN_ENV"
        exit 0
      fi
      if ! docker inspect --format '{{.State.Running}}' "$container" | grep -qx true; then
        break
      fi
      sleep 0.2
    done
    docker logs "$container" >&2 || true
    exit 1
    ;;
  down)
    found=$(docker container ls -a --format '{{.Names}}' --filter "name=^/${container}$")
    if [[ "$found" == "$container" ]]; then
      docker rm -fv "$container"
    fi
    "$GESPANN_PROJECT/recording-profiles.sh" down "$transport"
    rm -f "$transport/state/redis-docker.sock"
    rm -f "$transport/app.sock" "$transport/restart.sock" "$transport/url" "$transport/lite-url" "$transport/ready"
    ;;
  *)
    exit 2
    ;;
esac
