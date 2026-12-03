#!/usr/bin/env bash
# The pipeline's only configured step: upload the steps from the repository.
set -euo pipefail
if [[ -z "${GESPANN_MERGE_CONFLICT:-}" ]]; then
  buildkite-agent pipeline upload .buildkite/pipeline.yml
  exit 0
fi

buildkite-agent pipeline upload --no-interpolation <<YAML
notify:
  - github_commit_status:
      context: "ci/core"
    if: build.pull_request.repository.fork != true
  - github_check:
      name: Buildkite result
      output:
        title: "${GESPANN_MERGE_CONFLICT}"
        summary: "Rebase onto the target branch and push the result. Retrying this build uses the same base."
    if: build.pull_request.repository.fork != true
steps:
  - key: merge-conflict
    label: "${GESPANN_MERGE_CONFLICT}"
    command: .buildkite/jobs/merge-conflict.sh
    timeout_in_minutes: 5
YAML
