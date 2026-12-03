#!/usr/bin/env bash
set -euo pipefail
echo "Merge conflict with ${BUILDKITE_PULL_REQUEST_BASE_BRANCH:?}: rebase needed." >&2
exit 1
