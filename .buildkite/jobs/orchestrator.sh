#!/usr/bin/env bash
set -euo pipefail
export CI=true
# The current and previous release compile concurrently on the same agent.
export CARGO_BUILD_JOBS=4
# The Rust orchestrator (orchestrator/). Its tests run TypeScript through node for compatibility checks.
export PATH="/opt/gespann-ci/node24/bin:/usr/local/bin:${HOME}/.cargo/bin:${PATH}"
# The host's shared Rust toolchain (rustup in /opt/rustup); agent jobs do not read /etc/profile.d.
if [ -z "${RUSTUP_HOME:-}" ] && [ -d /opt/rustup/toolchains ]; then export RUSTUP_HOME=/opt/rustup; fi
cd "$(git rev-parse --show-toplevel)"
echo "--- toolchain"
# rust-toolchain.toml pins the Rust version. rustup 1.28+ does not install it on its own, so install it
# once if the shared rustup lacks it; a failure here is reported and cargo's own error follows.
pinned_rust="$(sed -n 's/^channel *= *"\(.*\)"/\1/p' rust-toolchain.toml)"
if command -v rustup >/dev/null 2>&1 && [ -n "$pinned_rust" ] && ! rustup toolchain list | grep -q "^${pinned_rust}"; then
  rustup toolchain install "$pinned_rust" --profile minimal --component clippy --component rustfmt \
    || echo "Could not install the pinned Rust toolchain ${pinned_rust}; see rust-toolchain.toml."
fi
cargo --version
node --version
previous_release=bade2dc3168b1aa58fe327ab35a2f8dbcdb0a90f
previous="$(mktemp -d "${TMPDIR:-/tmp}/gespann-previous.XXXXXX")"
previous_tree="$previous/release"
previous_target="$previous/target"
if [[ -n "${BUILDKITE_BUILD_PATH:-}" ]]; then
  # The checkout runs git clean -ffxdq, which deletes orchestrator/target, so every build compiled every
  # crate three times (clippy, the previous release, the tests). Each agent slot keeps its target
  # directories beside its checkouts instead; cargo's fingerprints still rebuild whatever changed. A slot
  # runs one job at a time, so nothing else writes them meanwhile.
  cache="$(dirname "$BUILDKITE_BUILD_PATH")/cargo"
  mkdir -p "$cache"
  # Old dependency versions pile up; start over past 20 GB.
  if (( $(du -s --block-size=1G "$cache" | cut -f1) > 20 )); then
    echo "Cargo cache over 20 GB: starting over."
    rm -rf "$cache"
    mkdir -p "$cache"
  fi
  export CARGO_TARGET_DIR="$cache/target"
  # A fixed path: cargo keys a path package's artifacts by its path, so a new temporary path each build
  # would add another copy of the previous release.
  previous_tree="$cache/previous-release"
  previous_target="$cache/previous-target"
fi
cleanup_previous() {
  git worktree remove --force "$previous_tree" >/dev/null 2>&1 || true
  git worktree remove --force "$previous/base" >/dev/null 2>&1 || true
  rm -rf "$previous"
}
trap cleanup_previous EXIT
git fetch --no-tags --quiet origin "$previous_release"
test "$(git rev-parse FETCH_HEAD)" = "$previous_release"
# A job that was killed leaves the fixed worktree behind.
git worktree remove --force "$previous_tree" >/dev/null 2>&1 || true
rm -rf "$previous_tree"
git worktree prune
git worktree add --detach "$previous_tree" "$previous_release" >/dev/null
# The previous release builds in its own target directory, so it does not wait for the lock that clippy and
# the test build hold: it overlaps both.
(
  cd "$previous_tree" && npm ci --omit=dev --no-audit --no-fund --ignore-scripts
  CARGO_TARGET_DIR="$previous_target" cargo build --manifest-path "$previous_tree/orchestrator/Cargo.toml" --locked
) >"$previous/build.log" 2>&1 &
previous_build=$!
echo "+++ clippy"
cargo clippy --manifest-path orchestrator/Cargo.toml --all-targets --locked -- -D warnings
echo "+++ npm ci (real server for process tests)"
npm ci --omit=dev --no-audit --no-fund --ignore-scripts
# The runner as main had it before this change: its output without --facts must stay byte for byte.
base_release=836c413332b865e8b2280a22859055d8b8c637d9
git fetch --no-tags --quiet origin "$base_release"
git worktree add --detach "$previous/base" "$base_release" >/dev/null
ln -s "$PWD/node_modules" "$previous/base/node_modules"
export TEST_BASE_RUNNER="$previous/base"
echo "+++ build tests"
cargo test --manifest-path orchestrator/Cargo.toml --locked --no-run --message-format=json-render-diagnostics >"$previous/artifacts.json"
# Every test binary cargo test would run (lib, bin and tests/*.rs), from cargo's own list.
mapfile -t binaries < <(jq -r 'select(.reason == "compiler-artifact" and .profile.test and .executable != null) | .executable' "$previous/artifacts.json")
(( ${#binaries[@]} > 0 )) || { echo "cargo built no test binaries"; exit 1; }
echo "--- previous release (built beside clippy and the test build)"
previous_ok=0
wait "$previous_build" || previous_ok=$?
cat "$previous/build.log"
if (( previous_ok != 0 )); then echo "^^^ +++"; echo "The previous release did not build."; exit 1; fi
export TEST_OLD_ORCHESTRATOR="$previous_target/debug/gespann-orchestrator" TEST_OLD_ROOT="$previous_tree"
echo "+++ tests: ${#binaries[@]} test binaries side by side, then doc tests"
# cargo test runs one binary after another; the process suites alone take a minute, the rest about as long
# again. Each binary runs from orchestrator/, as under cargo test, and writes its own log.
mkdir "$previous/logs"
pids=()
for i in "${!binaries[@]}"; do
  (
    cd orchestrator
    # Each process suite launches several server, worker and runner triples of its
    # own. Bound their overlap while the browser and package jobs share the host.
    if [[ ${BUILDKITE:-} == true && ${binaries[$i]##*/} == process_integration-* ]]; then
      export RUST_TEST_THREADS=2
    fi
    exec "${binaries[$i]}"
  ) >"$previous/logs/$i" 2>&1 &
  pids+=("$!")
done
# The relay's in-container proof (below) needs only the lib test binary, so it runs beside the tests too.
proof_test=jobs::boxes::relay_tests::docker_api_keys_stay_out_of_the_sandbox_on_the_relay
mapfile -t lib_tests < <(jq -r 'select(.reason == "compiler-artifact" and .profile.test and (.target.kind | index("lib")) and .executable != null) | .executable' "$previous/artifacts.json")
(( ${#lib_tests[@]} == 1 )) || { echo "expected one lib test binary, got ${#lib_tests[@]}"; exit 1; }
proof_log="$previous/relay-proof.log"
(cd orchestrator && GESPANN_RELAY_TEST_PORT=3741 exec "${lib_tests[0]}" --ignored --exact --nocapture "${proof_test}") >"${proof_log}" 2>&1 &
proof_pid=$!
failed=()
for i in "${!binaries[@]}"; do
  name="$(basename "${binaries[$i]}")"
  name="${name%-*}"
  status=0
  wait "${pids[$i]}" || status=$?
  if (( status != 0 )); then
    failed+=("$name (exit $status)")
    echo "+++ $name failed"
  elif ! grep -q '^test result: ok\.' "$previous/logs/$i"; then
    # A binary that exits 0 without its summary did not run its tests.
    failed+=("$name (no test summary)")
    echo "+++ $name printed no test summary"
  else
    echo "--- $name"
  fi
  cat "$previous/logs/$i"
done
proof_status=0
wait "$proof_pid" || proof_status=$?
echo "--- doc tests"
cargo test --manifest-path orchestrator/Cargo.toml --locked --doc || failed+=("doc tests")
if (( ${#failed[@]} > 0 )); then
  echo "^^^ +++"
  printf 'Failed: %s\n' "${failed[@]}"
  exit 1
fi
echo "+++ model relay: in-container proof (API keys stay out of a Docker sandbox)"
# Every other relay test (token scope, upstream allowlist, fail-closed behaviour, the single credential
# write path) ran above without Docker and is required. This proof needs the agent's Docker engine and a
# route from its containers to the relay on this machine (the bridge gateway on Linux, on the relay's usual
# port, so a host firewall rule for it applies here too). Without that route it reports
# "relay proof: skipped: no container-to-host route (…)" and passes; set GESPANN_RELAY_PROOF_REQUIRED=1
# to make a skip fail. When it runs and fails, its one-line diagnosis ("relay proof: …") becomes the
# build's annotation.
cat "${proof_log}"
if (( proof_status != 0 )); then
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
