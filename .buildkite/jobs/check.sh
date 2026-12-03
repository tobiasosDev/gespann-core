#!/usr/bin/env bash
set -euo pipefail
export CI=true
# Node 24, as in the Dockerfile. The agent puts it in /opt/gespann-ci/node24.
export PATH="/opt/gespann-ci/node24/bin:${PATH}"
cd "$(git rev-parse --show-toplevel)"
echo "--- toolchain"
echo "node $(node --version), npm $(npm --version)"
echo "--- npm ci"
npm ci --no-audit --no-fund
echo "+++ audit (runtime dependencies)"
npm audit --omit=dev --audit-level=high
echo "+++ lint"
npm run lint
echo "+++ typecheck"
npm run typecheck
echo "+++ tests"
npm test
echo "+++ viewport recording regression (Xvfb)"
# Buildkite's Node host can lack the X11 tools. Use the same Linux toolchain
# on that queue and on GitHub's fork runners, and fail if the test would skip.
image="gespann-viewport-proof:${BUILDKITE_JOB_ID:-${GITHUB_RUN_ID:-local}-$$}"
trap 'docker image rm "$image" >/dev/null 2>&1 || true' EXIT
docker build -t "$image" - < .buildkite/viewport-proof.Dockerfile
docker run --rm --network none -v "$PWD:/repo:ro" -w /repo \
  -e GESPANN_REQUIRE_VIEWPORT_PROOF=1 "$image" node --test test/viewport-proof.test.ts
echo "+++ build"
npm run build
echo "+++ built CLI prints the package version"
test "$(node dist/bin.js --version)" = "$(node -p "require('./package.json').version")"
