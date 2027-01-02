# Changelog

## Unreleased

- A coding agent can ask for a quick check of a pushed branch without a pull request (`check_branch` over MCP) and keep working while it runs. Early and off by default: the operator turns it on per repository with `BRANCH_CHECK_REPOS`. ([docs/branch-check.md](docs/branch-check.md))
- The run page opens with what the PR is about: a headline in plain words, one video, and a line per change that says whether it works and plays the video from its moment. A change nobody tested says so. The checks, the test setup and the log are folded below.
- The video of the change shows only the change: no empty browser tab, no desktop, no waiting. The result of each check stays on screen long enough to read, and a check the tester repeated out of sight is shown from the time it was visible.
- Jumping in a run's video works the first time someone opens it. Behind a CDN and a compressing reverse proxy, every jump went back to the start.
- The video of the change starts at the first change on the run page: the logo and anything else before it are skipped, and the times count from there.
- Videos, the GIF and screenshots show only the app: no desktop, no address bar, no browser notices, and no page bottom hidden behind the edge of the screen.
- On a computer, the run page loads videos completely before you play them, so they play and jump without buffering. Files over 32 MB still stream.
- A server module can add building blocks: stand-ins for outside services that recipes name in `uses`. A call a stand-in does not cover fails and blocks the run instead of passing. ([docs/kits.md](docs/kits.md#blocks-from-the-host))
- The run page, the PR comment and `get_run` also name the `mail` and `oauth` building blocks as fakes.
- When a PR changes what a person sees, the PR comment, the run page and MCP `get_run` show up to two checks before and after: the same steps on the base branch next to the PR.
- A reviewer comments `/gespann prove <goal>` on a PR: gespann replies at once with the run's link and the tester checks that goal next to the diff and the PR text.
- When a PR claims a request got faster, gespann times it on the base branch and on the PR in the same sandbox. The PR comment's first line states p50, p99 and successes before and after; a claim the numbers do not support fails the run.
- gespann records the tokens each Codex step of a run used. `get_run` shows them per run, `get_stats` and the overview API add them up per week and project.
- gespann lite reads the Jira issues a local run names (branch name, summary, `Fixes RAP-123`) with the Jira from Settings, including Jira Server and Data Center inside a company network.
- A checklist on the Projects page leads a new user from sign-in to the first verdict. ([#193](https://github.com/tobiasosDev/gespann-core/pull/193))
- The app follows the system theme. Lists stay fast with hundreds of repositories and thousands of runs. Every page has clear loading, error and sign-in screens and works with the keyboard. Setup and Settings are grouped into calm sections. ([#219](https://github.com/tobiasosDev/gespann-core/pull/219), [#183](https://github.com/tobiasosDev/gespann-core/pull/183), [#190](https://github.com/tobiasosDev/gespann-core/pull/190), [#242](https://github.com/tobiasosDev/gespann-core/pull/242), [#241](https://github.com/tobiasosDev/gespann-core/pull/241))
- The run page opens with a verdict band that says whose problem a result is, and shows where each run spent its time. ([#228](https://github.com/tobiasosDev/gespann-core/pull/228), [#185](https://github.com/tobiasosDev/gespann-core/pull/185))
- The PR comment and check lead with the verdict and never show a gespann error as a failed PR. Merge conflicts with the base show on the PR. ([#192](https://github.com/tobiasosDev/gespann-core/pull/192), [#129](https://github.com/tobiasosDev/gespann-core/pull/129))
- Run videos play on iPhone and in PR comments, at 1×, 1.5× or 2×. Large desktop recordings show the full page. ([#248](https://github.com/tobiasosDev/gespann-core/pull/248), [#251](https://github.com/tobiasosDev/gespann-core/pull/251), [#109](https://github.com/tobiasosDev/gespann-core/pull/109))
- A PR that touches a feature flag the copy never switched on is BLOCKED instead of PASS or SKIP. ([#202](https://github.com/tobiasosDev/gespann-core/pull/202))
- A BLOCKED result tells your coding agent what the copy lacked. For a repository recipe, gespann attaches `recipe-patch.diff` and sets up data only one PR needs for that run. ([#255](https://github.com/tobiasosDev/gespann-core/pull/255), [#249](https://github.com/tobiasosDev/gespann-core/pull/249))
- The tester says why it cannot run: an expired sign-in, a quota or a model it cannot use. ([#156](https://github.com/tobiasosDev/gespann-core/pull/156))
- A repository with its own recipe skips agent setup on its first run. gespann checks that the copy is ready before testing and that it stopped afterwards. ([#119](https://github.com/tobiasosDev/gespann-core/pull/119), [#148](https://github.com/tobiasosDev/gespann-core/pull/148), [#131](https://github.com/tobiasosDev/gespann-core/pull/131), [#117](https://github.com/tobiasosDev/gespann-core/pull/117))
- Verdicts arrive sooner: with `PARALLEL_CI=1` gespann runs in parallel with CI, optional checks no longer delay the verdict, and upstream CI waits without holding a sandbox. ([#253](https://github.com/tobiasosDev/gespann-core/pull/253), [#220](https://github.com/tobiasosDev/gespann-core/pull/220), [#184](https://github.com/tobiasosDev/gespann-core/pull/184))
- A PR whose CI failed first is tested again once CI recovers. When GitHub rate limits an installation, CI reads wait. Large PRs still run when GitHub limits the file list. ([#136](https://github.com/tobiasosDev/gespann-core/pull/136), [#235](https://github.com/tobiasosDev/gespann-core/pull/235), [#120](https://github.com/tobiasosDev/gespann-core/pull/120), [#126](https://github.com/tobiasosDev/gespann-core/pull/126))
- A retest after a repair runs only on the same verified merge. Results stay tied to the PR's target branch, and success is published only for the tested target. ([#114](https://github.com/tobiasosDev/gespann-core/pull/114), [#112](https://github.com/tobiasosDev/gespann-core/pull/112), [#232](https://github.com/tobiasosDev/gespann-core/pull/232))
- Fork approval applies only to the commit a maintainer reviewed, and the check shows the exact command. ([#153](https://github.com/tobiasosDev/gespann-core/pull/153), [#178](https://github.com/tobiasosDev/gespann-core/pull/178))
- Project changes follow your GitHub repository permissions, and access ends when they change. Projects stay connected across repository transfers and reinstalls. ([#132](https://github.com/tobiasosDev/gespann-core/pull/132), [#171](https://github.com/tobiasosDev/gespann-core/pull/171), [#116](https://github.com/tobiasosDev/gespann-core/pull/116))
- Turning the merge gate off releases held PRs. Reopened PRs return to the active runs list. ([#141](https://github.com/tobiasosDev/gespann-core/pull/141), [#147](https://github.com/tobiasosDev/gespann-core/pull/147), [#123](https://github.com/tobiasosDev/gespann-core/pull/123))
- Release notes use proof from the merged commit. Unpublished media are cleaned up after a PR closes, and temporary tracker images after a run. ([#134](https://github.com/tobiasosDev/gespann-core/pull/134), [#110](https://github.com/tobiasosDev/gespann-core/pull/110), [#137](https://github.com/tobiasosDev/gespann-core/pull/137))
- Tester API keys on the model relay and sign-in refresh tokens stay out of project sandboxes; a Copilot or Claude subscription token still goes in. A run says when a tester credential was inside its sandbox. Credentials are filtered from the text of run logs and evidence. ([#227](https://github.com/tobiasosDev/gespann-core/pull/227), [#222](https://github.com/tobiasosDev/gespann-core/pull/222), [#229](https://github.com/tobiasosDev/gespann-core/pull/229), [#211](https://github.com/tobiasosDev/gespann-core/pull/211), [#118](https://github.com/tobiasosDev/gespann-core/pull/118))
- Sandbox checkout tokens can only read one repository. Self-hosted sandboxes get isolation defaults, and container tool downloads are pinned. ([#130](https://github.com/tobiasosDev/gespann-core/pull/130), [#150](https://github.com/tobiasosDev/gespann-core/pull/150), [#224](https://github.com/tobiasosDev/gespann-core/pull/224))
- Self-hosting: setup guides you to a first tested PR, operators can configure GitHub checkout transport and rotate instance secrets, and a server outside loopback needs a unique secret. ([#175](https://github.com/tobiasosDev/gespann-core/pull/175), [#199](https://github.com/tobiasosDev/gespann-core/pull/199), [#213](https://github.com/tobiasosDev/gespann-core/pull/213), [#127](https://github.com/tobiasosDev/gespann-core/pull/127), [#155](https://github.com/tobiasosDev/gespann-core/pull/155))
- Runs and queues recover from restarts, database errors, provider outages and interrupted sandbox creates. Sandboxes stay quarantined until cleanup is confirmed, and cancelled runs free their lane promptly. ([#115](https://github.com/tobiasosDev/gespann-core/pull/115), [#152](https://github.com/tobiasosDev/gespann-core/pull/152), [#173](https://github.com/tobiasosDev/gespann-core/pull/173), [#180](https://github.com/tobiasosDev/gespann-core/pull/180), [#179](https://github.com/tobiasosDev/gespann-core/pull/179), [#208](https://github.com/tobiasosDev/gespann-core/pull/208), [#223](https://github.com/tobiasosDev/gespann-core/pull/223), [#225](https://github.com/tobiasosDev/gespann-core/pull/225), [#163](https://github.com/tobiasosDev/gespann-core/pull/163))
- Shared iOS Macs over SSH run one job at a time. Lite waits for its UI and orchestrator and captures the configured desktop size. ([#167](https://github.com/tobiasosDev/gespann-core/pull/167), [#133](https://github.com/tobiasosDev/gespann-core/pull/133), [#216](https://github.com/tobiasosDev/gespann-core/pull/216))
- The CLI installs prebuilt from GitHub, reports input errors and accepts Unicode branch names. ([#151](https://github.com/tobiasosDev/gespann-core/pull/151), [#154](https://github.com/tobiasosDev/gespann-core/pull/154))
- The README was restructured into short sections, steps and tables, with a runnable example recipe. ([#254](https://github.com/tobiasosDev/gespann-core/pull/254), [#188](https://github.com/tobiasosDev/gespann-core/pull/188))
- The Rate checks page is removed for now. ([#257](https://github.com/tobiasosDev/gespann-core/pull/257))
- The server answers `GET /readyz`: database, orchestrator heartbeat and stuck jobs, for uptime monitors.
- The Overview page and the MCP tool `get_stats` show real bugs found, verdicts and FAILs not fixed yet across all your projects, week by week.
- A project can send a signed webhook when a run ends, also when CI ended it first. Server modules get the verdict in `runEnded` and check project rights with `project` and `projects`. ([docs/webhooks.md](docs/webhooks.md))
- Lite tests local branches over MCP, without a GitHub App. ([#100](https://github.com/tobiasosDev/gespann-core/pull/100))
- Recipes can use building blocks for databases, Redis, mail and OAuth. ([#102](https://github.com/tobiasosDev/gespann-core/pull/102))
- A committed `.gespann/` recipe is tested at the PR's revision. ([#104](https://github.com/tobiasosDev/gespann-core/pull/104))
- Jira-linked Confluence pages can provide the tester's specification. ([#101](https://github.com/tobiasosDev/gespann-core/pull/101))
- Runs prepare proof more quickly when repair is needed and refresh Codex sign-ins earlier. ([#105](https://github.com/tobiasosDev/gespann-core/pull/105))
- The first-run checklist adds a step to connect your coding agent over MCP (now with Cursor and any MCP client), a server module can add steps such as a plan, `get_run` says when to ask again, and an optional `SUPPORT_EMAIL` shows where to get help.
- The GitHub App private key is encrypted at rest. Orchestrator connections use post-quantum key exchange. Failed early Codex refreshes back off. ([#107](https://github.com/tobiasosDev/gespann-core/pull/107), [#106](https://github.com/tobiasosDev/gespann-core/pull/106), [#108](https://github.com/tobiasosDev/gespann-core/pull/108))

## 0.3.1

- Tester summaries lead with the PR's goal and say when the copy cannot show it. ([#99](https://github.com/tobiasosDev/gespann-core/pull/99))

[All changes in 0.3.1](https://github.com/tobiasosDev/gespann-core/compare/v0.3.0...v0.3.1)

## 0.3.0

- The acceptance tester runs PRs in a production-near copy and reports a verdict with browser proof. The Rust orchestrator runs jobs alongside the UI. ([#41](https://github.com/tobiasosDev/gespann-core/pull/41), [#83](https://github.com/tobiasosDev/gespann-core/pull/83))
- Coding agents can guide setup and read results over MCP. ([#68](https://github.com/tobiasosDev/gespann-core/pull/68), [#74](https://github.com/tobiasosDev/gespann-core/pull/74))
- Tests can use linked Linear and Jira issues, target images and feature flag comparisons. ([#65](https://github.com/tobiasosDev/gespann-core/pull/65), [#66](https://github.com/tobiasosDev/gespann-core/pull/66), [#67](https://github.com/tobiasosDev/gespann-core/pull/67), [#79](https://github.com/tobiasosDev/gespann-core/pull/79))
- Projects can select target branches. Eligible fork PRs can be tested with the checked head's approval when needed. ([#75](https://github.com/tobiasosDev/gespann-core/pull/75), [#77](https://github.com/tobiasosDev/gespann-core/pull/77), [#82](https://github.com/tobiasosDev/gespann-core/pull/82))
- Weekly reports and release notes summarize tested changes. PR comments can show the test as a GIF. ([#69](https://github.com/tobiasosDev/gespann-core/pull/69), [#96](https://github.com/tobiasosDev/gespann-core/pull/96), [#97](https://github.com/tobiasosDev/gespann-core/pull/97))
- New versions are source available under FSL-1.1-ALv2. ([#64](https://github.com/tobiasosDev/gespann-core/pull/64))

[All changes in 0.3.0](https://github.com/tobiasosDev/gespann-core/compare/v0.2.0...v0.3.0)

## 0.2.0

- The earlier rule loop observed coding sessions, proposed rules and measured their effect in a trial. ([v0.2.0](https://github.com/tobiasosDev/gespann-core/tree/v0.2.0))
