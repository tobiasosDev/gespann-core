# Changelog

## Unreleased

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
