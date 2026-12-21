import { createHash } from "node:crypto";

/**
 * The agent skill the MCP server hands out (the MCP skills extension, io.modelcontextprotocol/skills):
 * what a coding agent does once its PR is tested. It waits for the result, fixes what the tester
 * found, and shows the person what the tester saw, so nobody has to open GitHub to know.
 */

export const SKILL_NAME = "gespann";
export const SKILL_URI = `skill://${SKILL_NAME}/SKILL.md`;
export const SKILL_DESCRIPTION =
  "Use after you open or push to a pull request in a repository that gespann tests (the PR gets the check gespann/verify): wait for gespann's result, fix what its tester found, then show the user what the tester saw, with screenshots.";

export const SKILL_MD = `---
name: ${SKILL_NAME}
description: ${JSON.stringify(SKILL_DESCRIPTION)}
---

# gespann: wait, fix, show

gespann tests each pull request in a production-near copy of the app. An independent tester clicks through the change and writes a verdict with screenshots and a video. This skill has two goals: your PR gets better because you act on what the tester found, and the user sees what the tester saw without opening GitHub.

## 1. Wait for the result

Opening a PR or pushing to it starts a gespann run (the check \`gespann/verify\`). A run usually takes 15 to 40 minutes. While it runs, \`get_run\` returns \`wait\`: how long this project's runs usually take and when to ask again.

- If your host wakes you when a PR's checks change (T3 Code: \`watch_pull_request\`, or any PR watcher of its own), use it and end your turn. Do not poll as well.
- Otherwise call \`get_run\` with repo and pr, wait \`wait.ask_again_in_minutes\`, and call it once more. Repeat until its status is \`done\`, \`failed\` or \`cancelled\`. Keep each wait shorter than your command timeout, and never call it in a tight loop.
- On every wake, call \`get_run\` with repo and pr. Go on to step 2 only when its \`head\` is the commit you pushed and its \`status\` is \`done\` or \`failed\` (a failed run will not change). A run that is \`queued\` or \`running\` means wait again; another check may have woken you. A \`cancelled\` run of your commit was stopped: tell the user and stop waiting. A run of an older commit, cancelled or not, is the next point's case.
- If \`get_run\` says gespann has no run of the PR, or its run is for an older commit, ask again after 2 minutes, at most 5 times: a first run can take a moment to appear. If there is still none of your commit, tell the user that no gespann test has appeared (gespann skips drafts and PRs outside the recipe's triggers); do not claim it passed. If an earlier commit was tested but yours started no run, call \`rerun\` once.
- If the \`gespann/verify\` check says it waits for a maintainer, the PR comes from a fork: gespann tests it only after a maintainer reads the change and comments \`/gespann test <full commit SHA>\` with the exact command the check names, again after each push (with \` anyway\` appended when gespann's scan says the commit looks malicious). \`rerun\` cannot start it. Tell the user and stop waiting.

## 2. Act on it

Read \`outcome\` and \`issues\` from \`get_run\`. Look at gespann's own problems first: \`verdict_rejected\` (the tester wrote no valid verdict, so the run counts as FAIL) and \`run_error\` (gespann failed) are not bugs anyone saw in the app. Do not change product code for them: call \`rerun\` once when the cause looks transient, otherwise report the text. A \`run_note\` is context only.

When \`merge_gate.mode\` is \`confirmed\`, check \`decision.attempts\` first. Do not retry exhausted credits or an invalid sign-in. If a second attempt already ran, report the remaining environment problem without another automatic rerun. A warning releases the hold but does not authorize a merge.

- **comparison_inconclusive**: investigate the same steps on the base and PR with identical inputs. Document what you tried, what worked on each revision and any missing evidence in your report. Do not assume a product or recipe bug.
- **PASS**: go to step 3. If \`get_run\` includes \`recipe_patch\`, gespann patched \`.gespann/\` for this run only to unblock a check: read \`recipe-patch.diff\` with \`get_run_file\` and commit the recipe fix to the PR (or tell the user) so future runs do not hit the same gap.
- **FAIL** (\`check_failed\`, \`goal_missed\`, \`target_missed\`): the tester saw the change not work, or not look like the target image in the PR or its issue (its \`proof\` names the target first, then the copy's screenshot). Read \`observed\`; when the text is not enough, look at the screenshot with \`get_run_file\`. Fix the cause in the product code, run the repo's own checks and push. The push starts a new run: back to step 1. After two fix rounds, stop and tell the user what is still open.
- When you are sure the tester is wrong (it misread the PR or the app), do not change code to please it. Say so in step 3 and show the screenshot.
- **BLOCKED** (\`check_blocked\`, \`goal_blocked\`, \`flag_untested\`): the tester could not test because the copy of the app lacked something (a fake service, seed data, a fixture scenario, a flag), not because of the PR. Never change product code to get around the test environment.
  - When the repository keeps its own recipe in \`.gespann/verify.yml\` or test fixtures in the repo and the issue has a setup gap (\`fix\` describes a missing demo scenario, fake, or seed): update \`.gespann/\` or the test fixture in this PR (read \`recipe-patch.diff\` with \`get_run_file\` first if \`recipe_patch\` is present), run the repo's own checks, and push. The push starts a new run: back to step 1.
  - Otherwise, if the cause looks transient (a timeout, a sandbox that did not start), call \`rerun\` once; if not, report it in step 3.
- **pre_existing**: gespann ran it on the base branch without the PR and it failed there the same way. Mention it; fix it only when the PR is meant to. A BLOCKED run whose only issues are \`pre_existing\` could not show the change at all: a step before it fails on the base branch too. Tell the user which step (\`observed\` quotes the server's error), and \`rerun\` once the base is fixed.
- **merge_conflict**: the PR was not tested. Resolve the conflict, push, back to step 1.
- **proof_failed**, **proof_missing**: a proof check the recipe names (\`proof_stop\`) failed or did not report, so no browser test ran. Fix that upstream check or its job as \`fix\` says and push; do not change the app for it.
- **SKIP**: the PR changes nothing gespann tests. Say so in one sentence.

gespann's tools never approve or merge. Whether you merge follows the user's own instructions, not this skill.

## 3. Show the user

Write in the user's language, for someone who did not watch. The first sentence says what the result means for them, not the verdict word. For example:

- PASS: "gespann tested the change in a copy of the app and it works; from gespann's side it can be merged."
- FAIL fixed: "gespann found that <what broke>; I fixed it and the new test passes."
- FAIL open: "gespann found that <what broke>, and it is still open: <why>."
- BLOCKED: "gespann could not fully test it because <what the copy lacked>. That is not a fault of the PR; check <what> by hand."

Then show the screenshots from \`show_user.screenshots\` of the newest run, at most three, each as a Markdown image followed by one line on what the tester saw:

\`\`\`markdown
![<check>](<url>)
<observed>
\`\`\`

When a screenshot has \`before\` (the same view on the base branch without the PR), show that image first with "Before:", then the PR's with "After:".

Use the URLs as they are: they are public behind an unguessable token and render in chat apps and on GitHub. Do not download them. End with the video (\`show_user.video\`, when it is not null) and the run page (\`show_user.run\`) as links. Without screenshots, say so; \`media_deleted\` says when they were deleted after the PR closed.
`;

const bytes = Buffer.from(SKILL_MD, "utf8");

/** The skill entry of skills/list and skills/get: its one file with digest and size. */
export const SKILL_ENTRY = {
  uri: SKILL_URI,
  frontmatter: { name: SKILL_NAME, description: SKILL_DESCRIPTION },
  resources: [{ uri: SKILL_URI, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, size: bytes.length }],
};

/** SKILL.md as an MCP resource, so clients without the skills extension read it as a plain resource. */
export const SKILL_RESOURCE = { uri: SKILL_URI, name: SKILL_NAME, title: "gespann: wait, fix, show", description: SKILL_DESCRIPTION, mimeType: "text/markdown", size: bytes.length };
