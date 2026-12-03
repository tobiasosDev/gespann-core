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
echo "+++ CLA replay fixture"
cla_dir="$(mktemp -d "${TMPDIR:-/tmp}/gespann-cla.XXXXXX")"
trap 'rm -rf "$cla_dir"' EXIT
# Match cla.yml. The replay verifies this bundle's SHA-256 before running it.
curl --fail --silent --show-error --retry 2 --max-time 30 \
  --output "$cla_dir/index.js" \
  https://raw.githubusercontent.com/contributor-assistant/github-action/ca4a40a7d1004f18d9960b404b97e5f30a505a08/dist/index.js
echo "+++ tests"
CLA_SIGNER_BUNDLE="$cla_dir/index.js" npm test
echo "+++ build"
npm run build
echo "+++ built CLI prints the package version"
test "$(node dist/bin.js --version)" = "$(node -p "require('./package.json').version")"
