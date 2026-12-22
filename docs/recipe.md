# Recipe: `.gespann/verify.yml`

A recipe tells `gespann verify` how to bring up a production-near copy of one pull request and what the tester agent needs to know about it. It lives in your repo, next to the code it starts, and changes through PRs like the rest.

## Where the recipe comes from

Commit `.gespann/verify.yml` and its scripts under `.gespann/` to use your own recipe. Project setup validates the default branch's recipe when present and skips recipe generation. Every PR uses the recipe and scripts from its merged checkout, including on the very first run. `$GESPANN_PROJECT` points to the copied recipe folder. An invalid recipe fails before the copy starts, with the validation error on the run and the GitHub check.

The [access policy for stored keys](access.md#which-policy-a-run-uses) comes from the default branch, the list a project manager approved, or a PR head a manager approved.

If the merged checkout has no `.gespann/verify.yml`, the saved project recipe applies even when `.gespann/` holds other files. If there is no saved recipe, a branch run uses the default branch's recipe when present or asks the agent to write one. Outside contributors need maintainer approval for fork runs on eligible providers. Fork runs receive no project keys and never save a recipe for the project.

gespann can repair an agent-generated recipe when a test finds a gap in the copy. A recipe from the repository changes through PRs: when its copy lacks something every test needs (`setup`), gespann still tries a run-only repair on the copy to unblock the retest and attaches the diff as `recipe-patch.diff` for a PR without saving it to the project; data only this PR's test needs (`data`) is set up for the run via `data.sh`, without touching the recipe.

Check a recipe and see the order it runs in:

```bash
gespann recipe                     # validates .gespann/verify.yml, prints the plan
git diff --name-only origin/dev... | gespann recipe trigger --base dev --labels verify
```

## Example

```yaml
version: 1
timeout: 25             # shared time for prepare commands, in minutes

trigger:
  branches: [main]      # PR base branches; leave out for any
  label: verify         # this label always runs
  paths: ["app/**", "lib/**", "db/migrations/**"]
  ignore: ["**/*.test.ts", "**/e2e/**"]

uses:                   # building blocks from gespann's catalog (docs/kits.md)
  - postgres: { version: 16 }
  - mail

setup:
  - name: install
    run: npm ci
  - name: images
    run: docker compose build

services:
  - name: fake payments
    run: node test/fakes/payments.js > "$GESPANN_WORK/payments.log" 2>&1
    ready: grep -o 'http://[^ ]*' "$GESPANN_WORK/payments.log" | sed 's/^/PAYMENTS_URL=/' >> "$GESPANN_ENV"

flags:
  run: node scripts/prod-flags.js     # stdout becomes the tester's flag sheet
  admin: /admin/flags
  switch: node scripts/set-flag.js "$GESPANN_FLAG" "$GESPANN_FLAG_STATE"   # switches one flag on the running copy

env:
  up: |
    docker compose -p "verify-$GESPANN_RUN" up -d --wait
    echo "WEB_URL=http://127.0.0.1:$(docker compose -p "verify-$GESPANN_RUN" port web 3000 | cut -d: -f2)" >> "$GESPANN_ENV"
    echo "WORKER_URL=http://127.0.0.1:$(docker compose -p "verify-$GESPANN_RUN" port worker 3001 | cut -d: -f2)" >> "$GESPANN_ENV"
  down: docker compose -p "verify-$GESPANN_RUN" down -v
  url: $WEB_URL
  readiness:
    - name: API
      url: $WEB_URL/api/health
    - name: Worker
      url: $WORKER_URL/health
  # entryProbe: $WEB_URL/health    # replaces the entry GET
  # validate: { name: "seeded login and dashboard", run: "node test/copy-smoke.mjs" }
  # origins: [$TEST_LOGIN_ORIGIN]  # optional extra origin for a test sign-in provider

replay:
  misses: $GESPANN_WORK/misses

alongside:
  - name: smoke suite
    run: npx playwright test e2e/smoke > "$GESPANN_WORK/smoke.md"
    output: smoke.md

login:
  path: /login
  user: admin@example.test
  password: admin-on-the-copy-only

seeds:
  - name: paid
    run: node scripts/seed.js paid
    about: a user with an active subscription

prompt: .gespann/verify.md

cleanup:
  - name: logs
    run: docker compose -p "verify-$GESPANN_RUN" logs > "$GESPANN_OUT/compose.log"
```

## CI polling

Jobs on the same commit share a short-lived CI result, and long-running CI is polled less often. When GitHub rate limits an installation, servers sharing a database pause its CI reads until GitHub's retry time. A run waiting on that cooldown can proceed after an hour without polling GitHub again. The run log explains when CI results could not be read.

## Order

For an eligible target branch, a forcing label starts a run without reading changed files. For path triggers, gespann reads as many pages as it needs to find a match. GitHub lists up to 3,000 changed files. If the PR reports more than 3,000 changed files or the listing cannot be completed, gespann treats the path trigger as a match and explains why in the run log. Fork approval still applies.

gespann is the last stage of a PR's checks. Before it takes a sandbox, a run waits until the PR head's other checks (GitHub check runs and commit statuses, for example CI's types, lint, tests and build) have passed. If one fails, the run ends as SKIP and its check says which; a retry starts a new test automatically when every previously failed check reports success and the PR still has the same head and target and matches its trigger. Older skipped runs whose logs cannot identify every failed check stay skipped. A PR whose CI has not reported anything gets 30 seconds for it to start. Checks still running after an hour no longer hold the test back. If GitHub still has not returned all upstream CI pages after an hour (an outage or a rate limit), the run ends as SKIP. gespann looks again about once a minute and starts a new test of the same commit once it could read both check runs and commit statuses in full and they all passed, while the commit is still the PR's head and target and the draft and fork rules allow it. This needs the GitHub App's read access to both: an installation that does not grant commit statuses is not tested again by itself after such a skip. A `/gespann test` comment requests a new test, which also waits for CI first. Either way gespann completes the skipped run's check with the reason. When GitHub refuses that write, gespann repeats only that write, with backoff and after any rate-limit cooldown; an approval recorded meanwhile wins, and a newer test of the same commit marks the old check superseded. It stops on a permanent refusal, a closed PR or a removed installation, and after 24 hours; the check then stays as GitHub last showed it, and `/gespann test` starts a new test with a new check. If the CI read reaches its 100-page limit with results still missing, the run ends as BLOCKED and the check explains why. The check fails only when the merge gate is on and the head has no approval. Retry history reports when GitHub returned only part of it.

When all upstream checks required by the target branch’s GitHub rulesets and classic branch protection pass, an auxiliary failure or cancellation does not block acceptance. If GitHub’s check or protection data is incomplete, the normal gate still applies. The result shows earlier acceptance attempts for the same head and target branch. The GitHub check also shows older upstream failures that are still visible through GitHub’s checks and statuses APIs.

Then a run executes the recipe in this order. Steps marked *always* run even when an earlier one failed.

0. `uses`: the building blocks start, each waits until it answers and sets its variables ([kits.md](kits.md))
1. `setup`, in order
2. `services` start; each waits for its `ready` command
3. `flags`
4. `env.up`, then the repair's data script for this run (`--data`, second attempt only)
5. gespann checks that the copy is ready, then starts the `alongside` checks in the background
6. the tester works against `env.url`
7. the run waits for required `alongside` checks and includes optional results already available
8. `verdict.json` is validated. Eligible linked issues are written to `$GESPANN_WORK/issues.md` and their refs to `issues.json`. The tester judges each issue's goal in `verdict.json` (`met`, `missed` or `blocked`). A missed goal fails the run. See [Issue goals and tracker access](#issue-goals-and-tracker-access).
   Images in the PR text and in those issues' descriptions (PNG, JPEG, GIF or WebP, at most 8 per run, 5 MB each) are saved to `$GESPANN_WORK/references/` and listed in `references.json`. GitHub's come from its rendered text, so uploads to a private repository are readable; a Linear upload in a Linear issue is read with the Linear key and a Jira attachment of a Jira issue with the Jira credentials (never an image from the PR text or after a redirect to another host); any other image only anonymously, over https from a public address. On a public repository, images of Linear and Jira issues reach the tester as temporary inputs. They stay out of the published proof and are deleted when the job ends. The tester decides for each image whether it shows the intended result and judges it in `references` (`target`, `why`, and for a target `result`: met, missed or blocked, with the screenshot it compared in `proof`); a missed target fails the run like a missed goal. *Target images* on the project page (on by default) turns this off: then no image is read and the tester gets none.
9. *always:* `env.down`, the services stop, the building blocks stop and their containers are removed, `cleanup` in order. Setup saves a generated recipe only after `finish` confirms teardown for that run. If a clean teardown cannot be confirmed, the run skips repair and counts any failed check attributed to the base branch against the PR.

Each foreground prepare command gets the time remaining on the shared `timeout` clock, with a minimum of one second. Service and building-block readiness, recording proxies and mirror startup each have their own limits and can finish after that clock expires. When a command times out, gespann stops its process group. Services that are meant to stay up should run in the foreground under `services`, or be stopped by `env.down` if started separately.

The runner gives `env.down` and each `cleanup` command up to ten minutes each. Each building-block removal gets up to one minute. The next command still runs after a timeout. Process groups get a short, bounded wait to stop. If gespann cannot read the run state, finish still removes building-block containers and runs `cleanup`. It also runs `env.down` if it finds evidence that `env.up` ran. Finish reports cleanup as unknown when it cannot confirm the process groups stopped.

Video encoding runs alongside copy teardown or the base comparison when there is one. It has up to 20 minutes, and the verdict is published after the videos. The raw recording stays available if encoding runs out of time.

Each alongside check has its own exit status file, even if two names produce the same log filename. Reusing a run directory tears down the previous copy and clears its work and output files before starting the next one.

## Readiness

After `env.up` and any repair data script, gespann checks that the entry URL answers and runs the named probes in `env.readiness` in parallel. An HTTP response at the default entry URL establishes liveness, including 401, 404, and redirects to sign-in. The probe retries HTTP 502, 503 and 504 because a gateway can answer while the app behind it is still starting. WebSocket and `tcp://host:port` addresses use a TCP connect. For `ios-simulator://<bundle id>`, gespann checks that the app runs in the booted simulator.

To replace the default entry check, set `env.entryProbe` to a health endpoint or a TCP address. Set it to `false` when `env.up` or a service's `ready` command already checks the entry. Use `env.readiness` for named checks of other critical services. A named check accepts an HTTP(S), WebSocket or TCP address, and `url: false` switches off that check. Probe addresses can use variables exported to `GESPANN_ENV`.

An explicit HTTP health endpoint must return 2xx. Its redirects can reach the origins declared by the entry URL, other enabled HTTP probes, or `env.origins`. An origin includes the scheme, host and port. Probes never request an undeclared redirect destination. The probes share their own 30-second budget, even if the setup clock has already expired. A stalled entry GET can retry while the original request still has time to answer.

A service launcher can exit successfully after starting a daemon. Its `ready` command still runs and can export variables. If a declared service exits with an error or a signal, gespann reports its last log lines and includes its readiness URL when a check has the same name. If the mirror fails to start, the tester checks one screen size at a time. A failed probe blocks testing and records the check name, address when available, and what happened in `prepareFailure`.

Use `env.validate: {name, run}` to check that the seeded login and a representative flow work on a fresh copy. The setup and recipe repair checks run it with `gespann verify prepare --validate-copy` after the readiness checks. The command gets the recipe environment and `$GESPANN_URL` and uses the same timeout as other foreground prepare commands. Have it exit nonzero and log the failing step when it finds a problem. Ordinary PR preparation skips this command so the tester can report product failures in those flows. If the recipe has no `env.validate` command, setup and recipe repair require the HTTP entry URL to return 2xx or 3xx, including when the recipe sets `env.entryProbe`. The entry check accepts a redirect at its source.

## Time limits

Every step of a run has an upper bound, so no recipe holds a sandbox for long:

| Step | Longest |
|---|---|
| prepare (copy up, readiness, seeds) | twice the recipe's `timeout`, between 15 and 60 minutes |
| tester | the recipe's `timeout`, plus a quarter (mirror) or a half (one size after the other) of it for each further screen size, at most `RECIPE_MAX_MINUTES` (default 120) |
| repair of the copy | 20 minutes |
| setup agent (writing a recipe) | 120 minutes |
| every prepare and agent step of one job together | `JOB_MAX_MINUTES` (default 360), counted from the job's first prepare or agent step |

A run tests the PR at most twice (once more after a repair) and the base branch once (for failures the tester put down to the base, and for the before screenshots of up to two checks it marked `compare`), so without the job limit it could take three prepares, three testers and a repair. The job limit ends that sooner: once it is reached, a running step is stopped, no further one starts, and the run log says the job reached its time limit. Taking the copy down, collecting the results and making the videos still run after that, each with a limit of its own (up to 30 minutes to finish a test, 20 to stop a sandbox, 20 for the videos). The instance operator sets both values on the orchestrator ([self-host.md](self-host.md#run)).

When the base run only collects optional before screenshots, Gespann publishes the verdict and GitHub check first. Pictures appear later on the run page and in the existing PR comment while the PR is current. The sandbox stays occupied until the comparison finishes or a newer run supersedes it. Investigating failures and measuring speed on the base still happen before the verdict.

## When the copy lacks something

If a setup command fails or the app never becomes ready, the tester has no result yet. After `finish` confirms the failure and clean teardown, the selected agent can read the first attempt's filtered log in the sandbox. It should decline if the app itself is broken, credentials are missing or the cause is unclear. A recipe fix must preserve the planned checks and access policy. Gespann restores the merged revision and runs the full PR test once. Only that test can establish a pass. A second startup failure leaves the run blocked.

There is one repair attempt per run, shared with the gap repairs below. A startup fix needs a completed test and clean teardown before Gespann offers a repository patch or checks a generated recipe on the base branch for reuse.

The tester records one stable ID per planned check in `$GESPANN_WORK/progress.json` and uses that ID for its result in `verdict.json`. Gespann compares IDs as strings, and the tester can reword the expectation. Gespann requires a result for each ID that started or remains in the last plan it saw, even if the progress file is missing or unreadable. If there is no usable plan, Gespann records a note and judges the verdict on its own. A result must agree with the latest execution status. Marking a check `running` again starts a retry and clears the earlier result. Older plans and verdicts can omit IDs. A verdict with no IDs still needs one matching result per completed planned ID. The result is `pass`, `fail`, `blocked`, or `not_applicable` with a reason in `observed`. Include the flag key and state on results for feature flags. Use `SKIP` with a reason when there is nothing observable to test or CI already covers it. A failed or blocked check rules out `SKIP`.

How the run's result follows, in this order: a failed check, a missed issue goal or target image makes the run FAIL, and so does a required alongside check that exited with another code than 0, also when the test stopped early. A required check counts with its exit from the latest test that reported: one that failed in the first test and passed in the second, after the copy was fixed, counts as passed, and the result says so in a line of its own. Otherwise a test that could not finish is BLOCKED, never PASS: `finish` did not report, the copy did not start, the tester stopped or ran out of time, or it wrote no readable `verdict.json`. A required check that did not finish fails the run when the tester itself ran to its end. A report that breaks the rules above fails the run as before. A run whose files could not be collected at all is BLOCKED (a FAIL stays FAIL and says so). Then an untested feature flag or a blocked check makes it BLOCKED, `SKIP` skips it, and everything else passes. A second test after a repair counts only when it ran to its end with a valid report. If it did not, only its failed checks are added to the result, and a line says why it did not count and which of its failures count.

A check the copy cannot show is blocked, with what the copy lacks in its `fix`. gespann's repair then adds it and tests the PR a second time. The retest requires restoring and verifying the same merged commit. If that fails, the first result stands and the run log gives the reason. The second test runs only the checks, issue goals and target images the copy blocked; every check the first test passed or failed stands with its proof (copied as `first-<file>`), so a failure found before the fix is never tested away. A blocked check the second test leaves out stays blocked: a second test that skips never passes it. Checks match by their whole text (a leading screen size included, so a desktop pass never answers a check blocked on the phone), flag and state; a blocked target image takes only a comparison that treats it as a target. `gespann verify finish` adds the first test's settled result (`$GESPANN_WORK/settled.json`) to the second's verdict before it judges it; the orchestrator merges both tests again from the first test's kept result, and that merge is the run's result and its published `verdict.json`. The tester names the kind of gap in `gap`:

- `setup` (the default): something every test needs, such as a site that is not built, a worker that does not run, a fake for an outside service or seed data. The repair changes the recipe and its scripts and proves the fix with `prepare` and an HTTP or data check, without a browser. For an agent-generated recipe, after the second test has reported, the recipe is checked on the base branch and kept for later PRs, unless another run saved a newer recipe for the project meanwhile (that one stays); when the check fails, the recipe from before the repair comes back and the run's result stands. For a repository recipe (`.gespann/verify.yml`), the repair runs on the run's copy only, never saves to the project, and attaches the unified diff rooted at `.gespann/` as `recipe-patch.diff` so the PR author or coding agent can commit it.
- `data`: stored data only this PR's test needs and no user can create in the copy during the test, such as history, rows an older version of the app wrote or another account's records. The repair leaves the recipe alone and writes a script for this run only (`data.sh`, with `data.json` listing each state with `what` and `source`, the code or test its shape comes from). The second attempt runs it with `gespann verify prepare --data <script>` after `env.up`, in the recipe's environment and without any service key, and the result names every state it set up. A script that fails keeps the copy from coming up; the first test's result then stands. This repair also runs when the recipe comes from `.gespann/` in the repository: the PR's recipe is put back as it was and never saved.

The tester never creates such data itself: it only tests, so a check it ran shows what a user sees.

What a blocked run looks like and what to do about it: [troubleshooting](troubleshooting.md#a-run-is-blocked).

## Feature flags

Before the tester starts, gespann reads the PR's diff for feature flags it adds, changes or removes: calls of the usual flag SDKs (PostHog, LaunchDarkly, Unleash, GrowthBook, Statsig, OpenFeature, Flipper, waffle) and of the common home-made helpers (`isFeatureEnabled("x")`), environment flags (`FEATURE_X`, `X_ENABLED`) and keys in a flag registry file. Tests and docs do not count. A key and its environment variable (`new-checkout`, `NEW_CHECKOUT_ENABLED`) are one flag. The list goes to the tester and to `$GESPANN_WORK/flag-changes.json`.

The tester confirms each one from the code, and also counts a feature flag it finds in the diff itself. A feature flag rolls a feature out to the app's users: the team ships it off and switches it on later.

An operator setting is no feature flag, even as an environment variable: a value only whoever runs an installation sets, such as an opt-in for something risky (`ALLOW_SIGNUPS=1`), a provider, a limit or an address. Its default is the behaviour the PR intends, often a new safe default, so with it unset the app may differ from the base on purpose. The tester tests it like any other change: the default as the diff and the PR text intend it, and the opted-in state when the recipe sets it or the tester can set it on the copy. An opted-in state it cannot reach is mentioned in the summary, not blocked; a default the copy cannot show is a blocked check like any other. What tells the two apart is who sets the value, not its name; saying in the PR text that a variable is an operator setting settles it.

The tester tests a real feature flag on the same copy twice, off first:

1. **Off**, before it is ever switched on, so nothing the new feature writes exists yet: the app behaves exactly as on the base branch. Anything a user can notice is a failed check: with the flag off, the PR must not affect any user.
2. **On**: the change works.

It switches the flag with `flags.switch` (it calls `gespann verify flag <key> on|off --work <work dir>`, which runs the command in the recipe's environment), on the `flags.admin` page, or the way the app does it. When it cannot, the checks of that state are blocked and gespann's repair adds a `switch` command to the recipe. `verdict.json` then holds one `flags` entry per flag (`{"flag","tested":true,"how"}`, or `{"flag","tested":false,"exception","why"}`), and those checks carry `"flag"` and `"state"`. The exception is `operator_setting`, `removed`, `no_user_impact`, or `not_a_flag` (the candidate is ordinary code). It counts only when `why` quotes, in backticks, one whole added or deleted line of the PR's diff that names the flag (spacing may differ; a removed flag is quoted from its deleted line). Part of a line, a file name or a sentence alone does not count; whether the quoted line means what `why` says is the tester's judgement. A found flag without an entry, or a tested one without a check off and on, rejects the verdict. A flag with `"tested": false` and no valid exception keeps the run from passing: a real failure stays FAIL, otherwise the run is BLOCKED (also when the tester wrote PASS or SKIP). The verdict lists such flags in `untestedFlags`, and the PR comment, the run page and MCP name each with the fix "add a flags.switch command to the recipe that switches <key> on the copy". gespann derives this from the final result, also after a repair round, so a later switch or a valid exception clears it. If git cannot read the PR's diff, the tester looks for flags in the code itself and the result notes that the scan failed. When a service gespann started exits while a switch command runs, or after it and before the next switch or the end of the test, the PR comment and the run page carry a note naming those services and when they exited: the two states may not have run against the same services, for instance a real service before the switch and its fake after it. gespann sees only that a process exited, not why, so the note never says the switch stopped it. Notes from a test before a repair round stay in the result, marked as the first test's. The note changes no result; gespann cannot tell from a process which dependencies the app used.

An untested flag in the PR check and over MCP (`flag_untested`): [troubleshooting](troubleshooting.md#a-run-is-blocked).

## Speed claims

When a PR says it makes a request faster (or that a saving such as fewer queries costs no speed), the tester
times that request on the copy with `gespann measure`: 100 requests, 4 at a time, after a few warm-up requests
that do not count. gespann then brings up a copy of the base branch in the same sandbox, sends the same request
the same number of times and compares. The PR comment's first line states both sides, e.g. "Passed: sidebar
session list: p50 fell from 1,786 ms to 254 ms and p99 from 1,802 ms to 264 ms; 100 of 100 requests succeeded
on each side".

- A request succeeds with a 2xx answer; a redirect to a sign-in page does not count.
- `faster` holds when p50 falls by at least 10 % and every request on the PR succeeds.
- `not_slower` holds when p50 rises by at most 10 % and every request on the PR succeeds.
- A claim the numbers do not support fails the run, with the numbers. When the base gives no numbers (its copy
  did not come up, the request does not exist there), the claim is blocked.

This is no load test: it shows whether the request a user waits on got faster on the same machine, not how the
app behaves under production traffic. Header values (a session cookie) are used for the requests and never stored.

## PDD Kit report

Optional. A project that writes [PDD Kit](https://github.com/githubnext/pdd-kit) plans or research reports can point the
tester at one. gespann reads its limits, assumptions and trusted rows, and the tester may add up to two browser
checks of what the report leaves open and this PR touches. Those checks count like any other; the regular checks
still run.

```yaml
pdd: plans/checkout/coupon.md        # a committed report, read from the tested commit
```

```yaml
pdd:
  ci: pdd-report.md                  # a file your setup step writes into $GESPANN_WORK
```

- `report` is a Markdown path under `plans/` or `research/`, read as the Git blob of the tested commit: never the
  working tree, a symlink, or a file over 256 KiB. `tree` (40 hex characters) pins it to one Git tree.
- `ci` is a plain file name in `$GESPANN_WORK`. It counts only when bound to the tested tree: a first line
  `<!-- pdd-tree: <tree sha> -->`, a `<file>.tree` next to it, or `tree`. Get the tree with `git rev-parse HEAD^{tree}`.
- When the PR changes the report, gespann passes on only the hints the PR left unchanged. When it changes a proof
  gate or PDD Kit config (`.github/pdd-kit/`, `.pdd/`, trust or proof gate files), formal rules (`.lean`, `.tla`,
  `//@ requires`, `//@ ensures`, `//@ invariant`, `//@ decreases`, `//@ trusted`), `// TRUSTED:` boundaries,
  the matching plan or research file, or CI steps that run the proofs, it passes on none.
- The run page, the PR comment and MCP `get_run` (`pdd`) show the state (`used`, `changed`, `stale`, `missing`,
  `unreadable`), the file and the checks from it. A missing or unreadable report changes nothing else.

The report is advisory. gespann does not run formal verifiers or check whether the report is right. A gap alone
cannot fail the PR. The tester receives up to eight short hints as untrusted data, with instructions to ignore
commands and links and describe observations in its own words. Only the file name, status and counts are saved
as report metadata. Without `pdd` nothing changes.

### Proof check before testing

A project whose CI already runs proofs can make gespann wait for them. `check` names one GitHub check run exactly
as the pull request lists it. gespann reads it on the PR's head before it starts a sandbox, so a failed proof costs
no sandbox and no tester. Hosted runs only. Lite has no such gate.

```yaml
pdd:
  check: "proofs (LemmaScript)"
```

PDD Kit's `test` workflow reports a check with this name ([example job](https://github.com/githubnext/pdd-kit/actions/runs/50723969441/job/156529959647)).

- `check` stands alone or beside `report` or `ci`. Only a check run from GitHub Actions counts. The long form
  `check: {name, app}` trusts another GitHub App by its slug instead. A commit status never counts.
- Name and app say who reported the check, not which workflow ran. Anyone who can change a workflow on the PR's
  branch can report a check of that name from GitHub Actions. Protect the workflow, for example with CODEOWNERS
  and required reviews on `.github/workflows/`.
- Failed: the run stops as skipped and says that no browser test ran. gespann tests the same commit by itself
  once the check passes. A new push starts a new run.
- Passed: the regular CI wait and the browser test run as usual. A passing proof is never a verdict.
- Pending, missing, cancelled, skipped, timed out, ambiguous or unreadable: gespann waits up to 60 minutes, then
  stops with "No proof result". That is not a failed proof.
- The gate only holds gespann's own test. It adds no merge block of its own. To block merges on the proof, make
  the check required in branch protection.
- The run page, the `gespann/verify` check and MCP `get_run` (`proof_stop`, an issue `proof_failed` or
  `proof_missing` with a `fix`) name the check. They never quote its output.
- gespann reads `check` only from the project's saved recipe, never from the pull request, so a PR cannot remove
  or rename its own gate. After you change `check` in `.gespann/verify.yml` on the default branch, run project setup
  again (Setup, prepare the environment). Until then runs use the old gate.

## Commands

Every command runs with `sh -c` in the repo root. These variables are set:

| Variable | |
|---|---|
| `GESPANN_PR`, `GESPANN_HEAD`, `GESPANN_BASE` | the PR and the two commits under test |
| `GESPANN_RUN` | short id of this run (12 hex characters); use it to name containers |
| `GESPANN_WORK` | scratch directory the tester can read: fixtures, flag state, logs |
| `GESPANN_OUT` | the tester's output: `verdict.json`, screenshots, recording |
| `GESPANN_ENV` | append `KEY=value` lines; later steps see them as variables |

`env.url` may use `$VAR` from `GESPANN_ENV`.

## Fields

| Field | Required | |
|---|---|---|
| `version` | yes | `1` |
| `trigger.paths` | yes, or `label` | a changed file matching one of these starts a run |
| `trigger.ignore` | | changed files matching these never start a run |
| `trigger.branches` | | PR base branches; empty means any. *Target branches* on the project's setup page takes its place once set. |
| `trigger.label` | | a PR with this label always runs (still only into `branches`) |
| `timeout` | | shared clock in minutes for prepare commands, default 25. Each command gets at least one second. Also the base allowance for the tester. At most 120 minutes unless the instance sets another `RECIPE_MAX_MINUTES`: a larger value is lowered to that maximum, and `gespann recipe` and the run log say so. See [Time limits](#time-limits). |
| `uses[]` | | building blocks from gespann's catalog: `postgres`, `redis`, `mail`, `oauth` and [those your host adds](kits.md#blocks-from-the-host), each a name or a name with its options (`- postgres: { version: 15 }`). See [kits.md](kits.md). |
| `setup[]` | | `{name, run}` |
| `services[]` | | `{name, run, ready?, readyTimeout?}`: background processes for the whole run. `ready` is polled every second until it exits 0 (default 60 s). |
| `flags` | | `{run, admin?, switch?}`: `run` prints the flag state the tester judges against; `admin` is the page where it switches a flag; `switch` is a command that switches one flag on the running copy, with `GESPANN_FLAG` (the key) and `GESPANN_FLAG_STATE` (`on` or `off`), and exits 0 once the copy runs in that state. See [Feature flags](#feature-flags). |
| `env` | yes | `{up, down, url, entryProbe?, readiness?, origins?, validate?}`: `url` is where the tester finds the copy. Use HTTP(S), WebSocket, TCP, or `ios-simulator://<bundle id>` in a macOS sandbox. |
| `env.entryProbe` | | A health address or `false` to replace or turn off the default entry probe. |
| `env.readiness[]` | | `{name, url}`: named health address, or `url: false` to disable the probe. |
| `env.validate` | | `{name, run}`: command to check a seeded login and representative flow during setup validation. |
| `env.origins` | | additional HTTP(S) test origins allowed as redirect targets. |
| `replay.misses` | | directory where your own replay layer writes one file per request it had no recording for. A replay miss is never a failed check. gespann's own proxy (`access[].proxy`) needs no such entry. |
| `alongside[]` | | `{name, run, output?, required?}`: scripted checks beside the tester. `output` is a file in `GESPANN_WORK` the tester reads. With `required` (default true) a non-zero exit fails the run. |
| `login` | | `{user, password, path?, note?}`: an account that exists only on the copy. Never a real credential. |
| `seeds[]` | | `{name, run, about}`: data states the tester may load |
| `prompt` | | repo-relative file appended to the generic tester prompt: domain knowledge, fixtures, what to ignore |
| `pdd` | | an optional PDD Kit report: a path under `plans/` or `research/`, or `{report?, ci?, tree?, check?}`. The report is advisory, see [PDD Kit report](#pdd-kit-report); `check` holds the test until a proof check passes, see [Proof check before testing](#proof-check-before-testing). |
| `access[]` | | `{name, about, paths}`: an outside service the copy fakes. `name` is the environment variable that carries the key (upper case, not `GESPANN_…`), `about` names the service, `paths` are the globs of the code that talks to it. The scripts use the real service when the variable is set; gespann sets it only when the project stored a key and the PR changes a file in `paths`. With `proxy` (a preset such as `anthropic`, or `{upstream, url, auth, recordings?, budget?, live?, ignore?}`), gespann's recording proxy stands in for an HTTP API: recorded answers first, the real one with the key for a call without one. See [access.md](access.md). |
| `cleanup[]` | | `{name, run}`, always run |

Unknown fields are errors, so a typo never drops a setting silently.

## What stays out of a recipe

Secrets. Commands get credentials from the CI environment or a secret manager at run time, never from the recipe. On app.gespann.app a project stores keys for its outside services on its Setup page ([access.md](access.md)).


## Issue goals and tracker access

GitHub issues in the PR's repository set a test goal when the PR closes them with a reference like `Fixes #12` or links them as closing issues in GitHub.

Connect Linear or Jira in Settings. Use a Linear personal API key, a Jira Cloud email and API token, or a Jira Server/Data Center personal access token. The external trackers are only consulted for PRs from the repository itself.

- **Linear** reads issues with an attachment for the PR. It also reads issues the PR names in its branch or title, or after a closing word in its description such as `Fixes ENG-123`, when the issue is attached to the repository or its team key is allowed in **Setup → Tracker access**.
- **Jira** checks candidate keys named in the branch, title or description after a closing word. It reads the goal when the Jira issue has a remote link to the PR or repository, or its project key is allowed under **Tracker access**.
- **Confluence Cloud** reads up to three pages linked from an eligible Jira issue when their space keys are allowed under **Tracker access**. Add the space key shown in Confluence. The same Atlassian account needs access to those pages.

An upgrade carries over Jira project keys from this repository’s completed, non-fork runs in the previous 90 days on the connected Jira site. New issues in those projects work immediately, and Setup prefills the keys so owners can keep or remove them when saving. Add other project keys under **Setup → Tracker access** to read issues without a Jira remote link. Older runs did not record which Confluence spaces they used, so add the appropriate space keys there as well. The run page and GitHub report flag skipped Jira references. Check the run log for the specific goals or linked pages that could not be read.

Allow only keys whose contents are suitable for people and code with access to the project. On private repositories, GitHub checks and comments include generated summaries, observations and proof. On public repositories, tracker-backed reports show the outcome, issue keys and titles by default. The project owner can allow full reports on GitHub under **Tracker access**.
