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
image="gespann-cli-smoke:$(basename "$package_test_dir")"
trap 'docker image rm "$image" >/dev/null 2>&1 || true; rm -rf "$package_test_dir"' EXIT
version=$(node -p "require('./package.json').version")
repo="$package_test_dir/package"
bash scripts/package-cli.sh "$repo"

check_install() {
  local spec=$1
  local prefix=$2
  local expected_version=$3
  local -a options=(--prefix "$prefix" --cache "$prefix/cache" --no-audit --no-fund)
  if [[ "$(npm --version | cut -d. -f1)" -ge 12 ]]; then
    options+=(--allow-git=root)
  fi
  (
    cd "$package_test_dir"
    npm i -g "$spec" "${options[@]}"
    test "$("$prefix/bin/gespann" --version)" = "$expected_version"
    "$prefix/bin/gespann" --help
    "$prefix/bin/gespann" lite start --help
    test -s "$prefix/lib/node_modules/gespann/dist/web/index.html"
  )
}

check_install "git+file://$repo#cli-v$version" "$package_test_dir/from-build" "$version"
published_version=$(node scripts/read-cli-release.mjs < README.md)
if [[ -n "$published_version" ]]; then
  check_install "github:tobiasosDev/gespann-core#cli-v$published_version" "$package_test_dir/from-github" "$published_version"
else
  echo "README.md documents a source install. The tarball check below covers that path."
fi

echo "+++ npm pack builds an installable tarball from clean source"
source_dir="$package_test_dir/source"
mkdir "$source_dir"
git archive HEAD | tar -x -C "$source_dir"
(
  cd "$source_dir"
  if npm pack >"$package_test_dir/pack.log" 2>&1; then
    echo "Packing with missing build dependencies unexpectedly succeeded." >&2
    exit 1
  fi
  grep -F 'Run npm ci to install build dependencies' "$package_test_dir/pack.log"
)
ln -s "$PWD/node_modules" "$source_dir/node_modules"
(cd "$source_dir" && npm pack --pack-destination "$package_test_dir")
check_install "$package_test_dir/gespann-$version.tgz" "$package_test_dir/from-tarball" "$version"

echo "+++ the Docker image ships the CLI and web build"
docker build --tag "$image" .
test "$(docker run --rm "$image" gespann --version)" = "$version"
docker run --rm "$image" gespann --help
