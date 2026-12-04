#!/usr/bin/env bash
# Runs test/process/versions.mjs against the previous release: every combination of old and new server,
# worker (orchestrator) and sandbox runner, with and without stored keys (docs/self-host.md#upgrading).
# "Old" is a ref (default origin/main), checked out into a temporary worktree and built there.
#   scripts/version-matrix.sh [old-ref]     WORK_DIR=… keeps the checkout and both builds elsewhere.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
old_ref="${1:-origin/main}"
work="${WORK_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/gespann-versions.XXXXXX")}"
mkdir -p "$work"
cleanup() {
  git worktree remove --force "$work/old" >/dev/null 2>&1 || true
  [ -n "${WORK_DIR:-}" ] || rm -rf "$work"
}
trap cleanup EXIT

echo "--- previous release: $old_ref"
git worktree add --detach "$work/old" "$old_ref" >/dev/null
[ -d node_modules ] || npm ci --no-audit --no-fund --ignore-scripts
# The old server and runner run from their own source with this checkout's dependencies.
ln -sfn "$PWD/node_modules" "$work/old/node_modules"
CARGO_TARGET_DIR="$work/target-old" cargo build --manifest-path "$work/old/orchestrator/Cargo.toml" --locked --bin gespann-orchestrator

echo "+++ version matrix"
TEST_OLD_ROOT="$work/old" TEST_OLD_ORCHESTRATOR="$work/target-old/debug/gespann-orchestrator" \
  cargo test --manifest-path orchestrator/Cargo.toml --locked --test process_integration mixed_versions
