# gespann

Acceptance testing for pull requests.

For every PR, gespann:

1. starts a production-near copy of your app in a sandbox,
2. lets a tester click through the change, on your own agent account or key,
3. posts the verdict on the PR as the check `gespann/verify`.

Optional alongside checks never hold up the verdict.

## Quick start

Most teams use the hosted service at [app.gespann.app](https://app.gespann.app). Two agents take part, and they are not the same:

- **The tester** is gespann's agent. It runs in a sandbox, on your own account (a ChatGPT plan, Claude Code, Copilot, Grok or an OpenRouter key), and clicks through each PR. You connect it once in **Settings**.
- **Your coding agent** (for example Claude Code or Codex) writes the code. It reads gespann's results over MCP and fixes what the tester found. It never runs the tests itself.

| Step | Who | How long | When it worked |
|---|---|---|---|
| 1. Sign in at [app.gespann.app](https://app.gespann.app) with GitHub. | anyone | a minute | You land on *Add project*. **Projects** shows the checklist *Get your first verdict*. |
| 2. Choose a plan in **Settings** for a private repository or a Mac (iOS) project. Your first plan starts with a trial: it needs a card and renews unless you cancel. Public repositories get free Linux jobs each month. Numbers: [pricing](https://gespann.app/#pricing). | the person who adds the repository | a few minutes | **Settings** shows your plan. |
| 3. Connect a tester in **Settings**. Paste a key, or sign in with a device code: gespann starts a sign-in sandbox, shows a link and a code, and you confirm it in the browser. | each person who adds repositories | about a minute for the code; it expires after 15 minutes | The tester shows as connected. |
| 4. Install the GitHub App on the account that owns the repository, and pick the repositories. | someone allowed to install GitHub Apps on that account | a minute | The checklist says *Installed on* that account. |
| 5. Add a repository. | a GitHub admin of that repository | a minute | The setup starts on its own. |
| 6. Wait for the setup. The tester reads the repository and writes a [recipe](docs/recipe.md) that starts a production-near copy of your app. A committed `.gespann/verify.yml` is used as it is. | nobody: it runs on its own | can take up to an hour. The setup agent writes the recipe for at most 120 minutes; checking the copy and stopping it can take longer. | The project page says *Ready to test*. |
| 7. Select **Start testing pull requests** on the project page. | the project creator or a repository admin | a click | The next PR gets the check `gespann/verify`, with the verdict after several minutes. |
| 8. Connect your coding agent over MCP: [Agents and MCP](#agents-and-mcp). | each developer | a minute | Your agent can call `get_run` for a PR. |

gespann then tests PRs that match the project's branch, path and label rules. Ordinary drafts are skipped, and [fork rules](#pull-requests-from-forks) also apply.

Or let your coding agent do steps 3 to 7: it asks you only for what needs your browser. See [Agents and MCP](#agents-and-mcp).

Something did not work? See [troubleshooting](docs/troubleshooting.md).

## Daily routine

Once a project tests PRs, you rarely need to open the app.

| What arrives | Where |
|---|---|
| The verdict PASS, FAIL, BLOCKED or SKIP | the check `gespann/verify` on the PR |
| What the tester checked, with screenshots and a short video or GIF | a comment on the PR, updated for each new head. On a public repository, a run with tracker issue goals shows only the outcome and the linked issues' keys and titles there by default; open the run page for the proof. |
| The result for your coding agent, to fix and show you | MCP (`get_run`), when the agent follows the `gespann` skill |
| A test you ask for, with a goal in your words | comment `/gespann prove <what to prove>` on the PR; gespann answers at once with the run's link, and the tester checks your goal next to the diff and the PR text |
| Mail when the setup fails or PRs repeatedly cannot be tested | your inbox; choose which mails in **Settings** |
| The weekly report: PRs tested, verdicts, why runs failed or were blocked | the project's **Weekly report** page, and a Monday mail to the project owner for projects with tests or merged PRs that week (on by default, off in **Settings**) |

**Solo developer.** Your coding agent opens a PR and waits for gespann. On FAIL it fixes the bug and pushes; on BLOCKED it fixes the recipe, not the product. Then it shows you the result with the tester's screenshots in the chat. You read that and merge.

**Team lead.** Agents and developers open PRs. Before you merge, read the PR comment (or the run page, where the comment withholds proof): what was tested, the screenshots, and whether a BLOCKED result is a gap in the test copy. Turn on the [merge gate](#what-you-get) to keep failed PRs in draft. Once a week, read the weekly report to see where the test copy still lacks something.

## Contents

- [Daily routine](#daily-routine)
- [How it works](#how-it-works)
- [When a PR is tested](#when-a-pr-is-tested)
- [What the tester checks](#what-the-tester-checks)
- [What you get](#what-you-get)
- [Agents and MCP](#agents-and-mcp)
- [Pull requests from forks](#pull-requests-from-forks)
- [Troubleshooting](docs/troubleshooting.md)
- [Lite: local, for individuals](#lite-local-for-individuals)
- [CLI](#cli)
- [Stop hook](#stop-hook)
- [Examples and versions](#examples-and-versions)
- [Develop](#develop)
- [Run your own instance](#run-your-own-instance)
- [License](#license)

## How it works

### Your agent, your account

The tester runs on your own account, so gespann sends no model bill. Pick one:

| Agent | Account |
|---|---|
| Codex | your ChatGPT plan (`codex login --device-auth`), or OpenRouter with a model that supports tools and images (your OpenRouter key) |
| Claude Code | an Anthropic API key, or the `claude setup-token` token of a Claude Pro or Max plan |
| GitHub Copilot CLI | a GitHub token of an account with Copilot |
| Grok CLI | an xAI API key |

- Claude Code, Copilot and Grok report failures of optional MCP integrations in the tester log and keep the test result.
- Required browser tools: [tester setup](docs/models.md#bringing-another-tester).
- Codex and Grok steps use an access-only copy of a connected login. The orchestrator renews it before a step starts: [tester credentials](docs/access.md).

### Sandboxes

- Projects can reuse sandbox capacity between jobs.
- Parallel PR tests use separate sandbox slots. Run data is pruned when a slot is reused.
- **Settings** shows your running sandboxes and your sandbox time per month. You can lower how many jobs run at once.
- PRs waiting for upstream CI leave sandbox lanes free for ready jobs.
- A cancelled or superseded run frees its lane within seconds, also when the sandbox service stops answering. Its sandbox returns to the project once its stop is confirmed. Until then, other runs use another sandbox; the next run of the same PR first waits up to 20 seconds for it.

### The environment recipe

- gespann validates and runs the recipe in `.gespann/verify.yml` from the first test.
- No recipe yet? The selected tester can generate one during setup.
- `gespann verify prepare|finish` bounds startup and gives each cleanup command time to stop the copy.
- Before testing, gespann checks that the copy answers and its declared health probes pass.
- Setup and repair can verify a seeded login and a representative flow with a recipe command. Without one, an HTTP entry page must return 2xx or 3xx.

Details: [docs/recipe.md](docs/recipe.md).

### Recipe repair

If a recipe step fails or the test copy never becomes ready, the selected agent can inspect the setup log, repair the recipe and run the full PR test. When the tester finds a gap later, only the blocked checks need a retry. Both paths share one repair attempt per run.

1. The retest runs on the same verified merge.
2. If gespann cannot restore that merge, the first result stands.
3. A fix that does not work is rolled back.

- Change a repository-owned recipe through a PR. Data only one PR's test needs is still set up for that run.
- Repair starts only after the copy confirms teardown.
- If a sandbox cannot be cleaned up, gespann retries in the background and can replace it once the provider deletes it. On SSH, the affected project waits for cleanup.

### Building blocks and outside services

- **Building blocks:** a database, Redis, a mail inbox and an OAuth sign-in provider start from one line in the recipe (`uses: [postgres, mail]`). The **Setup** page chooses which ones a project uses: [docs/kits.md](docs/kits.md).
- **Outside services** (a payment provider, a third-party account, a Mac) run as fakes, and the run says so. Store a key on the **Setup** page. Runs use the access rules on the default branch, the list a project manager approved, or the exact PR commit a manager approves, never the PR's own: [docs/access.md](docs/access.md).
- **Recorded answers:** outside APIs can replay recorded answers. This includes eligible answers from the first attempt when a recipe repair retries the test: [service access and replay](docs/access.md#recorded-answers-gespanns-proxy-for-http-apis).

### Access

- Repository access controls who can view proof, run tests and change setup. Existing sessions check missing permissions with GitHub on first use: [project roles](docs/access.md#project-roles).
- Direct GitHub checkouts use a fresh read-only token for the repository under test. gespann requests revocation before running the recipe: [checkout access](docs/access.md#github-checkout), [proxy, CA and mirror settings](docs/self-host.md#github-checkout-transport).
- Run text filters credentials. Keep credentials out of the screens used for proof.

## When a PR is tested

- **Project rules:** PRs that match the project's branch, path and label rules. Ordinary drafts are skipped; drafts can be tested on request.
- **Path triggers** still test eligible PRs when GitHub's file list is incomplete, and explain why in the run log.
- **CI fails first:** gespann waits for a successful CI retry on the same PR, then starts a fresh acceptance test.
- **Target branch changed:** the earlier result is invalid. If the new target qualifies, gespann starts a fresh test.
- **CI reads** share results for the same commit and pause when GitHub rate limits the installation. A cooldown can hold a run for up to one hour from when it was queued.
- **A stalled GitHub response** times out, so later actions on the PR can proceed.

### PR commands

Post each command as its own comment.

| Command | What it does |
|---|---|
| `/gespann test` | On a branch in the same repository: tests the current head, no SHA needed |
| `/gespann prove <goal>` | Tests the current head and checks the goal (optional, one sentence) next to the diff and PR text; replies at once with the run's link. At most 3 runs per head; a fork's head needs `/gespann test <full commit SHA>` first |
| `/gespann test <full commit SHA>` | Approves exactly that commit of a fork PR for testing |
| `/gespann approve <full commit SHA>` | Merge override; always needs the SHA |

If an authorized command is incomplete or names a stale commit, gespann replies with the command for the current head.

## What the tester checks

### The PR's goal, from issues

Issues set the goal when the PR references them (`Fixes #12`, `Fixes ENG-123`), or when Linear attaches the PR to an issue.

1. Connect Linear or Jira in **Settings**.
2. Allow team, project or Confluence space keys in **Setup → Tracker access**.

- Upgrades carry over Jira project keys used in the repository's recent runs.
- Fork PRs use GitHub context alone.
- Private repositories show full test details and proof on GitHub. On public repositories, the owner can opt in to showing these for tracker-backed runs.

Details: [issue and tracker settings](docs/recipe.md#issue-goals-and-tracker-access).

### Target images

When the PR text or a linked GitHub, Linear or Jira issue shows how the result should look (a mockup, a design, a screenshot marked "expected"), the tester compares the copy with it. A PR that looks different fails.

- The run page and the PR comment show each target image next to the same view in the copy.
- Private tracker images used on a public repository are temporary and are deleted when the job ends.
- Other images (a bug's screenshot, the author's own screenshots) are named but do not count.
- On by default. Turn it off with *Target images* on the project page.

### Before and after

When the PR changes what a person sees, the PR comment and the run page show up to two checks before and after: the base branch without the PR next to the PR.

- The tester picks the checks (passed focus checks whose change shows on screen). The base copy then takes the same steps and screenshots the same place.
- When only before pictures remain, a passing PR gets its verdict first. The sandbox stays busy while the base copy starts and the tester takes the pictures. They appear on the run page and in the current PR comment when ready.
- If the base comparison can affect the verdict, for example to confirm a failure or measure a speed change, the verdict waits for it.
- MCP `get_run` returns it as `before` on the check and in `show_user.screenshots`.

### Feature flags

Feature flags the PR touches are tested off and on.

- A flag the copy never switched on makes the run BLOCKED instead of PASS or SKIP, with the `flags.switch` the recipe needs.
- Exception: the tester names a reason (an operator setting, a removed flag, no user impact, or ordinary code the scanner mistook for a flag) and quotes the line of the PR's diff that shows it.
- When a service gespann started exits during or after a flag switch, the PR comment and the run page say so in a note. The result does not change.

### Checks and results

- Every started check and every check in the final plan needs a result under its original ID, even if the progress file is removed.
- Testers can reword checks in the verdict. Older testers can omit IDs, but still need matching results for completed checks.
- A failed check blamed on the base branch still counts against the PR if teardown prevents a test on the base branch.
- A check of what the PR changes (a focus check) is blamed on the base branch only when it failed at a step the PR does not reach, before the change could show, and failed the same way there. When no other focus check passed, the run is BLOCKED: the change could not be shown.
- A check that fails on a server error (HTTP 5xx) quotes the error line from the copy's server log.

### Screen sizes

- For tests with several screen sizes, the run page and PR comment can show screenshots and recordings for each size.
- The videos follow the mirror layout and keep the full screen when the crop is unknown.
- The run page and PR comment report those sections and any missing size videos.
- Lite sizes its display for the screen sizes configured on the project.

### PDD Kit report

A project that writes PDD Kit plans or research reports can name one in the recipe (`pdd:`). The tester may then add a browser check of an assumption the report leaves open. The run page, the PR comment and MCP show the report's state and those checks. It is advisory, gives no formal guarantee and never changes a result by itself: [docs/recipe.md](docs/recipe.md#pdd-kit-report).

## What you get

- **The run page** opens with what the PR is about in plain words, a short video of the change, and one line per change that says whether it works and plays the video from its moment. The checks, the test setup and the log are folded below.
- **Evidence:** when available, screenshots and a recording on the run page. The PR comment can also link to the recording or show a short GIF.
- **Merge gate:** PRs labeled `gespann` on selected branches stay in draft until the test passes or an authorized person releases them. Switching the merge gate off releases failed checks on open PRs and keeps the test results. How to release a held PR: [troubleshooting](docs/troubleshooting.md#the-merge-gate-holds-a-pr-as-draft).
- **Runs page:** reopened PRs return to the active list. A periodic sync catches missed events.
- **Run timing:** the run page shows where each attempt spent its time. The weekly report shows median and p90 push-to-verdict time.
- **Webhook:** a project can send a signed JSON summary to your address when a run fails, is blocked or passes, to post it into chat or open a ticket: [docs/webhooks.md](docs/webhooks.md).
- **Weekly report:** the project's Weekly report page shows test activity, verdicts and why runs failed or were blocked, as described in [docs/measure.md](docs/measure.md). Monday emails need activity, configured mail delivery, and an owner with an email address. They are on by default; the owner can turn them off in **Settings**.

### Overview

**Overview**, at the top of the sidebar, shows what gespann found across every project you can see, for the last 4, 12 or 26 weeks: real bugs found, PRs tested, verdicts, and FAIL verdicts that no later run passed yet (*still failing*). A chart compares real bugs with environment gaps per week. A table lists each project and links to its weekly report. The latest real bugs link to their runs. Every share shows its total (`3 / 20`). A FAIL becomes a real bug only after a later commit of the same PR passes. The rules are in [docs/measure.md](docs/measure.md). Coding agents read the same numbers with the MCP tool `get_stats`, or through `GET /api/overview?weeks=`.

### Release notes

Pick a period on a project's Release notes page.

- Tested changes can include screenshots and short videos when available. Untested and skipped PRs appear under other changes.
- Only merges from the project's connected GitHub repository are included.
- Screenshots and video come from a test of the merged PR's head commit and target branch. Without verified test evidence for that merge, the notes list the PR by title.
- Your agent rewrites the tester's notes for your users and picks the screenshots that show each change. You edit, then publish a public page or copy it as Markdown.
- The media are copied into the notes, so they stay after [run media retention](docs/self-host.md) clears the original files.

How pilots count results: [docs/measure.md](docs/measure.md).

## Agents and MCP

Your coding agent reads results over MCP: status, issues, the review, and any available screenshots or recording.

```bash
claude mcp add --transport http gespann https://app.gespann.app/mcp   # then /mcp → gespann → Authenticate
codex mcp add gespann --url https://app.gespann.app/mcp && codex mcp login gespann
```

Cursor reads remote MCP servers from `.cursor/mcp.json` in your project, or `~/.cursor/mcp.json` for every project:

```json
{ "mcpServers": { "gespann": { "url": "https://app.gespann.app/mcp" } } }
```

Any other MCP client connects to the same URL over Streamable HTTP. It signs in with OAuth 2.1 (dynamic client registration, PKCE), or sends a token as `Authorization: Bearer <token>`.

Sign in once in the browser (OAuth), or use a token from **Settings → Agent access**. The first-run checklist on **Projects** links there too.

What the agent can do:

- **Read** every run's result.
- **Rerun** a PR, e.g. after a run failed on something outside the PR. At most 3 runs of the same commit.
- **Wait without `gh`:** while a run is queued or running, `get_run` returns `wait` with how long this project's runs usually take and when to ask again. A host with its own PR watcher uses that instead.
- **Follow the `gespann` skill:** after a PR it waits for the result, fixes what the tester found, and shows you the result with the tester's screenshots in the chat, so you do not have to open GitHub. The skill comes over the MCP skills extension, or as the resource `skill://gespann/SKILL.md` for other clients.
- **Set gespann up:** ask it to "set up gespann for this repo". It calls `setup_status` and follows the next step: it sends you the link that installs the GitHub App, signs in your tester (Codex, Copilot or Grok) with a link and code you confirm in the browser, adds the repository, follows the preparation and, once the copy runs, turns on PR testing.

For setup, approve read and write access during sign-in, or use a personal token. If authorization omits scope, it inherits the client's registered scope. Registration defaults to read and write access.

What it cannot do:

- Cancel runs.
- Switch PR testing off. That stays with you, on the project page.
- Approve things for you. Exception: when an agent adds or prepares a project you manage that has no approved key list, that setup's list counts as approved by you.
- Handle keys. Keys (Claude Code, OpenRouter, outside services) never go through the chat: you paste them in **Settings** or on the project page.

## Pull requests from forks

Fork PRs are tested on [eligible sandbox providers](docs/self-host.md#pull-requests-from-forks).

1. Every new head waits until a repository writer or project creator reads it.
2. gespann scans the diff for code that reaches for sign-ins and keys, and shows the maintainer what to read closely.
3. The maintainer comments `/gespann test <full commit SHA>`. The check shows the exact command. This approves exactly that commit.

Fork runs never get the project's keys. They run in a fresh sandbox that is deleted afterwards, and outside services always run as fakes. What the waiting check says: [troubleshooting](docs/troubleshooting.md#pull-requests-from-forks).

Details: [docs/access.md](docs/access.md#pull-requests-from-forks).

## Lite: local, for individuals

No GitHub App allowed, or everything should stay on your laptop? Lite runs gespann on your machine with Docker.

```bash
gespann lite start
claude mcp add --transport http gespann http://localhost:3737/mcp
```

`gespann lite start` waits for the UI and orchestrator to be ready. Run it again to recover an interrupted start. The local sandbox includes the runner and its recipe reference.

1. Your coding agent commits a change.
2. It calls the MCP tool `verify` with the repository path, branch and a short summary.
3. gespann tests the branch merged onto its base in a local sandbox, with the same tester and recipe, and screenshots and recording when available.
4. The agent reads the verdict over MCP.

Limits: one user, one test at a time, no PR check or comment. Details: [docs/lite.md](docs/lite.md).

## CLI

Install the CLI with Git and Node 22.18 or newer:

```bash
git clone https://github.com/tobiasosDev/gespann-core.git && (cd gespann-core && npm ci && npm run build && archive=$(npm pack --ignore-scripts --silent) && npm install -g "./$archive")
gespann --help
```

- For a GitHub npm install, npm 12 requires `--allow-git=root`.
- The npm registry package named `gespann` is from the archived CLI.

In the repository where you want the stop hook:

```bash
gespann init          # installs the stop hook for Claude Code and Codex
gespann status        # which hooks are installed
gespann recipe        # validate .gespann/verify.yml and print the run plan
gespann uninstall     # remove gespann's hooks, keep all others
```

- `init` merges one `Stop` hook into `.claude/settings.json` and `.codex/hooks.json`. Your other hooks stay.
- If a teammate has no `gespann` installed, the hook does nothing.
- Codex runs new project hooks only after you trust them: open Codex in the repo and run `/hooks` once.

## Stop hook

At each stop, the hook runs gespann's stop checks. If a check returns a reason, the agent gets it as its next prompt. This happens at most twice per session, so a check that cannot pass never traps the agent. Hook errors go to `<git-common-dir>/gespann/errors.log` and never break the agent.

## Examples and versions

- Example recipes: a [static site](docs/examples/static-site.md) to try with Lite or a GitHub PR, a [Next.js app with Postgres](docs/examples/nextjs-postgres.md), an [app with sign-in and mail](docs/examples/oauth-mail.md), and an [app with Redis and a background worker](docs/examples/redis-worker.md).
- Changes by version: [changelog](CHANGELOG.md).
- Up to `v0.2.0`, gespann was a rule loop (observe sessions, propose and approve versioned rules, measure them in a trial). That code is archived at the tag [`v0.2.0`](https://github.com/tobiasosDev/gespann-core/tree/v0.2.0). `gespann init` removes the hooks it installed.

## Develop

gespann has two parts. Both share the database under `DATA_DIR`: [docs/orchestrator.md](docs/orchestrator.md).

- **UI** (TypeScript): serves the web app, MCP and the GitHub webhook.
- **Orchestrator** (Rust, `orchestrator/`): runs every job in the sandboxes.

```bash
npm install
npm run check    # typecheck (server + web) and tests (node --test, Node ≥ 22.18)
npm run build    # server to dist/, React app to dist/web
DATA_DIR=.data node src/bin.ts serve   # the UI on http://localhost:3000
cargo test --manifest-path orchestrator/Cargo.toml   # the orchestrator (Rust), which runs the jobs
DATA_DIR=.data SANDBOX_PROVIDER=docker SANDBOX_IMAGE=… cargo run --manifest-path orchestrator/Cargo.toml
```

### Local secrets and binding

- Development listens on loopback by default.
- On first start, the UI or orchestrator creates `.session-secret` beside the database, and both reuse it. Keep this file with the database.
- Upgrading a local checkout that used the old default? Reconnect any accounts or keys it stored before.
- For a public URL or another interface, set `BIND_HOST` as needed and give both processes the same unique `SESSION_SECRET` of at least 32 characters.

### Orchestrator behavior

- One orchestrator at a time holds the queue for a database.
- Unreachable sandbox providers are retried independently, so healthy queues can start.
- Jobs can start in free sandbox slots while other jobs await recovery.
- An interrupted job restarts on a fresh sandbox if its original disk or an unconfirmed process start cannot be verified.
- Docker and SSH allocations can be recovered after an interrupted create.
- Server modules can read each job's confirmed sandbox intervals separately from its total elapsed time.

### Contributing

- Container builds use reviewed image and tool pins: [refresh build inputs](CONTRIBUTING.md#refresh-build-inputs).
- Contributions are welcome, also from forks: [CONTRIBUTING.md](CONTRIBUTING.md).
- Report security problems privately: [SECURITY.md](SECURITY.md).

## Run your own instance

To run Gespann Core on your own machines, see [docs/self-host.md](docs/self-host.md).

You need:

- a public HTTPS URL,
- your own GitHub App, with the Repository event enabled so projects follow repository renames and transfers,
- a sandbox host with Docker or SSH access,
- for UI checks: a desktop with Chrome and `ffmpeg` on that host.

Good to know:

- You keep it updated and running.
- During a GitHub outage, previously confirmed results stay readable for up to one hour after the last successful access check. Project writes still need a current check.
- If SSH cleanup fails repeatedly, the affected project's runs fail with [steps for the operator](docs/self-host.md#how-a-project-works).
- For iOS tests, a [shared Mac over SSH](docs/self-host.md#macos) runs one job at a time. Use a remote sandbox service with isolated simulators for parallel runs.
- You can [rotate the instance secret](docs/self-host.md#rotate-the-instance-secret) and optionally sign out all browser sessions.

We support the hosted service only. Self-hosted instances get no help with setup or operation. Bug reports are welcome when they also happen on [app.gespann.app](https://app.gespann.app).

## License

Gespann Core is source available under the [Functional Source License](LICENSE) (FSL-1.1-ALv2, Apache-2.0 future license).

- The license permits use, modification, redistribution and self-hosting for permitted purposes.
- Competing use means making the software available to others in a commercial product or service that substitutes for it or a covered Gespann offering, or offers substantially similar functionality.
- Each FSL release is also available under Apache-2.0 two years after release.
- Versions up to v0.2.0 remain Apache-2.0.

Third-party notices:

- Web bundle: `dist/web/licenses/` (`/licenses/` when served).
- UI and Lite images: the project license at `/app/LICENSE`.
- Orchestrator dependencies: `/usr/local/share/doc/gespann-orchestrator/third-party/` in the orchestrator and Lite images.
- Both images also carry the [Docker CLI license and notice](https://github.com/docker/cli/tree/v28.5.2) in `/usr/local/share/doc/docker-cli/`.
