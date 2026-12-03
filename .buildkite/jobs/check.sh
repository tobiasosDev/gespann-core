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
echo "+++ build"
npm run build
echo "+++ built CLI prints the package version"
test "$(node dist/bin.js --version)" = "$(node -p "require('./package.json').version")"
echo "+++ packed CLI installs and runs in an empty prefix"
package_test_dir=$(mktemp -d)
trap 'rm -rf "$package_test_dir"' EXIT
package_file=$(npm pack --ignore-scripts --silent --pack-destination "$package_test_dir")
npm install --global --prefix "$package_test_dir/prefix" --no-audit --no-fund "$package_test_dir/$package_file"
"$package_test_dir/prefix/bin/gespann" --help
test -s "$package_test_dir/prefix/lib/node_modules/gespann/dist/web/index.html"
