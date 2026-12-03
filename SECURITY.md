# Security policy

## Report a vulnerability

Please report security problems privately, not in a public issue or PR: open the repository's **Security** tab and click **Report a vulnerability** ([direct link](https://github.com/tobiasosDev/gespann-core/security/advisories/new)). Describe what you found, how to reproduce it and what an attacker could do with it. Do not include real secrets or customer data; placeholders are enough.

We answer within 5 working days, keep you informed while we fix it, and credit you in the advisory if you want.

## Scope

- The code in this repository: the UI and API server, MCP, the GitHub webhook and the CLI (`src/`, `web/`).
- The orchestrator (`orchestrator/`), which runs every job in the sandboxes.
- Recipes run by gespann (`gespann verify prepare|finish`, [docs/recipe.md](docs/recipe.md)), including how keys reach recipe commands and how fork PRs are kept from them.
- The hosted service at [app.gespann.app](https://app.gespann.app), where it runs this code.

Out of scope: problems in the apps that users test with gespann, findings that need an already compromised user account or machine, and denial of service by sheer volume.

## How sandboxes and sign-ins work

Each project's PRs run in its own sandbox, where the PR's code runs as the sandbox user next to the agent's sign-in and, only for branches of the repository that change a service's code, the project's stored keys. A maintainer reviews each fork head and copies the exact `/gespann test <full commit SHA>` command shown on the check. Each push needs its own approval. Fork runs receive fakes for outside services. See [fork approval and provider rules](docs/self-host.md#pull-requests-from-forks) and [sandbox access](docs/access.md).

On a branch in the same repository, `/gespann test` without a SHA tests the current head. A merge override always requires `/gespann approve <full commit SHA>`. Post commands as standalone comments. gespann replies to authorized malformed or stale commands with the command for the current head.

## Supported versions

We fix security problems on `main` and in the hosted service. Older versions get no fixes.
