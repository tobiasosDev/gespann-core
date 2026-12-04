#!/usr/bin/env bash
set -euo pipefail
export CI=true
# The Rust orchestrator (orchestrator/). Its tests run TypeScript through node for compatibility checks.
export PATH="/opt/gespann-ci/node24/bin:/usr/local/bin:${HOME}/.cargo/bin:${PATH}"
# The host's shared Rust toolchain (rustup in /opt/rustup); agent jobs do not read /etc/profile.d.
if [ -z "${RUSTUP_HOME:-}" ] && [ -d /opt/rustup/toolchains ]; then export RUSTUP_HOME=/opt/rustup; fi
cd "$(git rev-parse --show-toplevel)"
echo "--- toolchain"
cargo --version
node --version
echo "+++ clippy"
cargo clippy --manifest-path orchestrator/Cargo.toml --all-targets --locked -- -D warnings
echo "+++ npm ci (real server for process tests)"
npm ci --omit=dev --no-audit --no-fund --ignore-scripts
echo "+++ release before the proof manifest, for the mixed-version tests"
# test/process/mixed.mjs runs current and old worker, runner and server with real binaries. "Old" is a fixed commit,
# the last one before the proof manifest, never "current main": once this change is on main, main is no longer old.
# Fetched by its SHA, so it works the same in a pull request build, a push build on main and a shallow clone. No Docker.
previous_release=bade2dc3168b1aa58fe327ab35a2f8dbcdb0a90f
previous="$(mktemp -d "${TMPDIR:-/tmp}/gespann-previous.XXXXXX")"
cleanup_previous() {
  git worktree remove --force "$previous/release" >/dev/null 2>&1 || true
  rm -rf "$previous"
}
trap cleanup_previous EXIT
git fetch --no-tags --quiet origin "$previous_release"
test "$(git rev-parse FETCH_HEAD)" = "$previous_release"
git worktree add --detach "$previous/release" "$previous_release" >/dev/null
(cd "$previous/release" && npm ci --omit=dev --no-audit --no-fund --ignore-scripts)
CARGO_TARGET_DIR="$previous/target" cargo build --manifest-path "$previous/release/orchestrator/Cargo.toml" --locked
export TEST_OLD_ORCHESTRATOR="$previous/target/debug/gespann-orchestrator" TEST_OLD_SERVER="$previous/release"
echo "+++ tests"
cargo test --manifest-path orchestrator/Cargo.toml --locked
