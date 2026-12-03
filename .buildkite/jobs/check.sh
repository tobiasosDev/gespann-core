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
echo "+++ prebuilt CLI installs from Git"
package_test_dir=$(mktemp -d)
trap 'rm -rf "$package_test_dir"' EXIT
version=$(node -p "require('./package.json').version")
repo="$package_test_dir/package"
bash scripts/package-cli.sh "$repo"

check_git_install() {
  local spec=$1
  local prefix=$2
  local -a options=(--prefix "$prefix" --cache "$prefix/cache" --no-audit --no-fund)
  if [[ "$(npm --version | cut -d. -f1)" -ge 12 ]]; then
    options+=(--allow-git=root)
  fi
  (
    cd "$package_test_dir"
    npm i -g "$spec" "${options[@]}"
    test "$("$prefix/bin/gespann" --version)" = "$version"
    "$prefix/bin/gespann" --help
    "$prefix/bin/gespann" lite start --help
    test -s "$prefix/lib/node_modules/gespann/dist/web/index.html"
  )
}

check_git_install "git+file://$repo#cli-v$version" "$package_test_dir/from-build"
check_git_install "github:tobiasosDev/gespann-core#cli-v$version" "$package_test_dir/from-github"
