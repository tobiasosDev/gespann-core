# Contributing to gespann

Thank you for helping. gespann is source available under [FSL-1.1-ALv2](LICENSE). Bug reports, fixes and small improvements are welcome. For a larger change, open an issue first so we can agree on the approach before you spend time on it.

## Set up and run the checks

You need Node 24 (at least 22.18) and Rust with clippy. [rust-toolchain.toml](rust-toolchain.toml) pins the Rust version, so rustup uses it in this repository and new lints in a newer release cannot break the build. Raise the pin in its own change. The CLI docs check reads shell blocks and inline examples. An inline command missing from help gets a warning because prose can mention agent-only commands.

```bash
npm install
npm run check                                        # lint, typecheck (server, web, acceptance fixtures), tests
npm run build                                        # server to dist/, React app to dist/web
node scripts/check-cli-docs.mjs                     # documented commands and flags appear in the built help
cargo test --manifest-path orchestrator/Cargo.toml   # the orchestrator (Rust)
cargo clippy --manifest-path orchestrator/Cargo.toml --all-targets -- -D warnings
```

To run clippy before every push, save this as `.git/hooks/pre-push` and make it executable (optional):

```bash
#!/usr/bin/env bash
exec cargo clippy --manifest-path orchestrator/Cargo.toml --all-targets --locked -- -D warnings
```

Buildkite runs these steps from [.buildkite/jobs/check.sh](.buildkite/jobs/check.sh) and [.buildkite/jobs/orchestrator.sh](.buildkite/jobs/orchestrator.sh), plus a secret scan of new commits and `npm audit` for runtime dependencies. Run them before you push. [README.md](README.md#develop) shows how to start the UI and the orchestrator locally.

The orchestrator suite includes a 15-PR burst through the real webhook and
worker, with local GitHub and sandbox fakes. Run the burst and the independent
owner-limit checks with
`cargo test --manifest-path orchestrator/Cargo.toml --locked github_burst -- --nocapture`.
The database tests check that the candidate query skips an owner at capacity
and that two connections competing for the last slot can claim only one job.
The process test takes about 90 seconds and prints upstream CI wait, sandbox
queue wait, execution time, rate-limit requests and terminal result counts.

`cargo test` runs the six process suites (real server, worker and sandbox fakes) side by side. On a laptop
that load alone can make tests fail with `Timed out waiting for finished job`, `error sending request for url`
or `repository unavailable`, although they pass on Buildkite. When one of those fails locally, run its suite
on its own before you look for a bug:

```bash
cargo test --manifest-path orchestrator/Cargo.toml --locked --test process_integration <suite>
```

The suites are `webhook_to_github`, `github_burst`, `cross_process_migrations`, `mixed_versions`,
`verdict_versions` and `verdict_decisions`. `mixed_versions` needs the previous release:
`scripts/version-matrix.sh` builds it and runs the suite. A test that fails on its own as well is a real failure
([#297](https://github.com/tobiasosDev/gespann-core/issues/297)).

The secret scan uses the pinned base branch's detection policy and ignore rules. It checks
new commits, merge resolutions and the final CI merge for changes introduced by the PR.


## Browser checks

Run the headless Chromium suite after building the app:

```bash
npm ci --prefix .gespann/comment-renderer
PLAYWRIGHT_SKIP_BROWSER_GC=1 npx playwright install --only-shell chromium
npm run build
npm run test:browser
```

Linux hosts also need Chromium's shared libraries. Install them once with
`npx playwright install-deps chromium`. To run one screen and size, use
`npm run test:browser -- --grep "run 375 dark"`.

The suite serves the built app on an ephemeral loopback port with the local
GitHub fixture, seeded demo data and a disposable SQLite database. It checks
rendering, horizontal overflow, Tab reachability and serious or critical axe
violations at 375, 768, 1280 and 1920 px in both themes. Each screenshot goes
to `test-results/browser/` and Buildkite uploads the PNGs as build artifacts.
The run page also opens the seeded recording and checks that Chromium decodes
a frame and the player fits inside the viewport. The suite has a 110-second
time limit.

[The allowlist](test/browser/allowlist.tsv) records one existing axe failure
per line, with tab-separated page, width, theme, rule and element identity.
The identity uses the element's label or text and adds ancestors when needed
to identify it uniquely. Keep the lines sorted. CI reports both new failures
and unused exemptions. When you fix a violation, delete its line.

See [how CI reviews allowlist changes](test/browser/README.md).

## Package a CLI version

For a local tarball, start with `npm ci`, then run `npm pack`. Packing builds the CLI and web app before creating the archive.

Merge the changes and the version bump to `main` first. Update `package.json` and the lockfile with `npm version <version> --no-git-tag-version` and set the same version in `src/cli.ts` and `src/server/mcp.ts`. Build releases only from merged source on `main`. Keep the active GitHub branch ruleset for `cli-v*` that restricts updates and deletions with no bypass actors. This still allows creating a branch for a new version.

With Node 24, check out the merged commit for that version in a clean working tree. Run:

```bash
bash scripts/release-cli.sh <version>
```

Open a follow-up PR with the README install line printed by the script. CI runs the documented install and tests the Git package and tarball built from the PR's own source.

To replay CLA signing locally, download `dist/index.js` from the commit pinned in [.github/workflows/cla.yml](.github/workflows/cla.yml), then run:

```bash
CLA_SIGNER_BUNDLE=/path/to/index.js node --test test/cla-workflow.test.ts
```

The test verifies the bundle checksum and uses a local mock GitHub API. You need Bash and jq.
Both CI jobs use `check.sh` to download the pinned signer and run all three replays. CI fails if the bundle is missing or its checksum differs.

## Commits and pull requests

- One topic per PR. Add or change tests with the code.
- Titles and commit subjects follow `type: what changes for the user`, in plain English. Types are `feat`, `fix`, `docs` and `chore`. Examples from the history:
  - `feat: the run page says how long the video on screen is`
  - `fix: the mail address dialog no longer hangs when the mail server does not answer`
- The PR description says what changes for users, how you tested it and anything a reviewer should look at closely. Update the docs in `docs/` and the README when behaviour changes.
- PRs are squash-merged into `main`, so the PR title becomes the commit on `main`.
- UI changes in `web/` follow [web/DESIGN.md](web/DESIGN.md): tokens, the shared primitives, the outcome words.

## What tests your PR

Every PR gets two checks:

- `ci/core`: the build, lint, typecheck and tests above.
- `gespann/verify`: gespann's own acceptance test. It starts a copy of gespann in a sandbox, and an agent clicks through your change and posts its verdict with screenshots on the PR. The copy is defined in [.gespann/](.gespann/) (recipe, fakes, demo projects, [NOTES.md](.gespann/NOTES.md)). When your change needs something the copy does not have, change `.gespann/` in the same PR: the test runs with the `.gespann/` of your PR.

On a branch PR, the Buildkite **merge conflict with main: rebase needed** job gets its own status when the head conflicts with the pinned base. Rebase onto the target branch and push the result. A retry still uses the same base. The conflict also fails `ci/core`.

If CI fails during checkout, base preparation or pipeline upload, `ci/core` fails and the **Prepare CI** job links to the error. Maintain the `gespann-core` pipeline by copying [.buildkite/bootstrap.yml](.buildkite/bootstrap.yml) into its Buildkite YAML steps editor. The build-wide notification needs to be in the configured YAML before the bootstrap job starts. Keep GitHub's per-job statuses enabled and leave fork PRs on GitHub Actions. After changing the settings, verify on a disposable branch PR that a failed base fetch leaves `ci/core` failed and links to the bootstrap error.

## Pull requests from forks

You do not need write access. Fork the repository, push a branch to your fork and open a PR against `main`. Fork pull requests have these additional checks:

1. **CI waits for a maintainer.** `ci/core` runs on GitHub Actions for fork PRs. GitHub holds the workflow run until a maintainer starts it.
2. **The acceptance test waits for a maintainer.** A maintainer reviews the head and copies the exact `/gespann test <full commit SHA>` command shown on `gespann/verify`. Each new push needs approval. Fork runs use fakes for outside services. See [fork approval and provider rules](docs/self-host.md#pull-requests-from-forks).
3. **You sign the CLA once.** A bot asks you to read the [Contributor License Agreement](CLA.md). To sign it, post exactly this sentence as a comment of its own on the PR, with nothing else in the comment:

   ```text
   I have read the gespann CLA and I hereby sign it.
   ```

   You can sign as soon as you open the PR, even before the bot asks. For PRs with up to 100 commits, the bot posts a green `cla` status once all contributors have signed. If the bot does not record your signature, ask a maintainer on the PR to comment `recheck`.

   The CLA lets TecMinds GmbH distribute your contribution under the project's licenses and in the hosted service at gespann.app. You keep the copyright to your work.

When the checks are green, a maintainer reads the change and merges it or asks for changes.

## Never post secrets or customer data

Issues, PRs, commits, logs and screenshots in this repository are public. Do not put API keys, tokens, passwords, customer names, customer data or anything from a private repository in them. Replace such values with placeholders before you paste a log. If you posted a secret by mistake, revoke it first, then tell us.

For synthetic values in test code, use an unmistakable placeholder. If a test needs a key-like value, prefix it with `GESPANN_FIXTURE_` and use only letters, digits, underscores or hyphens after the prefix. The scan allows this marker for generic API-key findings under `test/`, `tests/`, `orchestrator/tests/`, `.gespann/fakes/` and `.gespann/fixtures/`. Provider-specific secret formats are still scanned there. If a fixture must match a provider's exact format, generate it at test runtime.

Found a security problem? Do not open an issue: see [SECURITY.md](SECURITY.md).

## Refresh build inputs

Run `node scripts/refresh-build-pins.mjs` from the repo root. It resolves the
existing Docker image tags to multi-platform digests, updates sandbox CLI
versions and their npm integrity lock, and refreshes the Docker archive key
checksum. The Grok manifest hashes decompressed executables on Linux and macOS.
Update those four hashes when changing Grok. Review the dated signed Debian
snapshot, Docker package revisions and both Linux browser archive manifests.
The browser installer checks each archive against both the npm-locked browser
revision and its SHA-256. Fixture and Lite builders select the local images
produced from their checkout. External image inputs should use a digest.
When updating Playwright, run the locked CLI's `install --dry-run chromium` for Linux x64 and arm64, update each matching directory, URL and SHA-256 in `lite/sandbox/toolchain/browser-archives.txt`, and build and launch Chromium on both Linux architectures before deployment.
