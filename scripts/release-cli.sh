#!/usr/bin/env bash
set -euo pipefail

version=${1:-}
if [[ $# -ne 1 || ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo 'Usage: bash scripts/release-cli.sh <version> (for example 0.3.2).' >&2
  exit 1
fi

cd "$(git rev-parse --show-toplevel)"
status=$(git status --porcelain --untracked-files=all)
if [[ -n "$status" ]]; then
  echo 'The working tree must be clean to release the CLI.' >&2
  exit 1
fi

source_sha=$(git rev-parse HEAD)
remote=$(git remote get-url origin)
if [[ -d "$remote" ]]; then
  remote=$(cd "$remote" && pwd -P)
fi
git fetch --no-tags origin refs/heads/main
if ! git merge-base --is-ancestor "$source_sha" FETCH_HEAD; then
  echo 'Check out a commit already merged into origin/main.' >&2
  exit 1
fi
package_version=$(node -p "require('./package.json').version")
if [[ "$version" != "$package_version" ]]; then
  echo "Requested version $version does not match package.json version $package_version." >&2
  exit 1
fi

ref="refs/heads/cli-v$version"
if git ls-remote --exit-code --refs "$remote" "$ref" >/dev/null; then
  echo "Release branch cli-v$version already exists on origin." >&2
  exit 1
elif [[ $? -ne 2 ]]; then
  echo 'Could not check existing release branches on origin.' >&2
  exit 1
fi

release_dir=$(mktemp -d)
trap 'rm -rf "$release_dir"' EXIT
package_repo="$release_dir/package"
git clone --quiet --shared --no-checkout "$PWD" "$release_dir/source"
git -C "$release_dir/source" checkout --quiet --detach "$source_sha"
(
  cd "$release_dir/source"
  npm ci --no-audit --no-fund
  npm run build
  bash scripts/package-cli.sh "$package_repo"
  bash scripts/verify-cli-release.sh "$source_sha" "$package_repo" "$ref"

  # An empty lease requires the destination ref to be absent at push time.
  git -C "$package_repo" push --force-with-lease="$ref:" "$remote" "$ref:$ref"
  bash scripts/verify-cli-release.sh "$source_sha" "$remote" "$ref"
)

printf '\nReplace the install line in README.md with:\n\nnpm i -g github:tobiasosDev/gespann-core#cli-v%s --allow-git=root\n' "$version"
