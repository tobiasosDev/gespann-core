# Contributing to gespann

Thank you for helping. gespann is source available under [FSL-1.1-ALv2](LICENSE). Bug reports, fixes and small improvements are welcome. For a larger change, open an issue first so we can agree on the approach before you spend time on it.

## Set up and run the checks

You need Node 24 (at least 22.18) and a stable Rust toolchain with clippy.

```bash
npm install
npm run check                                        # lint, typecheck (server + web), tests
npm run build                                        # server to dist/, React app to dist/web
cargo test --manifest-path orchestrator/Cargo.toml   # the orchestrator (Rust)
cargo clippy --manifest-path orchestrator/Cargo.toml --all-targets -- -D warnings
```

CI runs exactly these steps from [.buildkite/jobs/check.sh](.buildkite/jobs/check.sh) and [.buildkite/jobs/orchestrator.sh](.buildkite/jobs/orchestrator.sh), plus `npm audit` for runtime dependencies. Run them before you push. [README.md](README.md#develop) shows how to start the UI and the orchestrator locally.

## Package a CLI version

For a local tarball, start with `npm ci`, then run `npm pack`. Packing builds the CLI and web app before creating the archive.

Merge the changes and the version bump to `main` first. Update `package.json` and the lockfile with `npm version <version> --no-git-tag-version` and set the same version in `src/cli.ts` and `src/server/mcp.ts`. Build releases only from merged source on `main`. Keep the active GitHub branch ruleset for `cli-v*` that restricts updates and deletions with no bypass actors. This still allows creating a branch for a new version.

In a clean checkout with Node 24, build from the merged commit for that version. The commands below use the current tip of `main`. If `main` has moved on, use the commit that merged the release instead and keep the ancestry check.

```bash
git fetch origin main
git switch --detach origin/main
source_sha=$(git rev-parse HEAD)
git merge-base --is-ancestor "$source_sha" origin/main || exit 1
version=$(node -p "require('./package.json').version")
npm ci
npm run build
package_dir="$(mktemp -d)/package"
bash scripts/package-cli.sh "$package_dir"
ref="refs/heads/cli-v$version"
remote=https://github.com/tobiasosDev/gespann-core.git
bash scripts/verify-cli-release.sh "$source_sha" "$package_dir" "$ref"
git -C "$package_dir" push --force-with-lease="$ref:" "$remote" "$ref:$ref"
bash scripts/verify-cli-release.sh "$source_sha" "$remote" "$ref"
```

Open a follow-up PR that changes the README install line to `npm i -g github:tobiasosDev/gespann-core#cli-v<version>`. CI checks the published version named there and tests the Git package and tarball built from the PR's own source.

## Commits and pull requests

- One topic per PR. Add or change tests with the code.
- Titles and commit subjects follow `type: what changes for the user`, in plain English. Types are `feat`, `fix`, `docs` and `chore`. Examples from the history:
  - `feat: the run page says how long the video on screen is`
  - `fix: the mail address dialog no longer hangs when the mail server does not answer`
- The PR description says what changes for users, how you tested it and anything a reviewer should look at closely. Update the docs in `docs/` and the README when behaviour changes.
- PRs are squash-merged into `main`, so the PR title becomes the commit on `main`.

## What tests your PR

Every PR gets two checks:

- `ci/core`: the build, lint, typecheck and tests above.
- `gespann/verify`: gespann's own acceptance test. It starts a copy of gespann in a sandbox, and an agent clicks through your change and posts its verdict with screenshots on the PR. The copy is defined in [.gespann/](.gespann/) (recipe, fakes, demo projects, [NOTES.md](.gespann/NOTES.md)). When your change needs something the copy does not have, change `.gespann/` in the same PR: the test runs with the `.gespann/` of your PR.

## Pull requests from forks

You do not need write access. Fork the repository, push a branch to your fork and open a PR against `main`. Three things happen that do not happen for branches of this repository:

1. **CI waits for a maintainer.** `ci/core` runs on GitHub Actions for fork PRs. GitHub holds the workflow run until a maintainer starts it.
2. **The acceptance test waits for a maintainer.** `gespann/verify` stays pending with "Waiting for a maintainer: comment /gespann test". A maintainer reads your change and comments `/gespann test`; gespann then tests exactly the commit your PR has at that moment. After a new push it waits again. Fork runs never get the project's keys for outside services, so they test against fakes ([docs/access.md](docs/access.md)).
3. **You sign the CLA once.** A bot asks you to read the [Contributor License Agreement](CLA.md). To sign it, post exactly this sentence as a comment of its own on the PR, with nothing else in the comment:

   ```text
   I have read the gespann CLA and I hereby sign it.
   ```

   The CLA lets TecMinds GmbH distribute your contribution under the project's licenses and in the hosted service at gespann.app. You keep the copyright to your work.

When the checks are green, a maintainer reads the change and merges it or asks for changes.

## Never post secrets or customer data

Issues, PRs, commits, logs and screenshots in this repository are public. Do not put API keys, tokens, passwords, customer names, customer data or anything from a private repository in them. Replace such values with placeholders before you paste a log. If you posted a secret by mistake, revoke it first, then tell us.

Found a security problem? Do not open an issue: see [SECURITY.md](SECURITY.md).
