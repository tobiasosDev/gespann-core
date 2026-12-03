#!/usr/bin/env bash
set -euo pipefail

package_repo=${1:?usage: bash scripts/package-cli.sh /absolute/path/to/new-directory}
if [[ "$package_repo" != /* ]]; then
  echo "Give an absolute path for the package repository." >&2
  exit 1
fi

cd "$(git rev-parse --show-toplevel)"
if [[ ! -s dist/bin.js || ! -s dist/web/index.html ]]; then
  echo "Run npm run build before packaging the CLI." >&2
  exit 1
fi

pack_dir=$(mktemp -d)
trap 'rm -rf "$pack_dir"' EXIT
package_file=$(npm pack --ignore-scripts --silent --pack-destination "$pack_dir")
mkdir "$package_repo"
tar -xzf "$pack_dir/$package_file" --strip-components=1 -C "$package_repo"

# npm prepares Git packages with build or lifecycle scripts in a temporary checkout.
# The package already contains the CLI and web build, so it needs only runtime dependencies.
node --input-type=module - "$package_repo/package.json" <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const path = process.argv[2];
const manifest = JSON.parse(readFileSync(path, "utf8"));
delete manifest.scripts;
delete manifest.devDependencies;
writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n");
JS

version=$(node -p "require('./package.json').version")
git -C "$package_repo" init --quiet --initial-branch="cli-v$version"
git -C "$package_repo" add --force --all
git -C "$package_repo" -c core.hooksPath=/dev/null -c commit.gpgsign=false \
  -c user.name='gespann packaging' -c user.email='packaging@gespann.app' \
  commit --quiet -m "chore: package gespann $version" -m "Source: $(git rev-parse HEAD)"
