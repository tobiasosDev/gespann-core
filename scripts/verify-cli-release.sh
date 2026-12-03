#!/usr/bin/env bash
set -euo pipefail

source_sha=${1:?usage: bash scripts/verify-cli-release.sh SOURCE_SHA PACKAGE_REPO PACKAGE_REF}
package_remote=${2:?Pass the Git repository containing the package.}
package_ref=${3:?Pass the package ref, for example refs/heads/cli-v0.3.1.}
source_repo=$(git rev-parse --show-toplevel)
[[ "$source_sha" =~ ^[0-9a-f]{40}$ ]] || { echo 'Pass the full source commit SHA.' >&2; exit 1; }

verify_dir=$(mktemp -d)
trap 'rm -rf "$verify_dir"' EXIT
git clone --quiet --shared --no-checkout "$source_repo" "$verify_dir/source"
git -C "$verify_dir/source" checkout --quiet --detach "$source_sha"
(
  cd "$verify_dir/source"
  npm ci --no-audit --no-fund
  npm run build
  bash scripts/package-cli.sh "$verify_dir/rebuilt"
)

git -C "$verify_dir/rebuilt" fetch --quiet --no-tags "$package_remote" "$package_ref"
actual=$(git -C "$verify_dir/rebuilt" rev-parse 'FETCH_HEAD^{tree}')
expected=$(git -C "$verify_dir/rebuilt" rev-parse 'HEAD^{tree}')
recorded_source=$(git -C "$verify_dir/rebuilt" show -s --format=%b FETCH_HEAD)
if [[ "$actual" != "$expected" || "$recorded_source" != "Source: $source_sha" ]]; then
  echo "$package_ref does not match a rebuild of $source_sha." >&2
  exit 1
fi
echo "$package_ref matches a rebuild of $source_sha."
