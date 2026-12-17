#!/usr/bin/env bash
set -euo pipefail
export CI=true
# Node 24, as in the Dockerfile. The agent puts it in /opt/gespann-ci/node24.
export PATH="/opt/gespann-ci/node24/bin:${PATH}"
cd "$(git rev-parse --show-toplevel)"
echo "--- toolchain"
echo "node $(node --version), npm $(npm --version)"
# Buildkite's post-checkout hook pins the base before merging it. Fork CI
# supplies the event SHAs. Compare the PR head, even on a merged checkout.
if [[ "${BUILDKITE_PULL_REQUEST:-false}" =~ ^[0-9]+$ ]]; then
  A11Y_PR_BASE_SHA="$(buildkite-agent meta-data get gespann:base-sha)"
  : "${A11Y_PR_BASE_SHA:?PR build without a pinned base}"
  A11Y_PR_HEAD_SHA="${BUILDKITE_COMMIT:?PR build without a head}"
fi
if [[ -n "${A11Y_PR_BASE_SHA:-}${A11Y_PR_HEAD_SHA:-}" ]]; then
  echo "+++ accessibility exemptions"
  node scripts/check-a11y-allowlist.mjs "${A11Y_PR_BASE_SHA:-}" "${A11Y_PR_HEAD_SHA:-}"
fi
echo "+++ scan new commits for secrets"
.buildkite/jobs/scan-secrets.sh
echo "--- npm ci"
npm ci --no-audit --no-fund
echo "+++ audit (runtime dependencies)"
npm audit --omit=dev --audit-level=high

work="$(mktemp -d "${TMPDIR:-/tmp}/gespann-check.XXXXXX")"
viewport_image="gespann-viewport-proof:${BUILDKITE_JOB_ID:-${GITHUB_RUN_ID:-local}-$$}"
image="gespann-cli-smoke:$(basename "$work")"
version=$(node -p "require('./package.json').version")
cleanup() {
  docker image rm "$viewport_image" "$image" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

echo "--- viewport proof image"
# Built once up front: the viewport proof and the HTTPS Git probe both run in it.
# Plain progress: the TTY progress ends without a newline and swallows the next section header.
docker build --progress=plain -t "$viewport_image" - < .buildkite/viewport-proof.Dockerfile

lint() {
  npm run lint
}

typecheck() {
  npm run typecheck
}

tests() {
  echo "CLA replay fixture"
  # Match cla.yml. The replay verifies this bundle's SHA-256 before running it.
  curl --fail --silent --show-error --retry 2 --max-time 30 \
    --output "$work/cla-signer.js" \
    https://raw.githubusercontent.com/contributor-assistant/github-action/ca4a40a7d1004f18d9960b404b97e5f30a505a08/dist/index.js
  # Both Buildkite jobs share a host. Node sees all its cores even while the
  # orchestrator tests launch their own servers and browsers start up.
  export CLA_SIGNER_BUNDLE="$work/cla-signer.js"
  if [[ ${BUILDKITE:-} == true ]]; then
    node --test --test-concurrency=6 'test/**/*.test.ts'
  else
    npm test
  fi
}

viewport() {
  echo "viewport recording regression (Xvfb)"
  # Buildkite's Node host can lack the X11 tools. Use the same Linux toolchain
  # on that queue and on GitHub's fork runners, and fail if the test would skip.
  docker run --rm --network none -v "$PWD:/repo:ro" -w /repo \
    -e GESPANN_REQUIRE_VIEWPORT_PROOF=1 "$viewport_image" node --test test/viewport-proof.test.ts
}

build() {
  npm run build
  echo "built CLI help matches documented commands"
  node scripts/check-cli-docs.mjs
  echo "built CLI prints the package version"
  test "$(node dist/bin.js --version)" = "$(node -p "require('./package.json').version")"
  echo "browser test dependencies"
  npm ci --prefix .gespann/comment-renderer --no-audit --no-fund
  PLAYWRIGHT_SKIP_BROWSER_GC=1 npx --no-install playwright install --only-shell chromium
}

browser() {
  echo "browser layout, keyboard and accessibility"
  if [[ ${BUILDKITE:-} == true ]]; then
    npm run test:browser -- --workers=3
  else
    npm run test:browser
  fi
}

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

# The package checks: four parts, each in its own directory under $work.
git_install() {
  echo "clean sandbox checkout uses the fixture HTTPS Git endpoint"
  docker run --rm --network none --add-host github.com:127.0.0.1 \
    -v "$PWD/.gespann:/acceptance:ro" -v "$PWD/dist:/app/dist:ro" \
    -v "$PWD/node_modules:/app/node_modules:ro" \
    -v "$PWD/.gespann/comment-renderer:/opt/fixture/comment-renderer:ro" \
    "$viewport_image" bash /acceptance/probe-git-https.sh

  echo "prebuilt CLI installs from Git"
  package_test_dir="$work/git-install"
  mkdir "$package_test_dir"
  repo="$package_test_dir/package"
  bash scripts/package-cli.sh "$repo"
  check_install "git+file://$repo#cli-v$version" "$package_test_dir/from-build" "$version"
}

readme() {
  echo "the README install command works"
  package_test_dir="$work/readme"
  mkdir "$package_test_dir"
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
}

tarball() {
  echo "npm pack builds an installable tarball from clean source"
  package_test_dir="$work/tarball"
  mkdir "$package_test_dir"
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
}

docker_image() {
  echo "the Docker image ships the CLI and web build"
  package_test_dir="$work/docker-image"
  mkdir "$package_test_dir"
  docker build --tag "$image" .
  test "$(docker run --rm "$image" gespann --version)" = "$version"
  docker run --rm "$image" gespann --help

  echo "the acceptance copy models GitHub authorisation and installation changes"
  docker run --rm --network none -e DATA_DIR=/tmp \
    -v "$PWD/.gespann:/acceptance:ro" \
    -v "$PWD/.gespann/comment-renderer:/opt/fixture/comment-renderer:ro" \
    "$image" node /acceptance/probe-github-lifecycle.mjs

  echo "the acceptance copy supplies aged media closure cases"
  docker run --rm --network none -e DATA_DIR=/tmp \
    -v "$PWD/.gespann:/acceptance:ro" \
    -v "$PWD/.gespann/comment-renderer:/opt/fixture/comment-renderer:ro" \
    "$image" node /acceptance/probe-media.mjs

  echo "the acceptance copy can fail repair restore and SQLite writes"
  docker run --rm --network none -v "$PWD/.gespann:/acceptance:ro" \
    "$image" node /acceptance/probe-repair-failures.mjs

  echo "the acceptance copy can pair a trusted fork with a synthetic endpoint key"
  docker run --rm --network none -e DATA_DIR=/tmp \
    -v "$PWD/.gespann:/acceptance:ro" \
    -v "$PWD/.gespann/comment-renderer:/opt/fixture/comment-renderer:ro" \
    "$image" node /acceptance/probe-fork-endpoint.mjs

  echo "the acceptance copy can read the image's capabilities"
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

  echo "the acceptance copy serves paginated CI history and rate limits"
  docker run --rm --network none -e DATA_DIR=/tmp \
    -v "$PWD/.gespann:/acceptance:ro" \
    -v "$PWD/.gespann/comment-renderer:/opt/fixture/comment-renderer:ro" \
    "$image" node /acceptance/probe-ci-history.mjs
}

# The parts run side by side in this one job: one checkout and one npm ci
# instead of one per job, and no part writes what another reads. Each part keeps
# set -e and stops at its first failure; the job lists every part that failed.
logs="$work/logs"
mkdir "$logs"
declare -A pid=() began=() status=()
parts=()
start() {
  local name=$1
  parts+=("$name")
  began[$name]=$(date +%s)
  (
    trap 'date +%s >"$logs/$name.end"' EXIT
    "$name"
  ) >"$logs/$name" 2>&1 &
  pid[$name]=$!
}
failed=()
finish() {
  local name=$1
  [[ -n "${status[$name]:-}" ]] && return
  status[$name]=0
  wait "${pid[$name]}" || status[$name]=$?
}
report() {
  local name=$1 took
  finish "$name"
  took=$(($(cat "$logs/$name.end") - ${began[$name]}))
  if ((status[$name] == 0)); then
    echo "--- $name (${took} s)"
  else
    echo "+++ $name failed with exit ${status[$name]} (${took} s)"
    failed+=("$name")
  fi
  cat "$logs/$name"
}

start lint
start tests
start viewport
start build
# The browser tests and the four package parts need the build. So does the
# typecheck: with allowJs it reads dist/ through test/browser's imports, and
# must not read it half written.
finish build
if ((status[build] == 0)); then
  start typecheck
  start browser
  start git_install
  start readme
  start tarball
  start docker_image
fi
for name in "${parts[@]}"; do
  report "$name"
done
if ((status[build] != 0)); then
  echo "+++ typecheck, browser and the package parts did not run: build failed"
  failed+=(typecheck browser git_install readme tarball docker_image)
fi

if ((${#failed[@]})); then
  printf 'Failed: %s\n' "${failed[@]}"
  exit 1
fi
