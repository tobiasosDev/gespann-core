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
echo "+++ tests"
cargo test --manifest-path orchestrator/Cargo.toml --locked
echo "+++ model relay: API keys stay out of a Docker sandbox"
# Needs the agent's Docker engine; fails rather than skips without one. The relay listens where the worker
# would (the bridge gateway on Linux) on its usual port, so a host firewall rule for it applies here too.
# A failure's one-line diagnosis ("relay proof: …") becomes the build's annotation.
proof_log="$(mktemp)"
trap 'rm -f "${proof_log}"' EXIT
if ! GESPANN_RELAY_TEST_PORT=3741 cargo test --manifest-path orchestrator/Cargo.toml --locked --lib -- --ignored --exact --nocapture \
    jobs::boxes::relay_tests::docker_api_keys_stay_out_of_the_sandbox_on_the_relay 2>&1 | tee "${proof_log}"; then
  summary="$(grep -o 'relay proof: .*' "${proof_log}" | grep -v '^relay proof: relay on' | head -n 1 || true)"
  echo "^^^ +++"
  echo "${summary:-relay proof failed; see the log above}"
  if command -v buildkite-agent >/dev/null 2>&1; then
    printf '**Model relay Docker proof failed**\n\n```\n%s\n```\n' "${summary:-see the job log}" | buildkite-agent annotate --style error --context relay-proof || true
  fi
  exit 1
fi
