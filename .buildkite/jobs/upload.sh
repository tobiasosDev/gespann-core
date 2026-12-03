#!/usr/bin/env bash
# The pipeline's only configured step: upload the steps from the repository.
set -euo pipefail
trap 'echo "Could not upload the Buildkite test pipeline." >&2' ERR
if [[ -z "${GESPANN_MERGE_CONFLICT:-}" ]]; then
  buildkite-agent pipeline upload .buildkite/pipeline.yml
  exit 0
fi

buildkite-agent pipeline upload --no-interpolation <<YAML
agents:
  queue: gespann
notify:
  - github_commit_status:
      context: "ci/core"
    if: build.pull_request.repository.fork != true && build.env("GESPANN_CI_STATUS_IN_BOOTSTRAP") != "1"
steps:
  - key: merge-conflict
    label: "${GESPANN_MERGE_CONFLICT}"
    command: .buildkite/jobs/merge-conflict.sh
    timeout_in_minutes: 5
YAML
