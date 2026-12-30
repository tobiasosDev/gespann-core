#!/usr/bin/env bash
set -euo pipefail
fixture=$(cd "$(dirname "$0")" && pwd)
export ACCEPTANCE_STATE_DIR
ACCEPTANCE_STATE_DIR=$(mktemp -d)
trap 'if [[ -n "${server:-}" ]]; then kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; fi; rm -rf "$ACCEPTANCE_STATE_DIR"' EXIT
export ACCEPTANCE_GIT_PUBLIC_ROOT="$ACCEPTANCE_STATE_DIR/remotes"
mkdir "$ACCEPTANCE_GIT_PUBLIC_ROOT"
for repo in gespann-demo extra-demo gespann-core; do
  git init -q --bare --initial-branch=main "$ACCEPTANCE_GIT_PUBLIC_ROOT/$repo.git"
done
git init -q --initial-branch=main "$ACCEPTANCE_STATE_DIR/source"
source_repo="$ACCEPTANCE_STATE_DIR/source"
git -C "$source_repo" config user.name Fixture
git -C "$source_repo" config user.email fixture@example.test
git -C "$source_repo" commit -qm seed --allow-empty
# Enough distinct wants to make Git gzip its upload-pack request (>1 KiB).
git -C "$source_repo" checkout -qb topic
for ((i=1; i<=24; i++)); do
  git -C "$source_repo" commit -qm "seed $i" --allow-empty
  git -C "$source_repo" branch "demo-$i"
done
git -C "$source_repo" commit -qm "PR only" --allow-empty
for repo in gespann-demo extra-demo gespann-core; do
  git -C "$source_repo" push -q "$ACCEPTANCE_GIT_PUBLIC_ROOT/$repo.git" main 'refs/heads/demo-*:refs/heads/demo-*' HEAD:refs/pull/42/head
done

origin=https://github.com
bash "$fixture/git-https-fixture.sh" &
server=$!
export NO_PROXY=github.com no_proxy=github.com
for ((attempt=0; attempt<100; attempt++)); do
  if curl --silent --max-time 1 --output /dev/null "$origin/"; then break; fi
  kill -0 "$server"
  sleep 0.05
done

export HOME=/dev/null XDG_CONFIG_HOME=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL=https
git_with_token() {
  GESPANN_GIT_TOKEN="$token" git -c core.hooksPath=/dev/null -c credential.helper= \
    -c "credential.$origin.helper=!f() { if [ \"\$1\" = get ]; then printf \"username=x-access-token\\npassword=%s\\n\" \"\$GESPANN_GIT_TOKEN\"; fi; }; f" \
    -c http.followRedirects=false "$@"
}
fixture_operation() {
  node --input-type=module - "$fixture/github-fixture.mjs" "$@" <<'JS'
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
const [file, operation, argument] = process.argv.slice(2);
const { createGithubFixture, githubAppSettings } = await import(file);
const fixture = createGithubFixture("http://127.0.0.1:3000", { quoteHeads: {}, scenarioHeads: {} },
  join(process.env.ACCEPTANCE_STATE_DIR, "github.json"), {});
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const github = fixture.github({ ...githubAppSettings, privateKey: privateKey.export({ format: "pem", type: "pkcs8" }) });
if (operation === "visibility") {
  const origin = "http://127.0.0.1:3000";
  const response = await fixture.browser(new Request(`${origin}/fixture/github/visibility`, {
    method: "POST",
    headers: { origin },
    body: new URLSearchParams({ repo: "acceptance-fixture/gespann-demo", visibility: argument, action: "change" }),
  }), {});
  if (response.status !== 303) throw new Error(`Visibility change failed: ${response.status}`);
} else if (operation === "issue") console.log(await github.checkoutToken(501, Number(argument)));
else await github.revokeCheckoutToken(argument);
JS
}
status() {
  curl --silent --max-time 3 --output /dev/null --write-out '%{http_code}' "$@"
}

for repo in gespann-demo extra-demo; do
  full_name="acceptance-fixture/$repo"
  url="$origin/$full_name.git"
  discovery="$url/info/refs?service=git-upload-pack"
  test "$(status "$discovery")" = 401
  test "$(status -X POST "$url/git-upload-pack")" = 401
  if git ls-remote "$url" HEAD >/dev/null 2>&1; then
    echo "Private fixture repository accepted an anonymous Git request" >&2
    exit 1
  fi
  repo_id=2001
  if [[ "$repo" == extra-demo ]]; then repo_id=2002; fi
  token=$(fixture_operation issue "$repo_id")
  git_with_token clone -q "$url" "$ACCEPTANCE_STATE_DIR/$repo"
  git_with_token -C "$ACCEPTANCE_STATE_DIR/$repo" fetch -q origin refs/pull/42/head
  test "$(git -C "$source_repo" rev-parse HEAD)" = "$(git -C "$ACCEPTANCE_STATE_DIR/$repo" rev-parse FETCH_HEAD)"
  wrong_repo=extra-demo
  if [[ "$repo" == extra-demo ]]; then wrong_repo=gespann-demo; fi
  test "$(status -u "x-access-token:$token" "$origin/acceptance-fixture/$wrong_repo.git/info/refs?service=git-upload-pack")" = 404
  fixture_operation revoke "$token"
  test "$(status -u "x-access-token:$token" "$discovery")" = 401
  test "$(status -u "x-access-token:$token" -X POST "$url/git-upload-pack")" = 401
done
git ls-remote "$origin/tobiasosDev/gespann-core.git" HEAD | grep -q HEAD

demo_url="$origin/acceptance-fixture/gespann-demo.git"
demo_discovery="$demo_url/info/refs?service=git-upload-pack"
token=$(fixture_operation issue 2001)
fixture_operation visibility public
test "$(status "$demo_discovery")" = 200 || { echo "Public demo refused anonymous Git discovery" >&2; exit 1; }
git ls-remote "$demo_url" HEAD | grep -q HEAD
fixture_operation visibility private
test "$(status "$demo_discovery")" = 401
test "$(status -X POST "$demo_url/git-upload-pack")" = 401
git_with_token ls-remote "$demo_url" HEAD | grep -q HEAD
fixture_operation revoke "$token"
