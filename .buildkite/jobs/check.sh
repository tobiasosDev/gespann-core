#!/usr/bin/env bash
set -euo pipefail
export CI=true
# Node 24, as in the Dockerfile. The agent puts it in /opt/gespann-ci/node24.
export PATH="/opt/gespann-ci/node24/bin:${PATH}"
cd "$(git rev-parse --show-toplevel)"
echo "--- toolchain"
echo "node $(node --version), npm $(npm --version)"
# Buildkite's post-checkout hook pins the base before merging it. Fork CI
# supplies the event SHAs. Compare the PR head, even on a merged checkout.
if [[ "${BUILDKITE_PULL_REQUEST:-false}" =~ ^[0-9]+$ ]]; then
  A11Y_PR_BASE_SHA="$(buildkite-agent meta-data get gespann:base-sha)"
  : "${A11Y_PR_BASE_SHA:?PR build without a pinned base}"
  A11Y_PR_HEAD_SHA="${BUILDKITE_COMMIT:?PR build without a head}"
fi
if [[ -n "${A11Y_PR_BASE_SHA:-}${A11Y_PR_HEAD_SHA:-}" ]]; then
  echo "+++ accessibility exemptions"
  node scripts/check-a11y-allowlist.mjs "${A11Y_PR_BASE_SHA:-}" "${A11Y_PR_HEAD_SHA:-}"
fi
echo "+++ scan new commits for secrets"
.buildkite/jobs/scan-secrets.sh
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
echo "+++ build"
npm run build
echo "+++ built CLI help matches documented commands"
node scripts/check-cli-docs.mjs
echo "+++ built CLI prints the package version"
test "$(node dist/bin.js --version)" = "$(node -p "require('./package.json').version")"
echo "+++ browser layout, keyboard and accessibility"
npm ci --prefix .gespann/comment-renderer --no-audit --no-fund
PLAYWRIGHT_SKIP_BROWSER_GC=1 npx --no-install playwright install --only-shell chromium
npm run test:browser
