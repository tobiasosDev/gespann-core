# gespann

Acceptance testing for pull requests. Gespann starts a production-near copy of your app in a sandbox, a tester runs on your own agent account or key, and the verdict lands on the PR as the check `gespann/verify`. Optional alongside checks never hold up the verdict.

**Start at [app.gespann.app](https://app.gespann.app):** sign in with GitHub, connect your agent once in Settings, add a repository. Once the environment is ready, select **Start testing** on the project page to test PRs that match the project's branch, path and label rules. Ordinary drafts are skipped, and fork rules also apply.

- Sandboxes: projects can reuse sandbox capacity between jobs. Parallel PR tests use separate sandbox slots. Sandbox run data is pruned when a slot is reused. Settings shows your running sandboxes and your sandbox time per month, and lets you run fewer jobs at once. PRs waiting for upstream CI leave sandbox lanes free for ready jobs. A cancelled or superseded run frees its lane within seconds, also when the sandbox service stops answering. Its sandbox returns to the project once its stop is confirmed; until then the next run uses another sandbox.
- Agent: Codex on each user's own ChatGPT plan (`codex login --device-auth`) or via OpenRouter with a model that supports tools and images (the user's OpenRouter key); or Claude Code (an Anthropic API key or the `claude setup-token` token of a Claude Pro or Max plan), the GitHub Copilot CLI (a GitHub token of an account with Copilot) or the Grok CLI (an xAI API key). Every option runs on the user's own account, so there is no model bill from gespann.
  Claude Code, Copilot and Grok report failures of optional MCP integrations in the tester log and keep the test result. See [tester setup](docs/models.md#bringing-another-tester) for required browser tools.
- Environment: gespann validates and runs the recipe committed in `.gespann/verify.yml` from the first test. Repositories without one can use a recipe the selected tester generates during setup. `gespann verify prepare|finish` bounds startup and gives each cleanup command time to stop the copy. It checks that the copy answers and its declared health probes pass before testing. Setup and repair can verify a seeded login and a representative flow with a recipe command. Without one, they require an HTTP entry page to return 2xx or 3xx. See [docs/recipe.md](docs/recipe.md).
- Recipe repair: if a clean run identifies a gap in the test copy, the selected tester can fix a generated recipe and retry the blocked checks. The retest runs on the same verified merge. If gespann cannot restore it, the first result stands. A fix that does not work is rolled back. Change a repository-owned recipe through a PR; data only one PR's test needs is still set up for that run. Repair starts only after the copy confirms teardown. If a sandbox cannot be cleaned up, gespann retries in the background and can replace it once the provider deletes it. On SSH, the affected project waits for cleanup.
- CI reads share results for the same commit and pause when GitHub rate limits the installation. A cooldown can hold a run for up to one hour from when it was queued.
- A failed check blamed on the base branch still counts against the PR if teardown prevents a test on the base branch.
- Every started check and every check in the final plan needs a result under its original ID, even if the progress file is removed. Testers can reword checks in the verdict. Older testers can omit IDs, but still need matching results for completed checks.
- Building blocks: a database, Redis, a mail inbox and an OAuth sign-in provider start from one line in the recipe (`uses: [postgres, mail]`), and the Setup page chooses which ones a project uses: [docs/kits.md](docs/kits.md).
- Outside services (a payment provider, a third-party account, a Mac) run as fakes, and the run says so. Store a key on the Setup page. Runs use the access rules on the default branch, the list a project manager approved, or the exact PR commit a manager approves, never the PR's own: [docs/access.md](docs/access.md).
- If CI fails first, gespann waits for a successful CI retry on the same pull request and starts a fresh acceptance test.
- Pull requests from forks on [eligible sandbox providers](docs/self-host.md#pull-requests-from-forks): every new head waits until a repository writer or project creator reads it and comments `/gespann test <full commit SHA>` (the check shows the exact command), which approves exactly that commit. Before that, gespann scans the diff for code that reaches for sign-ins and keys and shows the maintainer what to read closely. Fork runs never get the project's keys, run in a fresh sandbox that is deleted afterwards, and their outside services always run as fakes: [docs/access.md](docs/access.md#pull-requests-from-forks).
- Changing a pull request's target branch invalidates the earlier result. If the new target qualifies for testing, gespann starts a fresh test. Drafts can be tested on request.
- PR commands: on a branch in the same repository, `/gespann test` tests the current head without a SHA. A merge override always needs `/gespann approve <full commit SHA>`. Post the command as its own comment. If an authorized command is incomplete or names a stale commit, gespann replies with the command for the current head.
- Outside APIs can replay recorded answers, including eligible answers from the first attempt when a recipe repair retries the test. See [service access and replay](docs/access.md#recorded-answers-gespanns-proxy-for-http-apis).
- Issues set the goal when the PR references them, such as `Fixes #12` or `Fixes ENG-123`, or when Linear attaches the PR to an issue. Connect Linear or Jira in Settings, then use **Setup → Tracker access** to allow team, project or Confluence space keys. Upgrades carry over Jira project keys used in the repository’s recent runs. Fork PRs use GitHub context alone. Private repositories show full test details and proof on GitHub. On public repositories, the owner can opt in to showing these for tracker-backed runs. [Issue and tracker settings](docs/recipe.md#issue-goals-and-tracker-access).
- Path triggers test eligible PRs when GitHub's file list is incomplete and explain why in the run log.
- Pictures of the target count: when the PR text or a linked GitHub, Linear or Jira issue shows an image of how the result should look (a mockup, a design, a screenshot marked "expected"), the tester compares the copy with it, and a PR that looks different fails. The run page and the PR comment show each target image next to the same view in the copy. Private tracker images used on a public repository are temporary and are deleted when the job ends. Other images (a bug's screenshot, the author's own screenshots) are named but do not count. On by default; *Target images* on the project page turns it off.
- Feature flags the PR touches are tested off and on. A flag the copy never switched on makes the run BLOCKED instead of PASS or SKIP, with the `flags.switch` the recipe needs, unless the tester names an exception (an operator setting, a removed flag, no user impact, or ordinary code the scanner mistook for a flag) and quotes the line of the PR's diff that shows it. When a service gespann started exits during or after a flag switch, the PR comment and the run page say so in a note, without changing the result.
- Evidence: when available, screenshots and a recording appear on the run page. The PR comment can also link to the recording or show a short GIF. With the merge gate enabled, PRs labeled `gespann` on selected branches stay in draft until the test passes or an authorized person releases them.
- Lite sizes its display for the screen sizes configured on the project. For tests configured with several screen sizes, the run page and PR comment can show screenshots and recordings for each size. The videos follow the mirror layout and keep the full screen when the crop is unknown. The run page and PR comment report those sections and any missing size videos.
- Switching the merge gate off releases failed checks on open PRs while keeping the test results.
- The Runs page restores reopened pull requests to the active list. A periodic sync catches missed events.
- Run timing: the run page shows where each attempt spent its time, and the weekly report shows median and p90 push-to-verdict time.
- Weekly report: the project's Weekly report page shows test activity, verdicts and why runs failed or were blocked, as described in [docs/measure.md](docs/measure.md). Monday emails require activity, configured mail delivery and an owner who opts in and has an email address.
- Release notes: pick a period on a project's Release notes page, and tested changes can include screenshots and short videos when available. Untested and skipped PRs appear under other changes. Your agent rewrites the tester's notes for your users and picks the screenshots that show each change; you edit, then publish a public page or copy it as Markdown. The media are copied into the notes, so they stay after [run media retention](docs/self-host.md) clears the original files.
- Agents read results over MCP: status, issues, the review and any available screenshots or recording. They can also rerun a PR, for example after a run failed on something outside the PR (at most 3 runs of the same commit); they cannot cancel runs. When an agent adds or prepares a project you manage that has no approved key list, that setup’s list counts as approved by you. Other approvals need a person. The server also hands agents the skill `gespann` (over the MCP skills extension, and as the resource `skill://gespann/SKILL.md` for other clients): after a PR the agent waits for the result, fixes what the tester found, and then shows you the result in the chat with the tester's screenshots, so you do not have to open GitHub. Sign in once in the browser (OAuth) or use a token from Settings → Agent access:

  ```bash
  claude mcp add --transport http gespann https://app.gespann.app/mcp   # then /mcp → gespann → Authenticate
  codex mcp add gespann --url https://app.gespann.app/mcp && codex mcp login gespann
  ```
- A stalled GitHub response times out so later actions on the PR can proceed.
- New here? Your coding agent can set gespann up for you over the same MCP connection. Approve read and write access during sign-in, or use a personal token. If authorization omits scope, it inherits the client’s registered scope. Registration defaults to read and write access. Then ask the agent to "set up gespann for this repo": it calls `setup_status` and follows its next step. It sends you the link that installs the GitHub App, signs in your tester (Codex, Copilot or Grok) and gives you a link and a code to confirm in the browser, adds the repository, follows the environment's preparation and, once the copy runs, turns on PR testing (switching it off stays with you, on the project page). Keys (Claude Code, OpenRouter, keys of outside services) never go through the chat: you paste them in Settings or on the project page.
- How pilots count results: [docs/measure.md](docs/measure.md).

Gespann Core is source available under the [Functional Source License](LICENSE) (FSL-1.1-ALv2). The license permits use, modification, redistribution and self-hosting for permitted purposes, and defines competing use as making the software available to others in a commercial product or service that substitutes for it or a covered Gespann offering, or offers substantially similar functionality. Each FSL release is also available under Apache-2.0 two years after release. Versions up to v0.2.0 remain Apache-2.0.

## Release notes

Release notes only include merges from the project's connected GitHub repository. Screenshots and video come from a test of the merged PR's head commit and target branch. If there is no verified test evidence for that merge, the notes list the PR by title.

## Lite: local, for individuals

No GitHub App allowed, or everything should stay on your laptop? `gespann lite start` runs gespann on your machine with Docker and waits for the UI and orchestrator to be ready. Run the same command again to recover an interrupted start. The local sandbox includes the runner and its recipe reference. Your coding agent commits a change and calls the MCP tool `verify` with the repository path, branch and a short summary; gespann tests the branch merged onto its base in a local sandbox, using the same tester and recipe, with screenshots and recording when available, and the agent reads the verdict over MCP. One user, one test at a time, no PR check or comment: [docs/lite.md](docs/lite.md).

```bash
gespann lite start
claude mcp add --transport http gespann http://localhost:3737/mcp
```

## CLI

Install the CLI with Git and Node 22.18 or newer.

```bash
git clone https://github.com/tobiasosDev/gespann-core.git && (cd gespann-core && npm ci && npm run build && archive=$(npm pack --ignore-scripts --silent) && npm install -g "./$archive")
gespann --help
```

For a GitHub npm install, npm 12 requires `--allow-git=root`. The npm registry package named `gespann` is from the archived CLI.

In the repository where you want the stop hook, run `gespann init`. It merges one `Stop` hook into `.claude/settings.json` and `.codex/hooks.json` and leaves your other hooks alone. If `gespann` is not installed on a teammate's machine, the hook does nothing. Codex runs new project hooks only after you trust them: open Codex in the repo and run `/hooks` once.

```bash
gespann status        # which hooks are installed
gespann recipe        # validate .gespann/verify.yml and print the run plan
gespann uninstall     # remove gespann's hooks, keep all others
```

## Stop hook

At each stop the hook runs gespann's stop checks. If one returns a reason, the agent is sent back with it as its next prompt, at most twice per session, so a check that cannot pass never traps the agent. Errors in the hook go to `<git-common-dir>/gespann/errors.log` and never break the agent.

## Examples and versions

Try the [static-site recipe](docs/examples/static-site.md) with Lite or a GitHub PR. See the [changelog](CHANGELOG.md) for changes by version.

Up to `v0.2.0` gespann was a rule loop (observe sessions, propose and approve versioned rules, measure them in a trial). That code is archived at the tag [`v0.2.0`](https://github.com/tobiasosDev/gespann-core/tree/v0.2.0). `gespann init` removes the hooks it installed.

Repository access controls who can view proof, run tests, and change setup. Existing sessions check missing permissions with GitHub on first use. See [project roles](docs/access.md#project-roles).

Codex and Grok steps use an access-only copy of a connected login. The orchestrator handles renewal before a step starts. See [tester credentials](docs/access.md).

## Develop

```bash
npm install
npm run check    # typecheck (server + web) and tests (node --test, Node ≥ 22.18)
npm run build    # server to dist/, React app to dist/web
DATA_DIR=.data node src/bin.ts serve   # the UI on http://localhost:3000
cargo test --manifest-path orchestrator/Cargo.toml   # the orchestrator (Rust), which runs the jobs
DATA_DIR=.data SANDBOX_PROVIDER=docker SANDBOX_IMAGE=… cargo run --manifest-path orchestrator/Cargo.toml
```

Development listens on loopback by default. On first start, the UI or orchestrator creates `.session-secret` beside the database and both reuse it. Keep this file with the database. If you upgrade a local checkout that used the old default, reconnect any accounts or keys it previously stored. To use a public URL or bind the UI to another interface, set `BIND_HOST` as needed and give both processes the same unique `SESSION_SECRET` of at least 32 characters.

The UI (TypeScript) serves the web app, MCP and the GitHub webhook; the orchestrator (Rust, `orchestrator/`) runs every job in the sandboxes. Server modules can read each job’s confirmed sandbox intervals separately from its total elapsed time. Both share the database under `DATA_DIR`. One orchestrator at a time holds the queue for that database. Unreachable sandbox providers are retried independently so healthy queues can start. Jobs can start in free sandbox slots while other jobs await recovery. An interrupted job restarts on a fresh sandbox if its original disk or an unconfirmed process start cannot be verified. Docker and SSH allocations can be recovered after an interrupted create. See [docs/orchestrator.md](docs/orchestrator.md).

Direct GitHub checkouts use a fresh read-only token for the repository under test. Gespann requests revocation before running the recipe. Run text filters credentials. Keep credentials out of the screens used for proof. [Checkout access](docs/access.md#github-checkout) · [Proxy, CA and mirror settings](docs/self-host.md#github-checkout-transport)

Container builds use reviewed image and tool pins. See [Refresh build inputs](CONTRIBUTING.md#refresh-build-inputs).

Contributions are welcome, also from forks: [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately: [SECURITY.md](SECURITY.md).

## Run your own instance

To run Gespann Core on your own machines, see [docs/self-host.md](docs/self-host.md). You need a public HTTPS URL, your own GitHub App, a sandbox host with Docker or SSH access, and for UI checks a desktop with Chrome and `ffmpeg` on that host. You keep it updated and running. During a GitHub outage, previously confirmed results remain readable for up to one hour after the last successful access check. Project writes still require a current check. Enable the GitHub App's Repository event so projects follow repository renames and transfers. If SSH cleanup fails repeatedly, the affected project's runs fail with [steps for the operator](docs/self-host.md#how-a-project-works).

For iOS tests, a [shared Mac over SSH](docs/self-host.md#macos) runs one job at a time. Use a remote sandbox service with isolated simulators for parallel runs.

We support the hosted service only. Self-hosted instances get no help with setup or operation; bug reports are welcome when they also happen on [app.gespann.app](https://app.gespann.app).

## License

[FSL-1.1-ALv2](LICENSE) (Functional Source License, Apache-2.0 future license). Versions up to v0.2.0: Apache-2.0.

Web bundle notices are in `dist/web/licenses/` (`/licenses/` when served). The UI and Lite images carry the project license at `/app/LICENSE`. The orchestrator's dependency notices are under `/usr/local/share/doc/gespann-orchestrator/third-party/` in both the orchestrator and Lite images. Both images also carry the [Docker CLI license and notice](https://github.com/docker/cli/tree/v28.5.2) in `/usr/local/share/doc/docker-cli/`.

Self-hosted operators can [rotate the instance secret](docs/self-host.md#rotate-the-instance-secret) and optionally sign out all browser sessions.
