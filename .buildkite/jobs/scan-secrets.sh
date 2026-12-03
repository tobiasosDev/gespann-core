#!/usr/bin/env bash
set -euo pipefail

# Buildkite merges the pinned base into the original PR head. Fork Actions
# instead create a test merge with the base as first parent.
head="$(git rev-parse HEAD)"
if [[ "${BUILDKITE_PULL_REQUEST:-false}" =~ ^[0-9]+$ ]]; then
  base="$(buildkite-agent meta-data get gespann:base-sha)"
  pr_head="${BUILDKITE_COMMIT:?PR build without its original head}"
elif [[ "${GITHUB_EVENT_NAME:-}" == pull_request ]]; then
  base="$(git rev-parse HEAD^1)"
  pr_head="$(git rev-parse HEAD^2)"
else
  base="$(git rev-parse HEAD^)"
  pr_head="$head"
fi
for commit in "$base" "$pr_head"; do
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid secret-scan commit." >&2; exit 1; }
  git merge-base --is-ancestor "$commit" "$head"
done

version=8.30.1
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) platform=linux_x64; checksum=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;;
  Darwin:arm64) platform=darwin_arm64; checksum=b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5 ;;
  *) echo "No pinned Gitleaks release for this platform." >&2; exit 1 ;;
esac

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
archive="gitleaks_${version}_${platform}.tar.gz"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/gespann/gitleaks"
mkdir -p "$cache"
verify_archive() {
  printf '%s  %s\n' "$checksum" "$1" | shasum -a 256 -c --status
}
if ! [[ -f "$cache/$archive" ]] || ! verify_archive "$cache/$archive"; then
  download="$(mktemp "$cache/.download.XXXXXX")"
  trap 'rm -f "$download"; rm -rf "$tmp"' EXIT
  curl --fail --silent --show-error --location --retry 2 --max-time 30 \
    "https://github.com/gitleaks/gitleaks/releases/download/v${version}/${archive}" -o "$download"
  verify_archive "$download"
  mv -f "$download" "$cache/$archive"
fi
# Verify the exact copy that we extract, including when CI jobs share the cache.
cp "$cache/$archive" "$tmp/$archive"
verify_archive "$tmp/$archive"
tar -xzf "$tmp/$archive" -C "$tmp" gitleaks

config="$(cd "$(dirname "$0")" && pwd)/scan-secrets.toml"
touch "$tmp/.gitleaksignore"
scan() {
  local result=0
  "$tmp/gitleaks" git --config "$config" --gitleaks-ignore-path "$tmp/.gitleaksignore" \
    --redact=100 --no-banner --ignore-gitleaks-allow --report-format json --report-path "$tmp/report.json" \
    --log-opts="$1" --exit-code 42 || result=$?
  if [[ "$result" == 42 ]]; then
    echo "A possible secret was added. Remove it from the commits and revoke it if real." >&2
    # Print only the finding's location and rule. The report can contain context.
    node --input-type=module -e 'import { readFileSync } from "node:fs"; for (const finding of JSON.parse(readFileSync(process.argv[1], "utf8"))) console.error(`${finding.File}:${finding.StartLine} (${finding.RuleID})`);' "$tmp/report.json"
  fi
  return "$result"
}

# Check secrets that existed in any PR commit, even if a later commit removed
# them. Compare the final merged tree to the pinned base to catch merge-only
# additions without picking up unrelated changes that were already on the base.
scan "--diff-merges=first-parent $base..$pr_head"
if [[ "$head" != "$pr_head" ]]; then
  merged="$(git -c user.name='Secret scan' -c user.email=ci@invalid \
    commit-tree "$head^{tree}" -p "$base" -m 'Secret scan of the final merged tree')"
  scan "$base..$merged"
fi
