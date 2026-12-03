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
# Needs the agent's Docker engine; fails rather than skips without one.
cargo test --manifest-path orchestrator/Cargo.toml --locked --lib -- --ignored --exact jobs::boxes::relay_tests::docker_api_keys_stay_out_of_the_sandbox_on_the_relay
