# Quick check of a branch

A coding agent can ask for feedback on a branch before there is a pull request. It pushes the branch, calls the MCP tool `check_branch` and keeps working. A tester clicks through what the branch changes in a copy of the app. The agent reads the result with `get_run`.

It is an early feature and off by default. The operator of an instance turns it on per repository with [`BRANCH_CHECK_REPOS`](self-host.md). Only people who may run tests in such a repository see the tool. The project needs a prepared environment; testing of its pull requests can be off.

## Ask for a check

| Argument | | |
|---|---|---|
| `repo` | required | `owner/repo` or the project id. |
| `branch` | required | The branch on GitHub. Only pushed commits are tested. |
| `summary` | required | What changed and how a person would see it. The first line is the title. |
| `base` | optional | The branch yours started from. Default: the repository's default branch. |

`check_branch` answers a `run_id` at once. The commit is fixed at that moment, so the agent may push more while the check runs. A call for a commit that is already being checked joins that check. A newer commit replaces an older check of the same branch. One commit is checked at most 3 times.

## How it differs from the test of a pull request

| | Quick check | Pull request |
|---|---|---|
| Code | the branch alone, as pushed | merged onto its base as it is now |
| Scope | at most 3 checks of what the branch changes | the change, neighbouring flows, linked issues |
| A gap in the copy | reported as BLOCKED | repaired, then tested again |
| Base branch | not tested | compared when a check failed or for a before picture |
| Result | MCP and the run page, with screenshots | also a check, a comment and the merge gate on GitHub |
| Feature flags | the change is tested with its flag on | tested off and on |
| Video | none | yes |

A quick check finds less, and it cannot see a conflict with newer commits of the base. It never replaces the test of the pull request: it posts nothing on GitHub and releases no merge gate. Statistics, the weekly report, mails and webhooks count pull requests only. Its use of sandbox time and tester tokens counts like any other run.

Screenshots are deleted `MEDIA_RETENTION_DAYS` after the check ended. The run and its result stay.
