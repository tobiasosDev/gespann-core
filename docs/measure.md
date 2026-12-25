# Measuring the acceptance agent

A pilot counts the same way in every repo, so its numbers can be compared.

## Unit

One verdict: one run on one PR head. A rerun on the same head is another verdict. Only `FAIL` and `BLOCKED` verdicts are classified; `PASS` and `SKIP` are counted, not classified.

## Cause of a FAIL or BLOCKED verdict

Read the verdict's checks, the PR's later commits and the review. Give each failed or blocked check one cause:

| Cause | The check failed or was blocked because … | Evidence |
|---|---|---|
| real bug | the code under test was wrong | a later commit in the same PR fixes it, or a reviewer confirms it |
| environment gap | the copy could not produce what the check needed: missing seed data, fake provider, credential, service, or a recording for a new call site | the observation names what was missing |
| false alarm | the behaviour was correct and the tester judged it wrong, including a replay miss counted as a failure | the same flow works in production or on a rerun |
| other | the run itself broke: timeout, crash, infrastructure | job log |

A check that ran on data gespann's repair set up for the run (the run's *Data set up for this test*) gets its cause like any other. A failure that only appears on a record the app could never write in production is a false alarm, not a real bug; say so in the evidence.

The verdict takes the first cause in this order that any of its checks has: real bug, environment gap, false alarm, other. A verdict that found one real bug counts as a real-bug verdict, even if other checks hit gaps.

## Numbers

- **Real-bug share** = real-bug verdicts / (FAIL + BLOCKED verdicts). Goal: up.
- **Environment-gap share** = environment-gap verdicts / (FAIL + BLOCKED verdicts). Goal: down.
- **Acceptance time per PR**: minutes a human spends testing the PR by hand before merge. Goal: down.

- **Data-gap rescues**: BLOCKED first attempts whose second attempt ran on set-up data, split by what it ended as (PASS, real-bug FAIL, false-alarm FAIL, still BLOCKED). Goal: few still BLOCKED, no false alarms.

Report each share with its counts (for example `3 / 20`), the period and the number of PRs, never as a bare percentage.

## Counted by gespann

A project's **Weekly report** (its page in the app, and a mail to its owner every Monday) counts the rules above from the runs alone, for one week, Monday to Sunday (UTC). It is a first count, not the final one: gespann cannot read a reviewer's comment or tell a replay miss from a real failure, so a verdict without evidence stays *not clear yet* instead of being guessed.

- **Runs** that ended in the week, by when they ended: verdicts (PASS, FAIL, BLOCKED, SKIP), runs that could not test (no verdict: sandbox, agent or plan stopped them; counted apart, as in the run list's *error*), and runs that tested nothing because of a merge conflict. Runs = verdicts + could not test + conflicts. Superseded runs do not count.
- **PRs tested**: PRs with at least one verdict in the week.
- **Cause** of each FAIL and BLOCKED verdict, the first that applies:
  1. *real bug*: a failed check (not one that fails the same way on the base branch), a missed issue goal or a missed target image, and a later commit of the PR passed (PASS; a SKIP shows nothing), while the same head never passed;
  2. *environment gap*: a blocked check or issue goal;
  3. *false alarm*: a failed check, and a rerun of the same head passed (PASS);
  4. *other*: no valid verdict (none written, or rejected: the run's problems);
  5. *not clear yet*: none of these, e.g. no later run yet, or the PR was merged without one.

  The causes add up to FAIL + BLOCKED. Each share is shown with its total (`1 / 7`). Evidence that comes after the week (a fix pushed on Monday) counts for the verdict's week when the report is read again; the mail shows what was known on Monday.
- **Gaps gespann fixed itself**: runs whose repair started (`repair.stage` in the job's journal), of those the ones whose copy was fixed so the tester ran again (`a2.reset`), how many of those ran on data set up for the run, and what they ended as.
- **Merged PRs**: PRs merged in the week, as far as gespann heard.
- **Acceptance time per PR** is not counted: gespann does not see how long someone tests a PR by hand.

The **Overview** page adds the same counts up across every project the user can see, per week, for the last 4, 12 or 26 weeks. The MCP tool `get_stats` and `GET /api/overview?weeks=` return the same numbers. They also add up `tokens`: what the Codex steps of the runs that ended used (tester, repair, base test), as Codex reports them at the end of each step. `input` includes `cached`. Steps of Claude Code, Copilot and Grok, cancelled runs and steps that ran out of time record no tokens. A FAIL verdict where no later run of the PR passed yet counts as *still failing*. The table per project lists every project the user can see, also those without a test in the period. It is not counted as a real bug until a later commit passes.

## Push to verdict

The target is **five minutes from push to the first tester verdict**. The start is
GitHub's repository activity placing the exact head SHA on the PR's head ref
(push, force push, branch creation or merge). Its author and commit dates do not
measure when the branch moved. The end is when GitHub acknowledges publication
of the completed check with a tester PASS, FAIL, BLOCKED or SKIP. Queueing, CI,
time before PR opening and waits across reruns all count. CI skips, human
approvals, merge conflicts and failures without a tester verdict do not end the clock.

The weekly report groups by project, PR, SHA and push timestamp. The first
publication determines its UTC week. The median averages the two middle values
for an even sample. P90 is nearest rank. The sample size excludes local runs,
older uninstrumented runs, unavailable fork/ref activity and unpublished checks.
Gespann looks for the latest matching push in the ref's 100 newest activities.
Missing timestamps stay unknown. There is no historical backfill.

Open the project's weekly report or query the authenticated
`GET /api/projects/:id/report?week=YYYY-MM-DD`. The `timing` object returns
`samples`, `median_ms`, `p90_ms` and the three phases with the greatest total
measured milliseconds across runs finished that week. Overlapping and enclosing
phases (for example, screenshots inside checks) are timed independently. Their
sum is not wall time.

Open **Run details**, then **Run timeline** on a run, read `spans` in `GET /api/runs/:id` or use MCP
`get_run`. MCP `get_run` keeps unfinished spans, `Timing incomplete` warnings and spans of at least 1,000 ms in `spans`, and summarizes shorter finished spans in `spans_under_1s` (`count`, `elapsed_ms`); `GET /api/runs/:id` returns all spans. Attempt 1 tests the PR, 2 repairs and retests it, 3 checks the base,
and 0 covers final publication and artifact transfer. Endpoints are Unix
milliseconds. A null end means the worker never recorded completion, including
after takeover. Known failures and cancellations retain their outcome. The PR comment shows elapsed test time from start to finish.

Timing uses bounded background writers. If a writer is busy, a sandbox read times out or
a worker stops before its observations are complete, the timeline shows **Timing incomplete**.
The verdict can arrive before the final observations. An older tester writing progress directly may finish between
polls, leaving its check start unknown. The tester's `gespann progress WORK`
command stamps updates at source. A recipe step can print exactly
`gespann-cache: hit` or `gespann-cache: miss` on stdout when it knows the
answer. Otherwise cache status is unknown.

Operators can filter the UI server's JSON logs with
`jq 'select(.event == "run_phase_totals") | {project, run, phase_ms}'`.
