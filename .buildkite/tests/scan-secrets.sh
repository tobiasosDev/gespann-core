#!/usr/bin/env bash
set -euo pipefail

scanner="$(cd "$(dirname "$0")/../jobs" && pwd)/scan-secrets.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
git init -q "$tmp/repo"
cd "$tmp/repo"
git config user.name "Scanner test"
git config user.email "scanner@invalid"
git commit -qm initial --allow-empty
initial="$(git rev-parse HEAD)"
# This is synthetic and deliberately triggers the generic detector outside tests.
placeholder='GESPANN_FIXTURE_a4b72c36e5d81369f28c07'
printf 'api_key = "%s"\n' "$placeholder" > base-only.txt
git add .
git commit -qm 'base-only change'
base="$(git rev-parse HEAD)"
git switch -qc pr "$initial"
mkdir -p test
printf 'api_key = "%s"\n' "$placeholder" > test/fixture.txt
git add .
git commit -qm 'test fixture'
# Core has one legacy allocation fixture from before the marker existed.
mkdir -p orchestrator/tests
printf 'let key = "%s";\n' "gsp-$(printf '%s' 0123456789abcdef 0123456789abcdef)" > orchestrator/tests/sandbox_remote.rs
git add .
git commit -qm 'legacy allocation fixture'
mkdir "$tmp/bin"
cat > "$tmp/bin/buildkite-agent" <<'AGENT'
#!/usr/bin/env bash
[[ "$*" == "meta-data get gespann:base-sha" ]] || exit 3
printf '%s\n' "$TEST_BASE"
AGENT
chmod +x "$tmp/bin/buildkite-agent"
export PATH="$tmp/bin:$PATH" TEST_BASE="$base" BUILDKITE_PULL_REQUEST=1

buildkite_scan() {
  BUILDKITE_COMMIT="$(git rev-parse HEAD)" # original PR head
  export BUILDKITE_COMMIT
  git merge --no-ff --no-edit -q "$base"
  bash "$scanner"
}
if ! buildkite_scan > "$tmp/clean.log" 2>&1; then
  cat "$tmp/clean.log" >&2
  exit 1
fi
# Fork Actions merge the same trees with the opposite parent order.
git switch -qc fork "$base"
git merge --no-ff --no-edit -q "$BUILDKITE_COMMIT"
if ! BUILDKITE_PULL_REQUEST=false GITHUB_EVENT_NAME=pull_request bash "$scanner" > "$tmp/fork.log" 2>&1; then
  cat "$tmp/fork.log" >&2
  exit 1
fi

# Keep scanning provider-shaped values in tests and marked values in source.
git switch -q pr
git reset --hard -q "$BUILDKITE_COMMIT"
printf 'api_key = "%s"\n' "$placeholder" > in-source.txt
printf 'token = "%s%s"\n' ghp_ aB3dE5fG7hJ9kM2nP4qR6sT8uV1wX3yZ5aB7 > test/provider.txt
git add .
git commit -qm 'add synthetic detection controls'
git rm -q in-source.txt
git commit -qm 'remove one control before the final tree'
result=0
buildkite_scan > "$tmp/blocked.log" 2>&1 || result=$?
if [[ "$result" != 42 ]] ||
   ! grep -Fq 'test/provider.txt:1 (github-pat)' "$tmp/blocked.log" ||
   ! grep -Fq 'in-source.txt:1 (generic-api-key)' "$tmp/blocked.log"; then
  cat "$tmp/blocked.log" >&2
  exit 1
fi
! grep -Fq "$placeholder" "$tmp/blocked.log"
echo "Secret scan regression checks passed."
