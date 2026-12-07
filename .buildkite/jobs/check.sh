#!/usr/bin/env bash
set -euo pipefail
export CI=true
# Node 24, as in the Dockerfile. The agent puts it in /opt/gespann-ci/node24.
export PATH="/opt/gespann-ci/node24/bin:${PATH}"
cd "$(git rev-parse --show-toplevel)"
# Buildkite runs each part as its own parallel job (.buildkite/pipeline.yml sets
# CHECK_PART to checks, tests, viewport, browser or package; the agents run no
# command arguments). Without it (fork CI on GitHub Actions, or locally) every
# part runs, one after the other.
parts=(checks tests viewport browser package)
[[ -z "${CHECK_PART:-}" ]] || parts=("${CHECK_PART}")
echo "--- toolchain"
echo "node $(node --version), npm $(npm --version)"
# Buildkite's post-checkout hook pins the base before merging it. Fork CI
# supplies the event SHAs. Compare the PR head, even on a merged checkout.
if [[ "${BUILDKITE_PULL_REQUEST:-false}" =~ ^[0-9]+$ ]]; then
  A11Y_PR_BASE_SHA="$(buildkite-agent meta-data get gespann:base-sha)"
  : "${A11Y_PR_BASE_SHA:?PR build without a pinned base}"
  A11Y_PR_HEAD_SHA="${BUILDKITE_COMMIT:?PR build without a head}"
fi

install() {
  echo "--- npm ci"
  npm ci --no-audit --no-fund
}

# The small checks, folded into one job. Each one runs even when an earlier one
# failed, and the job lists every failure at the end.
checks() {
  local failed=()
  if [[ -n "${A11Y_PR_BASE_SHA:-}${A11Y_PR_HEAD_SHA:-}" ]]; then
    echo "+++ accessibility exemptions"
    node scripts/check-a11y-allowlist.mjs "${A11Y_PR_BASE_SHA:-}" "${A11Y_PR_HEAD_SHA:-}" || failed+=("accessibility exemptions")
  fi
  echo "+++ scan new commits for secrets"
  .buildkite/jobs/scan-secrets.sh || failed+=("secret scan")
  install
  echo "+++ audit (runtime dependencies)"
  npm audit --omit=dev --audit-level=high || failed+=("npm audit")
  # Lint and typecheck share no state; run them side by side and print each log whole.
  local logs
  logs="$(mktemp -d)"
  npm run lint >"$logs/lint" 2>&1 & local lint=$!
  npm run typecheck >"$logs/typecheck" 2>&1 & local typecheck=$!
  echo "+++ lint"
  wait "$lint" || failed+=("lint")
  cat "$logs/lint"
  echo "+++ typecheck"
  wait "$typecheck" || failed+=("typecheck")
  cat "$logs/typecheck"
  rm -rf "$logs"
  if (( ${#failed[@]} )); then
    echo "^^^ +++"
    printf 'Failed: %s\n' "${failed[@]}" >&2
    return 1
  fi
}

tests() {
  install
  echo "+++ CLA replay fixture"
  cla_dir="$(mktemp -d "${TMPDIR:-/tmp}/gespann-cla.XXXXXX")"
  trap 'rm -rf "$cla_dir"' EXIT
  # Match cla.yml. The replay verifies this bundle's SHA-256 before running it.
  curl --fail --silent --show-error --retry 2 --max-time 30 \
    --output "$cla_dir/index.js" \
    https://raw.githubusercontent.com/contributor-assistant/github-action/ca4a40a7d1004f18d9960b404b97e5f30a505a08/dist/index.js
  echo "+++ tests"
  CLA_SIGNER_BUNDLE="$cla_dir/index.js" npm test
  rm -rf "$cla_dir"
  trap - EXIT
}

viewport() {
  install
  echo "+++ viewport recording regression (Xvfb)"
  # Buildkite's Node host can lack the X11 tools. Use the same Linux toolchain
  # on that queue and on GitHub's fork runners, and fail if the test would skip.
  viewport_image="gespann-viewport-proof:${BUILDKITE_JOB_ID:-${GITHUB_RUN_ID:-local}-$$}"
  trap 'docker image rm "$viewport_image" >/dev/null 2>&1 || true' EXIT
  docker build -t "$viewport_image" - < .buildkite/viewport-proof.Dockerfile
  docker run --rm --network none -v "$PWD:/repo:ro" -w /repo \
    -e GESPANN_REQUIRE_VIEWPORT_PROOF=1 "$viewport_image" node --test test/viewport-proof.test.ts
  docker image rm "$viewport_image" >/dev/null 2>&1 || true
  trap - EXIT
}

browser() {
  install
  echo "+++ build"
  npm run build
  echo "+++ built CLI help matches documented commands"
  node scripts/check-cli-docs.mjs
  echo "+++ built CLI prints the package version"
  test "$(node dist/bin.js --version)" = "$(node -p "require('./package.json').version")"
  echo "+++ browser layout, keyboard and accessibility"
  npm ci --prefix .gespann/comment-renderer --no-audit --no-fund
  PLAYWRIGHT_SKIP_BROWSER_GC=1 npx --no-install playwright install --only-shell chromium
  npm run test:browser
}

package() {
  install
  echo "--- build"
  npm run build
  npm ci --prefix .gespann/comment-renderer --no-audit --no-fund
  viewport_image="gespann-viewport-proof:${BUILDKITE_JOB_ID:-${GITHUB_RUN_ID:-local}-$$}"
  trap 'docker image rm "$viewport_image" >/dev/null 2>&1 || true' EXIT
  docker build -t "$viewport_image" - < .buildkite/viewport-proof.Dockerfile
  echo "+++ clean sandbox checkout uses the fixture HTTPS Git endpoint"
  docker run --rm --network none --add-host github.com:127.0.0.1 \
    -v "$PWD/.gespann:/acceptance:ro" -v "$PWD/dist:/app/dist:ro" \
    -v "$PWD/node_modules:/app/node_modules:ro" \
    -v "$PWD/.gespann/comment-renderer:/opt/fixture/comment-renderer:ro" \
    "$viewport_image" bash /acceptance/probe-git-https.sh
  docker image rm "$viewport_image" >/dev/null 2>&1 || true
  trap - EXIT
  echo "+++ prebuilt CLI installs from Git"
  package_test_dir=$(mktemp -d)
  image="gespann-cli-smoke:$(basename "$package_test_dir")"
  trap 'docker image rm "$image" >/dev/null 2>&1 || true; rm -rf "$package_test_dir"' EXIT
  version=$(node -p "require('./package.json').version")
  repo="$package_test_dir/package"
  bash scripts/package-cli.sh "$repo"

  check_installed_cli() {
    local prefix=$1
    local expected_version=$2
    "$prefix/bin/gespann" --help
    test "$("$prefix/bin/gespann" --version)" = "$expected_version"
    "$prefix/bin/gespann" lite start --help
    test -s "$prefix/lib/node_modules/gespann/dist/web/index.html"
  }

  check_install() {
    local spec=$1
    local prefix=$2
    local expected_version=$3
    local -a options=(--prefix "$prefix" --cache "$prefix/cache" --no-audit --no-fund)
    if [[ "$(npm --version | cut -d. -f1)" -ge 12 ]]; then
      options+=(--allow-git=root)
    fi
    (
      cd "$package_test_dir"
      npm i -g "$spec" "${options[@]}"
      check_installed_cli "$prefix" "$expected_version"
    )
  }

  check_install "git+file://$repo#cli-v$version" "$package_test_dir/from-build" "$version"

  echo "+++ the README install command works"
  install=$(node scripts/read-cli-release.mjs < README.md)
  (
    export npm_config_prefix="$package_test_dir/from-readme"
    export npm_config_cache="$package_test_dir/from-readme-cache"
    expected_version=$version
    if [[ "$install" == "git clone "* ]]; then
      # Exercise the documented clone and install against the commit under test.
      export GIT_CONFIG_COUNT=1
      export GIT_CONFIG_KEY_0="url.file://$PWD.insteadOf"
      export GIT_CONFIG_VALUE_0=https://github.com/tobiasosDev/gespann-core.git
    else
      expected_version=${install#*#cli-v}
      expected_version=${expected_version%% *}
    fi
    cd "$package_test_dir"
    bash -euo pipefail -c "$install"
    check_installed_cli "$npm_config_prefix" "$expected_version"
  )

  echo "+++ npm pack builds an installable tarball from clean source"
  source_dir="$package_test_dir/source"
  mkdir "$source_dir"
  git archive HEAD | tar -x -C "$source_dir"
  (
    cd "$source_dir"
    if npm pack >"$package_test_dir/pack.log" 2>&1; then
      echo "Packing with missing build dependencies unexpectedly succeeded." >&2
      exit 1
    fi
    grep -F 'Run npm ci to install build dependencies' "$package_test_dir/pack.log"
  )
  ln -s "$PWD/node_modules" "$source_dir/node_modules"
  (cd "$source_dir" && npm pack --pack-destination "$package_test_dir")
  check_install "$package_test_dir/gespann-$version.tgz" "$package_test_dir/from-tarball" "$version"

  echo "+++ the Docker image ships the CLI and web build"
  docker build --tag "$image" .
  test "$(docker run --rm "$image" gespann --version)" = "$version"
  docker run --rm "$image" gespann --help

  echo "+++ the acceptance copy models GitHub authorisation and installation changes"
  docker run --rm --network none -e DATA_DIR=/tmp \
    -v "$PWD/.gespann:/acceptance:ro" \
    -v "$PWD/.gespann/comment-renderer:/opt/fixture/comment-renderer:ro" \
    "$image" node /acceptance/probe-github-lifecycle.mjs

  echo "+++ the acceptance copy supplies aged media closure cases"
  docker run --rm --network none -e DATA_DIR=/tmp \
    -v "$PWD/.gespann:/acceptance:ro" \
    -v "$PWD/.gespann/comment-renderer:/opt/fixture/comment-renderer:ro" \
    "$image" node /acceptance/probe-media.mjs

  echo "+++ the acceptance copy can fail repair restore and SQLite writes"
  docker run --rm --network none -v "$PWD/.gespann:/acceptance:ro" \
    "$image" node /acceptance/probe-repair-failures.mjs

  echo "+++ the acceptance copy can pair a trusted fork with a synthetic endpoint key"
  docker run --rm --network none -e DATA_DIR=/tmp \
    -v "$PWD/.gespann:/acceptance:ro" \
    -v "$PWD/.gespann/comment-renderer:/opt/fixture/comment-renderer:ro" \
    "$image" node /acceptance/probe-fork-endpoint.mjs

  echo "+++ the acceptance copy can read the image's capabilities"
  (
    export GESPANN_RUN=ci
    export GESPANN_WORK="$package_test_dir/copy-work"
    export GESPANN_ENV="$GESPANN_WORK/env"
    mkdir -p "$GESPANN_WORK"
    printf '%s\n' "$image" > "$GESPANN_WORK/image"
    for probe in provider server-module allowlist; do
      .gespann/copy.sh "$probe"
    done
    grep -q '^SANDBOX_PROVIDER=' "$GESPANN_ENV"
    grep -Fxq 'SERVER_MODULE=/acceptance/server-module.mjs' "$GESPANN_ENV"
    grep -Fxq 'ACCEPTANCE_ALLOWLIST=1' "$GESPANN_ENV"
  )

  echo "+++ the acceptance copy serves paginated CI history and rate limits"
  docker run --rm --network none -e DATA_DIR=/tmp \
    -v "$PWD/.gespann:/acceptance:ro" \
    -v "$PWD/.gespann/comment-renderer:/opt/fixture/comment-renderer:ro" \
    "$image" node /acceptance/probe-ci-history.mjs
}

for part in "${parts[@]}"; do
  case "$part" in
    checks|tests|viewport|browser|package) "$part" ;;
    *) echo "unknown part: $part" >&2; exit 2 ;;
  esac
done
