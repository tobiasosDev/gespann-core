#!/usr/bin/env bash
set -euo pipefail
export CI=true
# A merged runner runs with the previous worker and server until they are deployed. This job runs
# the real runner, worker and server of this checkout and of main in every combination
# (test/process/mixed-interrupted.mjs). Docker is not needed: the sandbox and GitHub are fixtures.
export PATH="/opt/gespann-ci/node24/bin:/usr/local/bin:${HOME}/.cargo/bin:${PATH}"
if [ -z "${RUSTUP_HOME:-}" ] && [ -d /opt/rustup/toolchains ]; then export RUSTUP_HOME=/opt/rustup; fi
cd "$(git rev-parse --show-toplevel)"
old_ref="${GESPANN_OLD_REF:-origin/main}"
work="$(mktemp -d "${TMPDIR:-/tmp}/gespann-mixed.XXXXXX")"
cleanup() {
  git worktree remove --force "$work/old" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
echo "--- versions"
if [ "$old_ref" = origin/main ]; then git fetch --quiet origin "+refs/heads/main:refs/remotes/origin/main"; fi
git worktree add --quiet --detach "$work/old" "$old_ref"
echo "old: $(git -C "$work/old" rev-parse HEAD), new: $(git rev-parse HEAD)"
echo "--- npm ci"
npm ci --no-audit --no-fund --ignore-scripts
(cd "$work/old" && npm ci --omit=dev --no-audit --no-fund --ignore-scripts)
echo "--- workers"
# Separate targets: a shared one can hand a test the other version's binary.
CARGO_TARGET_DIR="$work/new-target" cargo build --manifest-path orchestrator/Cargo.toml --locked --bin gespann-orchestrator
CARGO_TARGET_DIR="$work/old-target" cargo build --manifest-path "$work/old/orchestrator/Cargo.toml" --locked --bin gespann-orchestrator
echo "+++ runner, worker and server in every mix of versions"
TEST_ORCHESTRATOR="$work/new-target/debug/gespann-orchestrator" \
TEST_OLD_ORCHESTRATOR="$work/old-target/debug/gespann-orchestrator" \
TEST_OLD_SERVER="$work/old" GESPANN_REQUIRE_MIXED=1 \
  node --test test/process/mixed-interrupted.mjs
