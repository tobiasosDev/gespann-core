# gespann

Acceptance testing for pull requests.

For every PR, gespann:

1. starts a production-near copy of your app in a cloud sandbox,
2. lets an AI tester click through the change, on your own agent account,
3. posts the verdict with screenshots and a video on the PR, as the check `gespann/verify`.

## Quick start

1. Open [app.gespann.app](https://app.gespann.app) and sign in with GitHub.
2. Connect your agent once in **Settings**.
3. Add a repository.

The agent prepares the environment by itself. From then on, every pull request is tested. Nothing to install or run.

Or let your coding agent do it: connect it over MCP (see [Agents and MCP](#agents-and-mcp)) and ask it to "set up gespann for this repo".

## Contents

- [How it works](#how-it-works)
- [What the tester checks](#what-the-tester-checks)
- [What you get](#what-you-get)
- [Agents and MCP](#agents-and-mcp)
- [Pull requests from forks](#pull-requests-from-forks)
- [Lite: local, for individuals](#lite-local-for-individuals)
- [CLI and stop hook](#cli-and-stop-hook)
- [Develop](#develop)
- [Run your own instance](#run-your-own-instance)
- [License](#license)

## How it works

### Your agent, your account

The tester runs on your own account, so gespann sends no model bill. Pick one:

| Agent | Account |
|---|---|
| Codex | your ChatGPT plan (`codex login --device-auth`), or any OpenRouter model that calls tools and reads images (your OpenRouter key). Which model: [docs/models.md](docs/models.md) |
| Claude Code | an Anthropic API key, or the `claude setup-token` token of a Claude Pro or Max plan |
| GitHub Copilot CLI | a GitHub token of an account with Copilot |
| Grok CLI | an xAI API key |

### Sandboxes

- One sandbox per project. It is kept between jobs, so later PRs start fast.
- Several PRs are tested side by side.
- **Settings** shows your running sandboxes and your sandbox time per month. You can lower how many jobs run at once.

### The environment recipe

- Codex writes a recipe once per repo: [docs/recipe.md](docs/recipe.md). `gespann verify prepare|finish` runs it.
- Building blocks start from one line, e.g. `uses: [postgres, mail]`: a database, Redis, a mail inbox, an OAuth sign-in provider. The **Setup** page picks which ones a project uses: [docs/kits.md](docs/kits.md).
- Outside services (a payment provider, a third-party account, a Mac) run as fakes, and the run says so. Store a key on the **Setup** page, and PRs that change that service's code test the real one: [docs/access.md](docs/access.md).

### Gaps heal themselves

Sometimes the tester is blocked only because the copy lacks something, like a site that was not built or a provider that was not faked. Then:

1. Codex adds the missing part to the recipe.
2. gespann checks the copy and runs the test once more.
3. The PR gets the second result. A fix that does not work is rolled back.

## What the tester checks

### The PR's goal, from linked issues

When a PR resolves issues, the tester reads each one and checks that the PR does what it asks. A missed goal fails the PR.

- GitHub issues of the same repository: `Fixes #12`.
- Linear or Jira issues: `ENG-123` in the branch or title, `Fixes ENG-123` in the description, or (Linear only) the PR attached in Linear.
- Confluence: when a Jira Cloud issue links a Confluence page, the tester reads that page too, with the same Atlassian account.

Connect Linear or Jira in **Settings**:

| Service | Credential |
|---|---|
| Linear | personal API key |
| Jira Cloud | email and API token |
| Jira Server / Data Center | personal access token; gespann must reach it over https. On your own instance inside your network, set `JIRA_ALLOW_PRIVATE=1` |

### Target images

When the PR text or a linked issue shows how the result should look (a mockup, a design, a screenshot marked "expected"), the tester compares the copy with it. A PR that looks different fails.

- The run page and the PR comment show each target image next to the same view in the copy.
- Other images (a bug's screenshot, the author's own screenshots) are named but do not count.
- On by default. Turn it off with *Target images* on the project page.

### Several screen sizes

Several screen sizes are tested at once. The run page and the PR comment show each size on its own: one video per size, and screenshots side by side.

## What you get

- **On each PR:** the check `gespann/verify` and a comment with the verdict, screenshots and a short sped-up GIF of the tester's path (about 16 s, at most 720 px wide and 4 MB).
- **Video:** every run records the tester's screen. Watch it on the run page or via the *Watch* button in the PR comment.
- **Weekly report:** a page per project, and a mail to its owner every Monday. It shows PRs tested, verdicts, and why each FAIL and BLOCKED happened (real bug, environment gap, false alarm), counted as in [docs/measure.md](docs/measure.md).
- **Release notes:** pick a period, and every PR merged in it becomes a feature with its screenshots and video. Your agent rewrites the tester's notes for your users and picks the screenshots. You edit, then publish a public page or copy it as Markdown. The media are copied, so they stay after the runs are deleted.

## Agents and MCP

Your coding agent reads gespann's results over MCP: status, issues, the review, screenshots and the recording of each run.

```bash
claude mcp add --transport http gespann https://app.gespann.app/mcp   # then /mcp → gespann → Authenticate
codex mcp add gespann --url https://app.gespann.app/mcp && codex mcp login gespann
```

Sign in once in the browser (OAuth), or use a token from **Settings → Agent access**.

What the agent can do:

- **Read** every run's result.
- **Rerun** a PR, e.g. after a run failed on something outside the PR. At most 3 runs of the same commit.
- **Follow the `gespann` skill:** after a PR it waits for the result, fixes what the tester found, and shows you the result with screenshots in the chat. The skill comes over the MCP skills extension, or as the resource `skill://gespann/SKILL.md`.
- **Set gespann up:** it calls `setup_status` and follows the next step. It sends you the GitHub App install link, signs in your tester (Codex, Copilot or Grok) with a link and code you confirm, adds the repo, follows the preparation and turns on PR testing.

What it cannot do: cancel, approve, or switch PR testing off (that stays with you, on the project page). Keys (Claude Code, OpenRouter, outside services) never go through the chat: you paste them in **Settings** or on the project page.

## Pull requests from forks

- **Author has access to the repository:** the PR is tested on its own.
- **Anyone else:** it waits until a maintainer reads it and comments `/gespann test <full commit SHA>`. The check shows the exact command. This approves exactly that commit.
- Before that, gespann scans the diff for code that reaches for sign-ins and keys, and shows the maintainer what to read closely.
- Fork runs never get the project's keys. They run in a fresh sandbox that is deleted afterwards, and outside services always run as fakes.

Details: [docs/access.md](docs/access.md#pull-requests-from-forks).

## Lite: local, for individuals

No GitHub App allowed, or everything should stay on your laptop? Lite runs gespann on your machine with only Docker.

```bash
gespann lite start
claude mcp add --transport http gespann http://localhost:3737/mcp
```

1. Your coding agent commits a change.
2. It calls the MCP tool `verify` with the repository path, branch and a short summary.
3. gespann tests the branch merged onto its base in a local sandbox: same tester, recipe, screenshots and recording.
4. The agent reads the verdict over MCP.

Limits: one user, one test at a time, no PR check or comment. Details: [docs/lite.md](docs/lite.md).

## CLI and stop hook

```bash
npm install -g github:tobiasosDev/gespann-core
cd your-repo
gespann init          # installs the stop hook for Claude Code and Codex
gespann status        # which hooks are installed
gespann recipe        # validate .gespann/verify.yml and print the run plan
gespann uninstall     # remove gespann's hooks, keep all others
```

- `init` merges one `Stop` hook into `.claude/settings.json` and `.codex/hooks.json`. Your other hooks stay.
- If a teammate has no `gespann` installed, the hook does nothing.
- Codex runs new project hooks only after you trust them: open Codex in the repo and run `/hooks` once.

At each stop, the hook runs gespann's stop checks. If a check returns a reason, the agent gets it as its next prompt. This happens at most twice per session, so a check that cannot pass never traps the agent. Hook errors go to `<git-common-dir>/gespann/errors.log` and never break the agent.

### Earlier versions

Up to `v0.2.0`, gespann was a rule loop (observe sessions, propose and approve versioned rules, measure them in a trial). That code is archived at the tag [`v0.2.0`](https://github.com/tobiasosDev/gespann-core/tree/v0.2.0). `gespann init` removes the hooks it installed.

## Develop

gespann has two parts. Both share the database under `DATA_DIR`: [docs/orchestrator.md](docs/orchestrator.md).

- **UI** (TypeScript): serves the web app, MCP and the GitHub webhook.
- **Orchestrator** (Rust, `orchestrator/`): runs every job in the sandboxes.

```bash
npm install
npm run check    # typecheck (server + web) and tests (node --test, Node ≥ 22.18)
npm run build    # server to dist/, React app to dist/web
DATA_DIR=.data node src/bin.ts serve   # the UI on http://localhost:3000
cargo test --manifest-path orchestrator/Cargo.toml
DATA_DIR=.data SANDBOX_PROVIDER=docker SANDBOX_IMAGE=… cargo run --manifest-path orchestrator/Cargo.toml
```

Contributions are welcome, also from forks: [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately: [SECURITY.md](SECURITY.md).

## Run your own instance

The source is public, so you can run gespann yourself: [docs/self-host.md](docs/self-host.md).

You need:

- a public HTTPS URL,
- your own GitHub App,
- a sandbox host with Docker or SSH access,
- for UI checks: a desktop with Chrome and `ffmpeg` on that host.

You keep it updated and running. We support the hosted service only: self-hosted instances get no help with setup or operation. Bug reports are welcome when they also happen on [app.gespann.app](https://app.gespann.app).

## License

[FSL-1.1-ALv2](LICENSE) (Functional Source License, Apache-2.0 future license). Use, change and self-host gespann freely, but don't offer it as a competing service. Each version becomes Apache-2.0 two years after its release. Versions up to v0.2.0 remain Apache-2.0.
