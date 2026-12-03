# gespann

Acceptance testing for pull requests. For every PR, gespann starts a production-near copy of your app in a cloud sandbox, an agent on your own ChatGPT plan, OpenRouter key, Claude, Copilot or xAI account clicks through the change like a tester, and the verdict with screenshots lands on the PR as the check `gespann/verify`.

**Start at [app.gespann.app](https://app.gespann.app):** sign in with GitHub, connect your agent once in Settings, add a repository. The agent prepares the environment by itself; then every pull request is tested. Nothing to install or run.

- Sandboxes: one per project, kept between jobs, so later PRs start fast; PRs are tested side by side. Settings shows your running sandboxes and your sandbox time per month, and lets you run fewer jobs at once.
- Agent: Codex on each user's own ChatGPT plan (`codex login --device-auth`) or on any OpenRouter model that calls tools and reads images (the user's OpenRouter key); or Claude Code (an Anthropic API key or the `claude setup-token` token of a Claude Pro or Max plan), the GitHub Copilot CLI (a GitHub token of an account with Copilot) or the Grok CLI (an xAI API key). Every option runs on the user's own account, so there is no model bill from gespann.
- Environment: a recipe ([docs/recipe.md](docs/recipe.md)) that Codex writes once per repo; `gespann verify prepare|finish` runs it.
- Gaps heal themselves: when the tester is blocked only because the copy lacks something (a site not built, a provider not faked), Codex adds it to the recipe, the copy is checked, and the test runs once more. The PR gets the second result. A fix that does not work is rolled back.
- Building blocks: a database, Redis, a mail inbox and an OAuth sign-in provider start from one line in the recipe (`uses: [postgres, mail]`), and the Setup page chooses which ones a project uses: [docs/kits.md](docs/kits.md).
- Outside services (a payment provider, a third-party account, a Mac) run as fakes, and the run says so. Store a key on the Setup page and PRs that change that service's code test the real one: [docs/access.md](docs/access.md).
- Pull requests from forks: tested on their own when the author has access to the repository; anyone else's waits until a maintainer reads it and comments `/gespann test <full commit SHA>` (the check shows the exact command), which approves exactly that commit. Before that, gespann scans the diff for code that reaches for sign-ins and keys and shows the maintainer what to read closely. Fork runs never get the project's keys, run in a fresh sandbox that is deleted afterwards, and their outside services always run as fakes: [docs/access.md](docs/access.md#pull-requests-from-forks).
- Issues set the goal: when a PR resolves GitHub issues of its repository (`Fixes #12`), or Linear or Jira issues (`ENG-123` in the branch or title, `Fixes ENG-123` in the description, or for Linear the PR attached in Linear), the tester reads each issue and checks that the PR does what it asks. A missed goal fails the PR. When a Jira Cloud issue links a Confluence page (in its description, or as a linked page in Jira), the tester reads that page too, with the same Atlassian account. Connect Linear (personal API key) or Jira in Settings. Jira Cloud takes an email and API token; a self-hosted Jira Server or Data Center a personal access token, if gespann can reach it over https (on your own instance inside your network, set `JIRA_ALLOW_PRIVATE=1`).
- Pictures of the target count: when the PR text or a linked GitHub, Linear or Jira issue shows an image of how the result should look (a mockup, a design, a screenshot marked "expected"), the tester compares the copy with it, and a PR that looks different fails. The run page and the PR comment show each target image next to the same view in the copy. Other images (a bug's screenshot, the author's own screenshots) are named but do not count. On by default; *Target images* on the project page turns it off.
- Every run comes with a video of the tester's screen, a tab next to the screenshots on the run page and behind the *Watch* button at the top of the PR comment. It opens and ends with a short gespann card. The PR comment also plays the tester's path as a short sped-up GIF (about 16 s, at most 720 pixels wide and 4 MB), so a reviewer sees it without a click.
- Several screen sizes are tested at once, side by side; the run page and the PR comment then show each size on its own: one video per size, and every screenshot cut to its sizes next to each other.
- Weekly report: a project's Weekly report page, and a mail to its owner every Monday, show what gespann did in a week: PRs tested, verdicts, and why each FAIL and BLOCKED happened (real bug, environment gap, false alarm), counted from the runs as [docs/measure.md](docs/measure.md) says.
- Release notes: pick a period on a project's Release notes page, and every PR merged in it becomes a feature with the screenshots and the short video of its test. Your agent rewrites the tester's notes for your users and picks the screenshots that show each change; you edit, then publish a public page or copy it as Markdown. The media are copied into the notes, so they stay after the runs' media are deleted.
- Agents read results over MCP: status, issues, the review, screenshots and the recording of each run. They can also rerun a PR, for example after a run failed on something outside the PR (at most 3 runs of the same commit); they cannot cancel or approve anything. The server also hands agents the skill `gespann` (over the MCP skills extension, and as the resource `skill://gespann/SKILL.md` for other clients): after a PR the agent waits for the result, fixes what the tester found, and then shows you the result in the chat with the tester's screenshots, so you do not have to open GitHub. Sign in once in the browser (OAuth) or use a token from Settings → Agent access:

  ```bash
  claude mcp add --transport http gespann https://app.gespann.app/mcp   # then /mcp → gespann → Authenticate
  codex mcp add gespann --url https://app.gespann.app/mcp && codex mcp login gespann
  ```
- New here? Your coding agent can set gespann up for you over the same MCP connection. Approve read and write access during sign-in (the default when the client requests no scope), or use a personal token. Then ask the agent to "set up gespann for this repo": it calls `setup_status` and follows its next step. It sends you the link that installs the GitHub App, signs in your tester (Codex, Copilot or Grok) and gives you a link and a code to confirm in the browser, adds the repository, follows the environment's preparation and, once the copy runs, turns on PR testing (switching it off stays with you, on the project page). Keys (Claude Code, OpenRouter, keys of outside services) never go through the chat: you paste them in Settings or on the project page.
- How pilots count results: [docs/measure.md](docs/measure.md).

All of gespann's source is public under the Functional Source License (FSL-1.1-ALv2): use, change and self-host it freely, but don't offer it as a competing service. Each version becomes Apache-2.0 two years after its release. Versions up to v0.2.0 remain Apache-2.0.

## Lite: local, for individuals

No GitHub App allowed, or everything should stay on your laptop? `gespann lite start` runs gespann on your machine with only Docker. Your coding agent commits a change and calls the MCP tool `verify` with the repository path, branch and a short summary; gespann tests the branch merged onto its base in a local sandbox, same tester, recipe, screenshots and recording, and the agent reads the verdict over MCP. One user, one test at a time, no PR check or comment: [docs/lite.md](docs/lite.md).

```bash
gespann lite start
claude mcp add --transport http gespann http://localhost:3737/mcp
```

## CLI

```bash
npm install -g github:tobiasosDev/gespann-core
cd your-repo
gespann init          # installs the stop hook for Claude Code and Codex
```

`init` merges one `Stop` hook into `.claude/settings.json` and `.codex/hooks.json` and leaves your other hooks alone. If `gespann` is not installed on a teammate's machine, the hook does nothing. Codex runs new project hooks only after you trust them: open Codex in the repo and run `/hooks` once.

```bash
gespann status        # which hooks are installed
gespann recipe        # validate .gespann/verify.yml and print the run plan
gespann uninstall     # remove gespann's hooks, keep all others
```

## Stop hook

At each stop the hook runs gespann's stop checks. If one returns a reason, the agent is sent back with it as its next prompt, at most twice per session, so a check that cannot pass never traps the agent. Errors in the hook go to `<git-common-dir>/gespann/errors.log` and never break the agent.

## Earlier versions

Up to `v0.2.0` gespann was a rule loop (observe sessions, propose and approve versioned rules, measure them in a trial). That code is archived at the tag [`v0.2.0`](https://github.com/tobiasosDev/gespann-core/tree/v0.2.0). `gespann init` removes the hooks it installed.

Repository access controls who can view proof, run tests, and change setup. Existing sessions check missing permissions with GitHub on first use. See [project roles](docs/access.md#project-roles).

## Develop

```bash
npm install
npm run check    # typecheck (server + web) and tests (node --test, Node ≥ 22.18)
npm run build    # server to dist/, React app to dist/web
DATA_DIR=.data node src/bin.ts serve   # the UI on http://localhost:3000
cargo test --manifest-path orchestrator/Cargo.toml   # the orchestrator (Rust), which runs the jobs
DATA_DIR=.data SANDBOX_PROVIDER=docker SANDBOX_IMAGE=… cargo run --manifest-path orchestrator/Cargo.toml
```

The UI (TypeScript) serves the web app, MCP and the GitHub webhook; the orchestrator (Rust, `orchestrator/`) runs every job in the sandboxes. Both share the database under `DATA_DIR`: [docs/orchestrator.md](docs/orchestrator.md).

Contributions are welcome, also from forks: [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately: [SECURITY.md](SECURITY.md).

## Run your own instance

The source is public, so you can run gespann yourself: [docs/self-host.md](docs/self-host.md). You need a public HTTPS URL, your own GitHub App, a sandbox host with Docker or SSH access, and for UI checks a desktop with Chrome and `ffmpeg` on that host. You keep it updated and running. During a GitHub outage, previously confirmed results remain readable for up to four hours after the last successful access check. Project writes still require a current check. Enable the GitHub App's Repository event so projects follow repository renames and transfers.

We support the hosted service only. Self-hosted instances get no help with setup or operation; bug reports are welcome when they also happen on [app.gespann.app](https://app.gespann.app).

## License

[FSL-1.1-ALv2](LICENSE) (Functional Source License, Apache-2.0 future license). Versions up to v0.2.0: Apache-2.0.
