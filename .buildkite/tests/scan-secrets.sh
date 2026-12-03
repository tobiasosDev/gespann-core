#!/usr/bin/env bash
set -euo pipefail

jobs="$(cd "$(dirname "$0")/../jobs" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
git init -q "$tmp/repo"
cd "$tmp/repo"
git config user.name "Scanner test"
git config user.email "scanner@invalid"
git commit -qm 'no scanner policy yet' --allow-empty
bootstrap="$(git rev-parse HEAD)"
mkdir -p .buildkite/jobs
cp "$jobs/scan-secrets.toml" .buildkite/jobs/
scanner="$tmp/repo/.buildkite/jobs/scan-secrets.sh"
cp "$jobs/scan-secrets.sh" "$scanner"
git add .buildkite/jobs/scan-secrets.toml
printf 'initial\n' > resolution.txt
git add resolution.txt
git commit -qm initial
initial="$(git rev-parse HEAD)"
# This is synthetic and deliberately triggers the generic detector outside tests.
placeholder='GESPANN_FIXTURE_a4b72c36e5d81369f28c07'
provider=ghp_'aB3dE5fG7hJ9kM2nP4qR6sT8uV1wX3yZ5aB7'
printf 'api_key = "%s"\n' "$placeholder" > base-only.txt
printf 'base\n' > resolution.txt
git add base-only.txt resolution.txt
git commit -qm 'base-only change'
base="$(git rev-parse HEAD)"
git switch -qc pr "$initial"
mkdir -p test
printf 'api_key = "%s"\n' "$placeholder" > test/fixture.txt
git add test/fixture.txt
git commit -qm 'test fixture'
# Core has one legacy allocation fixture from before the marker existed.
mkdir -p orchestrator/tests
printf 'let key = "%s";\n' "gsp-$(printf '%s' 0123456789abcdef 0123456789abcdef)" > orchestrator/tests/sandbox_remote.rs
git add orchestrator/tests/sandbox_remote.rs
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
  git merge --no-ff --no-edit -q "$TEST_BASE"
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

# A clean merge already on the PR branch must not count base-only additions.
git switch -qc updated "$BUILDKITE_COMMIT"
git merge --no-ff --no-edit -q "$base"
if ! buildkite_scan > "$tmp/updated.log" 2>&1; then
  cat "$tmp/updated.log" >&2
  exit 1
fi

# A secret introduced while resolving a conflict must be found even if a
# later commit removes it and the final tree no longer contains it.
git switch -qc resolution "$initial"
printf 'PR\n' > resolution.txt
git commit -qam 'edit the line changed on the base'
if git merge --no-ff --no-edit "$base" > "$tmp/merge.log" 2>&1; then
  echo "Expected a merge conflict." >&2
  exit 1
fi
printf 'token = "%s"\n' "$provider" > resolution.txt
git commit -qam 'resolve with a synthetic detection control'
printf 'base\n' > resolution.txt
git commit -qam 'remove the merge-only detection control'
result=0
buildkite_scan > "$tmp/resolution.log" 2>&1 || result=$?
if [[ "$result" != 42 ]] || ! grep -Fq 'resolution.txt:1 (github-pat)' "$tmp/resolution.log"; then
  cat "$tmp/resolution.log" >&2
  exit 1
fi

# Keep scanning provider-shaped values in tests and marked values in source.
git switch -q pr
git reset --hard -q HEAD^1
printf 'api_key = "%s"\n' "$placeholder" > in-source.txt
printf 'token = "%s"\n' "$provider" > test/provider.txt
git add in-source.txt test/provider.txt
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
# A PR's proposed policy changes do not affect its scan.
git switch -qc policy "$base"
cat > .buildkite/jobs/scan-secrets.toml <<'POLICY'
[[rules]]
id = "synthetic"
description = "Synthetic test policy"
regex = "^0{80}$"
POLICY
printf 'token = "%s"\n' "$provider" > provider.txt
printf 'provider.txt:github-pat:1\n' > .gitleaksignore
git add .buildkite/jobs/scan-secrets.toml .gitleaksignore provider.txt
git commit -qm 'record proposed policy'
policy_commit="$(git rev-parse HEAD)"
for TEST_BASE in "$base" "$bootstrap"; do
  git switch -q --detach "$TEST_BASE"
  git checkout "$policy_commit" -- .buildkite/jobs/scan-secrets.toml .gitleaksignore provider.txt
  git commit -qm 'propose policy against this base'
  result=0
  buildkite_scan > "$tmp/policy.log" 2>&1 || result=$?
  if [[ "$result" != 42 ]] || ! grep -Fq 'provider.txt:1 (github-pat)' "$tmp/policy.log"; then
    cat "$tmp/policy.log" >&2
    exit 1
  fi
done
echo "Secret scan regression checks passed."
