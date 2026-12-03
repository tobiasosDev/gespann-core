#!/usr/bin/env bash
set -euo pipefail

# PR jobs share the base pinned by the post-checkout hook. Fork CI checks out
# GitHub's test merge, whose first parent is the base. On main scan the tip.
if [[ "${BUILDKITE_PULL_REQUEST:-false}" =~ ^[0-9]+$ ]]; then
  base="$(buildkite-agent meta-data get gespann:base-sha)"
else
  base="$(git rev-parse HEAD^)"
fi
head="$(git rev-parse HEAD)"
[[ "$base" =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid secret-scan base commit." >&2; exit 1; }
git merge-base --is-ancestor "$base" "$head"

version=8.30.1
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) platform=linux_x64; checksum=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;;
  Darwin:arm64) platform=darwin_arm64; checksum=b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5 ;;
  *) echo "No pinned Gitleaks release for this platform." >&2; exit 1 ;;
esac

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
archive="gitleaks_${version}_${platform}.tar.gz"
curl --fail --silent --show-error --location --retry 2 --max-time 30 \
  "https://github.com/gitleaks/gitleaks/releases/download/v${version}/${archive}" -o "$tmp/$archive"
(cd "$tmp" && printf '%s  %s\n' "$checksum" "$archive" | shasum -a 256 -c --status)
tar -xzf "$tmp/$archive" -C "$tmp" gitleaks

# Keep built-in detection even if the change proposes different scanner settings.
# Include merge diffs so conflict resolutions are scanned too.
printf '[extend]\nuseDefault = true\n' > "$tmp/config.toml"
touch "$tmp/ignore"
"$tmp/gitleaks" git --config "$tmp/config.toml" --gitleaks-ignore-path "$tmp/ignore" \
  --redact=100 --no-banner --ignore-gitleaks-allow --report-format json --report-path "$tmp/report.json" \
  --log-opts="--diff-merges=first-parent $base..$head" --exit-code 42 && exit 0
result=$?
if [[ "$result" == 42 ]]; then
  echo "A possible secret was added. Remove it from the commits and revoke it if real." >&2
  # Print only the finding's location and rule. The report can contain context.
  node --input-type=module -e 'import { readFileSync } from "node:fs"; for (const finding of JSON.parse(readFileSync(process.argv[1], "utf8"))) console.error(`${finding.File}:${finding.StartLine} (${finding.RuleID})`);' "$tmp/report.json"
fi
exit "$result"
