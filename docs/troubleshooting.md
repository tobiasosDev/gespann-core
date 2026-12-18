# Troubleshooting

What you see, why, and what to do. The quoted texts are what gespann shows on the project page, the run page, the PR check `gespann/verify`, the PR comment or over MCP.

- [Setup](#setup)
- [No test appears on a PR](#no-test-appears-on-a-pr)
- [A run is blocked](#a-run-is-blocked)
- [A run could not test](#a-run-could-not-test)
- [Tester sign-in and keys](#tester-sign-in-and-keys)
- [Pull requests from forks](#pull-requests-from-forks)
- [Merge conflicts](#merge-conflicts)
- [The merge gate holds a PR as draft](#the-merge-gate-holds-a-pr-as-draft)
- [Your coding agent and MCP](#your-coding-agent-and-mcp)

## Setup

| You see | Why | What to do |
|---|---|---|
| "A GitHub repository admin must add this project." | Only an admin of the GitHub repository can add it to gespann. | Ask a repository admin to add it. After that, anyone with write access can run tests. |
| "Connect a tester" or "Waiting for a tester" on the project page | No tester is connected. The setup needs one to build the copy of your app. | The project owner connects a tester once in **Settings**. The setup then starts on its own. Others see "Waiting for the project owner to connect a tester." |
| "Building a copy of your app" | The setup is running. The tester reads your repository and writes a recipe that starts a copy. | Wait. The app says this can take up to an hour. The setup agent writes the recipe for at most 120 minutes; checking the copy afterwards takes extra time ([time limits](recipe.md#time-limits)). You can leave the page. |
| "The setup failed" / "The copy of your app did not come up." | The recipe could not start your app, or the copy did not answer. | Select **See what broke**. The Environment section shows the step that broke and its log. Fix the cause (often a missing build step, env variable or outside service), then select **Prepare again**. The owner can also get a mail "The copy of your app could not be built" (on by default in **Settings**, needs mail delivery and an email address). |
| "prepare the environment first" when you start testing | **Start testing pull requests** works only once the setup is ready. | Wait for the setup to finish, or fix it first. |

If your repository has its own `.gespann/verify.yml`, check it locally with `gespann recipe` before you prepare again: [recipe reference](recipe.md).

## No test appears on a PR

| Situation | Why | What to do |
|---|---|---|
| The PR is a draft | Ordinary drafts are skipped. | Mark it ready for review, or comment `/gespann test` to test the current head. |
| No `gespann/verify` check at all | The PR does not match the project's branch, path or label rules, or testing is off for the project. | Check the target branches on the project page and `trigger` in the recipe. On a branch in the same repository, `/gespann test` starts a test anyway. |
| SKIP: "the PR's other checks failed first (…); gespann tests once they pass" | By default gespann waits for your CI and does not test a PR whose CI failed. | Fix CI. When the failed checks report success on the same head, gespann tests again by itself. |
| SKIP: "could not read the PR's other checks for an hour (…)" | GitHub did not return the PR's other checks, for example during an outage or a rate limit. | Nothing. gespann looks again about once a minute and starts a new test once it can read them. |
| "not started: … has no paid plan" (hosted) | Private repositories need a plan or a trial. | The owner chooses a plan in **Settings**. See [pricing](https://gespann.app/#pricing). |
| "not started: … free jobs for this public repository are used this month" (hosted) | Public repositories get a monthly number of free Linux jobs. | Wait for the next month, or choose a plan in **Settings**. |
| "not started: Mac jobs (iOS apps) need a plan" (hosted) | Free jobs cover Linux only, also for public repositories. | The owner chooses a plan in **Settings**. |

## A run is blocked

BLOCKED means the tester could not test everything, usually because the copy of your app lacked something: a fake for an outside service, seed data, a feature flag switch. It is not a fault of the PR. Over MCP, these show as issues of kind `check_blocked`, `goal_blocked`, `target_blocked` or `flag_untested`.

| You see | Why | What to do |
|---|---|---|
| A check marked blocked, with a `fix` | The copy could not show what the check needs. | gespann's repair tries to add it and tests again once. If it still blocks, add what the `fix` names to the recipe or its seed data. |
| `recipe_patch` in `get_run`, or a file `recipe-patch.diff` on the run | Your repository keeps its own recipe. gespann fixed the copy for this run only. | Read the diff and commit it to `.gespann/` in a PR, so later runs do not hit the same gap. Your coding agent does this when it follows the `gespann` skill. |
| `flag_untested`: "Feature flag … was never switched on in the test copy" | The PR touches a feature flag the copy never switched on. | Add a `flags.switch` command to the recipe that switches the flag on the copy: [feature flags](recipe.md#feature-flags). |
| `pre_existing` | The check failed the same way on the base branch, without the PR. | Nothing for this PR. It does not fail the run. |
| "Blocked: the change could not be shown, an earlier step fails on main too" | Every check of what the PR changes (its focus checks) failed at a step the PR does not reach, for example a shared endpoint that answered HTTP 500, and gespann saw that step fail the same way on the base branch without the PR. The `pre_existing` issue names the step and, for a server error, quotes the server log. | Fix that step on the base branch, then use **Rerun**. If you think the PR does reach it, say so on the PR: the run did not test the change. |

Never change product code to get around a gap in the test copy. Details: [when the copy lacks something](recipe.md#when-the-copy-lacks-something).

## A run could not test

These runs end BLOCKED with "Could not test: …". The PR comment says gespann could not test; it never shows such a run as a failed PR.

| You see | Why | What to do |
|---|---|---|
| "Could not test: the app did not start in the test copy" | The copy did not come up for this PR. | Check the run log for the failed step and whether gespann tried a recipe repair. Check changes to dependencies or the build first. If the setup is at fault, fix the repository recipe or the project's **Setup** page, then use **Rerun**. |
| "Could not test: the tester stopped before it finished" | The tester agent stopped: a sign-in, quota or provider problem, or a time limit. | Read the reason on the run page. Sign-in and quota problems: see [below](#tester-sign-in-and-keys). Otherwise use **Rerun**. |
| "Could not test: the tester wrote no usable report" | The tester ended without a valid `verdict.json`. | Use **Rerun**. If it happens again, the run log shows why. |
| "Could not test: the test did not finish" | The run ended before the tester reported. | Use **Rerun**. |
| The run log says the job reached its time limit | One job's whole time from its start, with repairs and the time between steps, reached `JOB_MAX_MINUTES` (default 360, set by the operator). | Find the slow step in the run log and make it faster. The recipe's `timeout` bounds each prepare and tester step, not the whole job: [time limits](recipe.md#time-limits). |

**Rerun** is on the run page. Your coding agent can call `rerun` over MCP. It does nothing while a run of the PR is queued or running, and stops after 3 runs of the same commit.

## Tester sign-in and keys

The tester runs on your own account. When that account refuses, the run stops with a message that names the agent.

| You see | Why | What to do |
|---|---|---|
| "Could not test: OpenAI no longer accepts the Codex sign-in (it expired or was revoked). Reconnect Codex in Settings." | The ChatGPT sign-in expired or was revoked. | Reconnect Codex in **Settings**. |
| "Could not test: xAI no longer accepts the Grok sign-in (it expired or was revoked). Sign in with xAI again in Settings." | The xAI sign-in expired or was revoked. | Sign in with xAI again in **Settings**. |
| "… refused your credentials. Reconnect the tester in Settings or replace its key." | Claude Code, Copilot or Grok refused the key or token. | Reconnect or paste a new key in **Settings**. |
| "… reported a plan or quota limit" | Your plan or key reached its limit. | Retry after the limit resets, or check your plan with the provider. |
| "… cannot use the selected model" or "cannot use tools or read screenshots with the selected model" | The model is not on your plan, or lacks tool use or image input. | Choose another model in **Settings**. |
| "The code was not confirmed within 15 minutes." | A device sign-in code expires after 15 minutes. | Start the sign-in again in **Settings**. |
| ChatGPT refuses the device code | Device code login is off in your ChatGPT account. | Enable it in ChatGPT → Settings → Security, then connect again. |

Keys are pasted only in **Settings** or on the project page, never in a chat.

## Pull requests from forks

| You see | Why | What to do |
|---|---|---|
| Check "Waiting for a maintainer: comment /gespann test <commit>" | A fork PR is tested only after a maintainer has read the change. | A repository writer reads the diff and comments the exact command the check shows: `/gespann test <full commit SHA>`. |
| "The approval held for an earlier commit only" | Each push to a fork PR needs a new approval. | Comment `/gespann test` again with the new head's SHA. |
| "Waiting for a maintainer: the scan says this commit looks malicious" | gespann's scan found code that reaches for sign-ins or keys. | Read the flagged lines closely. Approve only with the command the check shows. |

Your coding agent's `rerun` tests a fork PR only after a maintainer approved its current commit SHA, once per pushed head. Details: [pull requests from forks](../README.md#pull-requests-from-forks).

## Merge conflicts

| You see | Why | What to do |
|---|---|---|
| "Merge conflict with <base> in <files>" (MCP: `merge_conflict`) | Every run tests the PR merged into its base. A conflict means there is nothing to test. | Merge the base into the PR branch (or rebase), resolve the conflicts and push. If no run starts, use **Rerun**. |

Do not rebase just to catch up. A PR without conflicts is always tested merged into the current base.

## The merge gate holds a PR as draft

With **Hold only confirmed failures**, gespann holds eligible PRs while testing and for confirmed failures. Warnings and skips release the draft. Use **Ready for review** or a commit-specific approval to override a hold. Removing a label has no effect in this mode.

With the default merge gate on, PRs labeled `gespann` stay in draft until the test passes.

| You see | Why | What to do |
|---|---|---|
| "Held as draft until the test passes." | The test failed or was blocked. | Fix the PR, or release it: comment `/gespann approve <full commit SHA>`, click **Ready for review**, or remove the `gespann` label. |
| "Held as draft: gespann found nothing to test in this change." | The run ended as SKIP. | Release it the same way if the PR is fine. |
| "Held as draft while gespann tests the new head." | A new push started a test. | Wait for the result. |
| "gespann did not approve this PR. …" | The `/gespann approve` comment named another commit, or was incomplete. | Use the command in gespann's reply. It names the current head. |

Switching the merge gate off releases all held PRs and keeps their results.

## Your coding agent and MCP

| You see | Why | What to do |
|---|---|---|
| "This tool requires the write scope. Reconnect your agent and approve write access." | The agent signed in with read access only. | Sign in again and approve write access (Claude Code: `/mcp` → gespann → Authenticate; Codex: `codex mcp login gespann`), or use a token from **Settings → Agent access**. |
| "this sign-in was allowed before agents could set gespann up …" | An older sign-in only reads runs and reruns. | Sign in again the same way. |
| "connect your tester agent first: call connect_tester" | The setup needs a tester. | Let the agent call `connect_tester`. It shows you a link and a code to confirm in the browser. |

Setup over MCP: [Agents and MCP](../README.md#agents-and-mcp).

## Still stuck?

Bug reports are welcome on [GitHub issues](https://github.com/tobiasosDev/gespann-core/issues). Include the run page link, not keys or screenshots of private data.
