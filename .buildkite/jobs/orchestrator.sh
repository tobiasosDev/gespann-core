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
previous_release=bade2dc3168b1aa58fe327ab35a2f8dbcdb0a90f
previous="$(mktemp -d "${TMPDIR:-/tmp}/gespann-previous.XXXXXX")"
cleanup_previous() {
  git worktree remove --force "$previous/release" >/dev/null 2>&1 || true
  git worktree remove --force "$previous/base" >/dev/null 2>&1 || true
  rm -rf "$previous"
}
trap cleanup_previous EXIT
git fetch --no-tags --quiet origin "$previous_release"
test "$(git rev-parse FETCH_HEAD)" = "$previous_release"
git worktree add --detach "$previous/release" "$previous_release" >/dev/null
(cd "$previous/release" && npm ci --omit=dev --no-audit --no-fund --ignore-scripts)
CARGO_TARGET_DIR="$previous/target" cargo build --manifest-path "$previous/release/orchestrator/Cargo.toml" --locked
export TEST_OLD_ORCHESTRATOR="$previous/target/debug/gespann-orchestrator" TEST_OLD_SERVER="$previous/release"
# The version matrix (test/process/versions.mjs) reads the same checkout as TEST_OLD_ROOT. Without it its 11
# mixed-version tests skipped on every build.
export TEST_OLD_ROOT="$previous/release"
# The runner as main had it before this change: its output without --facts must stay byte for byte.
base_release=836c413332b865e8b2280a22859055d8b8c637d9
git fetch --no-tags --quiet origin "$base_release"
git worktree add --detach "$previous/base" "$base_release" >/dev/null
ln -s "$PWD/node_modules" "$previous/base/node_modules"
export TEST_BASE_RUNNER="$previous/base"
echo "+++ tests"
cargo test --manifest-path orchestrator/Cargo.toml --locked
echo "+++ model relay: in-container proof (API keys stay out of a Docker sandbox)"
# Every other relay test (token scope, upstream allowlist, fail-closed behaviour, the single credential
# write path) ran above without Docker and is required. This proof needs the agent's Docker engine and a
# route from its containers to the relay on this machine (the bridge gateway on Linux, on the relay's usual
# port, so a host firewall rule for it applies here too). Without that route it reports
# "relay proof: skipped: no container-to-host route (…)" and passes; set GESPANN_RELAY_PROOF_REQUIRED=1
# to make a skip fail. When it runs and fails, its one-line diagnosis ("relay proof: …") becomes the
# build's annotation.
proof_log="$(mktemp)"
trap 'rm -f "${proof_log}"; cleanup_previous' EXIT
proof_test=jobs::boxes::relay_tests::docker_api_keys_stay_out_of_the_sandbox_on_the_relay
if ! GESPANN_RELAY_TEST_PORT=3741 cargo test --manifest-path orchestrator/Cargo.toml --locked --lib -- --ignored --exact --nocapture "${proof_test}" 2>&1 | tee "${proof_log}"; then
  summary="$(grep -o 'relay proof: .*' "${proof_log}" | grep -v '^relay proof: relay on' | head -n 1 || true)"
  echo "^^^ +++"
  echo "${summary:-relay proof failed; see the log above}"
  if command -v buildkite-agent >/dev/null 2>&1; then
    printf '**Model relay in-container proof failed**\n\n```\n%s\n```\n' "${summary:-see the job log}" | buildkite-agent annotate --style error --context relay-proof || true
  fi
  exit 1
fi
if ! grep -q "^test ${proof_test} ... ok" "${proof_log}"; then
  echo "relay proof: the test did not run (filter matched nothing?)"
  exit 1
fi
skipped="$(grep -o 'relay proof: skipped: .*' "${proof_log}" | head -n 1 || true)"
if [ -n "${skipped}" ]; then
  echo "+++ model relay: in-container proof SKIPPED"
  echo "${skipped}"
  echo "The in-container proof has not run on this agent. Every other relay test ran above."
  if command -v buildkite-agent >/dev/null 2>&1; then
    printf '**Model relay in-container proof skipped** (the other relay tests ran and passed)\n\n```\n%s\n```\n' "${skipped}" | buildkite-agent annotate --style warning --context relay-proof || true
  fi
fi
