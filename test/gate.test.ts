import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { judge } from "../src/verify/verdict.ts";
import { Hono } from "hono";
import { createApp, sendFile } from "../src/server/app.ts";
import { renderComment } from "../src/server/comment.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db, type Project } from "../src/server/db.ts";
import { applyGate, gateLine, withPrLock } from "../src/server/gate.ts";
import type { Github, PullRequest } from "../src/server/github.ts";
import { drainRunPublications, checkConclusion, publishRun } from "../src/server/jobs.ts";

const RECIPE = `
version: 1
trigger:
  paths: ["src/**"]
env:
  up: "true"
  down: "true"
  url: http://127.0.0.1:3000
`;

function pr(over: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 7,
    node_id: "PR_7",
    title: "t",
    body: null,
    draft: false,
    state: "open",
    head: { sha: "a".repeat(40), ref: "f", repo: { full_name: "o/r" } },
    base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "o/r", id: 42 } },
    labels: [],
    html_url: "",
    ...over,
  };
}

/** Records what gespann asks of GitHub; the PR is whatever the test sets. */
class FakeGithub {
  async collaboratorPermission() { return { user: { id: 2 }, permission: "write" }; }
  calls: string[] = [];
  comments: string[] = [];
  current = pr();
  async matchChangedFiles() {
    return "no-match"; // does not match the recipe's paths: only the label starts a run
  }
  async createCheck() {
    this.calls.push("check");
    return 1;
  }
  checks: { id: number; conclusion?: string; title?: string }[] = [];
  checkSummary = "";
  async updateCheck(_i: number, _r: string, id: number, f: { conclusion?: string; title?: string; summary?: string }) {
    if (f.summary !== undefined) this.checkSummary = f.summary;
    this.checks.push({ id, conclusion: f.conclusion, title: f.title });
  }
  async setDraft(_i: number, _id: string, draft: boolean) {
    this.calls.push(draft ? "draft" : "ready");
    this.current = { ...this.current, draft };
  }
  async comment(_i: number, _r: string, _n: number, body: string) {
    this.comments.push(body);
    this.calls.push(`comment:${body.slice(0, 20)}`);
    return 5;
  }
  async pull() {
    return this.current;
  }
  editedComment = "";
  async updateComment(_i: number, _r: string, _id: number, body: string) {
    this.editedComment = body;
    this.calls.push("edit");
  }
}

function setup(shared = false) {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-gate-")) });
  const path = join(config.dataDir, "test.sqlite");
  const db = new Db(shared ? path : ":memory:");
  const app = { appId: "1", slug: "gespann-test", privateKey: "x", webhookSecret: "whs", clientId: "c", clientSecret: "s" };
  db.setSetting("github_app", JSON.stringify(app));
  const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  const id = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/r", repo_id: 42, default_branch: "main" });
  db.updateProject(id, { setup: "ready", active: 1, recipe: RECIPE, gate: 1 });
  db.setRepos(u.id, [{ role: "manage", repo_id: 42, installation_id: 9, account: "o", full_name: "o/r", private: true, default_branch: "main" }]);
  const session = "s".repeat(64);
  db.createSession(session, u.id);
  const gh = new FakeGithub();
  const github = () => gh as unknown as Github;
  const tasks: Promise<void>[] = [];
  const server = createApp({ config, db, github, githubReady: () => true, webhookTask: (task) => { tasks.push(task); } });
  // Every event GitHub sends has a body of its own (ids, times); the same signed body again is a replay.
  let sent = 0;
  const send = async (event: string, payload: Record<string, unknown>) => {
    const body = JSON.stringify({ repository: { id: 42 }, ...payload, fixture_event: ++sent });
    const sig = `sha256=${createHmac("sha256", "whs").update(body).digest("hex")}`;
    assert.equal((await server.request("/github/webhook", { method: "POST", body, headers: { "x-github-event": event, "x-hub-signature-256": sig } })).status, 202);
    await Promise.all(tasks.splice(0));
  };
  const settings = (name: string, value: object) => server.request(`/api/projects/${id}/${name}`, {
    method: "POST",
    headers: { Cookie: `gs=${session}`, "x-gespann": "1", "Content-Type": "application/json" },
    body: JSON.stringify(value),
  });
  return { db, gh, github, send, config, path, settings, switchOff: () => settings("gate", { gate: false }), project: () => db.project(id)! };
}

const person = { id: 2, login: "tobi", type: "User" };
const bot = { id: 3, login: "gespann-test[bot]", type: "Bot" };

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

for (const [setting, body] of [["gate", { gate: false }], ["branches", { branches: ["release"] }]] as const) {
  test(`changing ${setting} during the webhook's first pull prevents the hold`, async () => {
    const { db, gh, send, settings, project } = setup();
    const started = signal();
    const resume = signal();
    gh.current = pr({ labels: [{ name: "gespann" }] });
    gh.pull = async () => {
      started.resolve();
      await resume.promise;
      return gh.current;
    };
    const delivery = send("pull_request", { action: "labeled", label: { name: "gespann" }, pull_request: gh.current, sender: person });
    await started.promise;
    try {
      assert.equal((await settings(setting, body)).status, 200);
    } finally {
      resume.resolve();
    }
    await delivery;
    await withPrLock(project(), 7, async () => {});
    assert.equal(gh.current.draft, false);
    assert.ok(!db.hold(project().id, 7)?.held);
    assert.deepEqual(gh.calls, []);
  });

  test(`changing ${setting} while GitHub converts the PR to draft repairs the late hold`, async () => {
    const { db, gh, github, settings, project } = setup();
    const p = project();
    const started = signal();
    const resume = signal();
    const setDraft = gh.setDraft.bind(gh);
    gh.setDraft = async (installation, node, draft) => {
      if (draft) {
        started.resolve();
        await resume.promise;
      }
      await setDraft(installation, node, draft);
    };
    gh.current = pr({ labels: [{ name: "gespann" }] });
    // Separate processes have independent PR locks. Let the settings handler finish first.
    const hold = applyGate({ db, github, baseUrl: "https://x" }, p, gh.current);
    await started.promise;
    try {
      assert.equal((await settings(setting, body)).status, 200);
      await withPrLock(p, 0, async () => {});
      await withPrLock(p, 7, async () => {});
      assert.equal(db.hold(p.id, 7)?.held, 0);
    } finally {
      resume.resolve();
    }
    assert.equal(await hold, "off");
    assert.equal(gh.current.draft, false);
    assert.equal(db.hold(p.id, 7)?.held, 0);
    assert.deepEqual(gh.calls, ["draft", "ready"]);
  });
}

test("merge gate: the label holds the PR as a draft until its head passes", async () => {
  const { db, gh, github, send, project } = setup();
  const deps = { db, github, baseUrl: "https://x" };
  const labeled = pr({ labels: [{ name: "gespann" }] });
  gh.current = labeled;
  await send("pull_request", { action: "labeled", label: { name: "gespann" }, pull_request: labeled, sender: person });
  assert.deepEqual(gh.calls, ["draft", "check"], "held first, then the label alone starts a run");
  const run = db.runForHead(project().id, 7, labeled.head.sha)!;
  assert.equal(run.status, "queued");
  assert.equal(db.hold(project().id, 7)?.held, 1);

  // Our own draft change comes back as a webhook from the bot: no approval, no second run.
  await send("pull_request", { action: "converted_to_draft", pull_request: gh.current, sender: bot });
  await send("pull_request", { action: "labeled", label: { name: "gespann" }, pull_request: labeled, sender: person });
  assert.deepEqual(gh.calls, ["draft", "check"]);

  // A failed or skipped test keeps it held; only a pass releases it.
  const skip = { verdict: "SKIP", summary: "Only docs changed." };
  const rejected = judge(JSON.stringify({ ...skip, checks: [{ expect: "Open the invoice", observed: "Server error", result: "fail" }] }), () => true);
  assert.match(rejected.problems.join("\n"), /SKIP with a failed check/);
  db.updateRun(run.id, { status: "done", outcome: rejected.outcome });
  assert.equal(await applyGate(deps, project(), gh.current), "failed");
  db.updateRun(run.id, { status: "done", outcome: judge(JSON.stringify(skip), () => true).outcome });
  assert.equal(await applyGate(deps, project(), gh.current), "skipped");
  assert.deepEqual(gh.calls, ["draft", "check"]);

  // A release GitHub refuses keeps the hold, so the next attempt retries it.
  db.updateRun(run.id, { status: "done", outcome: "PASS" });
  const ok = gh.setDraft;
  gh.setDraft = async () => {
    throw new Error("GitHub 502");
  };
  await assert.rejects(applyGate(deps, project(), gh.current));
  assert.equal(db.hold(project().id, 7)?.held, 1);
  gh.setDraft = ok;
  assert.equal(await applyGate(deps, project(), gh.current), "passed");
  assert.deepEqual(gh.calls, ["draft", "check", "ready"]);
  assert.equal(db.hold(project().id, 7)?.held, 0);

  // A new push has to pass again.
  gh.current = { ...gh.current, head: { ...gh.current.head, sha: "c".repeat(40) } };
  await send("pull_request", { action: "synchronize", pull_request: gh.current, sender: person });
  assert.deepEqual(gh.calls.slice(3), ["draft", "check"]);
});

test("merge gate: events that arrive together or late act on the PR as it is now", async () => {
  const { db, gh, send, project } = setup();
  const before = pr(); // the "opened" snapshot, without the label
  gh.current = pr({ labels: [{ name: "gespann" }] });
  await Promise.all([
    send("pull_request", { action: "opened", pull_request: before, sender: person }),
    send("pull_request", { action: "labeled", label: { name: "gespann" }, pull_request: gh.current, sender: person }),
  ]);
  assert.deepEqual(gh.calls, ["draft", "check"], "one hold, one run, not undone by the stale snapshot");
  assert.equal(db.hold(project().id, 7)?.held, 1);
  // A late "Ready for review" click for an older head does not release the current one.
  await send("pull_request", { action: "ready_for_review", pull_request: { ...before, head: { ...before.head, sha: "9".repeat(40) } }, sender: person });
  assert.equal(db.hold(project().id, 7)?.held, 1);
  assert.equal(db.hold(project().id, 7)?.approved_head ?? null, null);
  // A late synchronize for an old head neither cancels nor duplicates the current head's run.
  await send("pull_request", { action: "synchronize", pull_request: { ...before, head: { ...before.head, sha: "0".repeat(40) } }, sender: person });
  assert.deepEqual(gh.calls, ["draft", "check"]);
  assert.equal(db.runForHead(project().id, 7, gh.current.head.sha)?.status, "queued");
});

test("merge gate: a person releases a held PR by comment, by Ready for review, or by removing the label", async () => {
  const { db, gh, send, project } = setup();
  gh.current = pr({ labels: [{ name: "gespann" }] });
  await send("pull_request", { action: "opened", pull_request: gh.current, sender: person });
  assert.deepEqual(gh.calls, ["draft", "check"]);

  // Comments from people without access, other text, and bots do nothing.
  const say = (body: string, author_association: string, sender = person) => send("issue_comment", { action: "created", issue: { number: 7, pull_request: {} }, comment: { body, author_association, user: sender }, sender });
  await say("/gespann approve", "NONE", { id: 4, login: "visitor", type: "User" });
  await say("looks good", "OWNER");
  await say("/gespann approve", "OWNER", bot);
  assert.deepEqual(gh.calls, ["draft", "check"]);
  await say(`/gespann approve ${gh.current.head.sha}`, "OWNER");
  assert.equal(gh.calls[2], "ready");
  assert.match(gh.calls[3] ?? "", /^comment:\*\*Released\*\* by @/);
  assert.equal(db.hold(project().id, 7)?.approved_head, gh.current.head.sha);
  assert.deepEqual(gh.checks.at(-1), { id: 1, conclusion: "neutral", title: "Approved by @tobi without a passing test" }, "a required check lets it merge");

  // Ready for review by a person on a held PR counts as approval of that head.
  gh.current = { ...gh.current, head: { ...gh.current.head, sha: "d".repeat(40) } };
  await send("pull_request", { action: "synchronize", pull_request: gh.current, sender: person });
  assert.deepEqual(gh.calls.slice(4), ["draft", "check"]);
  gh.current = { ...gh.current, draft: false };
  await send("pull_request", { action: "ready_for_review", pull_request: gh.current, sender: person });
  assert.equal(db.hold(project().id, 7)?.approved_head, gh.current.head.sha);
  assert.equal(db.hold(project().id, 7)?.held, 0);

  // Removing the label releases a held PR.
  gh.current = { ...gh.current, head: { ...gh.current.head, sha: "e".repeat(40) } };
  await send("pull_request", { action: "synchronize", pull_request: gh.current, sender: person });
  assert.equal(gh.calls.at(-1), "check");
  assert.equal(db.hold(project().id, 7)?.held, 1);
  gh.current = { ...gh.current, labels: [] };
  await send("pull_request", { action: "unlabeled", label: { name: "gespann" }, pull_request: gh.current, sender: person });
  assert.deepEqual(gh.calls.slice(-2), ["ready", "edit"], "released, and the one gespann comment says so");

  // Without the label, an approve comment still ends the head's check, so a required check lets it
  // merge; a head gespann never started on gets a check for it. The PR stays as it is.
  gh.current = { ...gh.current, head: { ...gh.current.head, sha: "f".repeat(40) }, draft: false };
  const calls = gh.calls.length;
  await say(`/gespann approve ${gh.current.head.sha}`, "OWNER");
  assert.equal(db.hold(project().id, 7)?.approved_head, gh.current.head.sha);
  assert.deepEqual(gh.calls.slice(calls), ["check"]);
  assert.equal(gh.checks.at(-1)?.conclusion, "neutral");
});

test("merge gate: missing, malformed, and stale approval SHAs get the exact command and leave the PR held", async () => {
  const { db, gh, send, project } = setup();
  gh.current = pr({ labels: [{ name: "gespann" }] });
  await send("pull_request", { action: "opened", pull_request: gh.current, sender: person });
  const command = `/gespann approve ${gh.current.head.sha}`;
  const say = (body: string) => send("issue_comment", { action: "created", issue: { number: 7, pull_request: {} }, comment: { body, user: person }, sender: person });
  for (const [body, reason] of [
    ["/gespann approve", /full commit SHA/],
    [`${command}\nThanks!`, /on its own/],
    [`/gespann approve ${"9".repeat(40)}`, /PR's head is now/],
  ] as const) {
    const before = gh.comments.length;
    await say(body);
    assert.equal(gh.comments.length, before + 1, body);
    const reply = gh.comments.at(-1) ?? "";
    assert.match(reply, reason);
    assert.ok(reply.includes(`\`\`\`\n${command}\n\`\`\``), reply);
    assert.equal(db.hold(project().id, 7)?.held, 1);
    assert.equal(db.hold(project().id, 7)?.approved_head, null);
    assert.deepEqual(gh.checks, []);
  }
  await say(command);
  assert.equal(db.hold(project().id, 7)?.approved_head, gh.current.head.sha);
  assert.equal(db.hold(project().id, 7)?.held, 0);
});

test("merge gate: a run that starts after the approval keeps the head's check neutral", async () => {
  const { db, gh, send, project } = setup();
  gh.current = pr();
  await send("issue_comment", { action: "created", issue: { number: 7, pull_request: {} }, comment: { body: `/gespann approve ${gh.current.head.sha}`, user: person }, sender: person });
  gh.current = pr({ labels: [{ name: "gespann" }] });
  await send("pull_request", { action: "labeled", label: { name: "gespann" }, pull_request: gh.current, sender: person });
  assert.equal(db.runForHead(project().id, 7, gh.current.head.sha)?.status, "queued", "the test still runs");
  assert.deepEqual(gh.calls, ["check", "check"], "approved: not held as draft");
  const approved = { id: 1, conclusion: "neutral", title: "Approved by @tobi without a passing test" };
  assert.deepEqual(gh.checks, [approved, approved], "the new run's check too");
});

test("merge gate: an approval leaves a passed head's green check alone", async () => {
  const { db, gh, send, project } = setup();
  gh.current = pr({ labels: [{ name: "gespann" }] });
  await send("pull_request", { action: "opened", pull_request: gh.current, sender: person });
  const run = db.runForHead(project().id, 7, gh.current.head.sha)!;
  db.updateRun(run.id, { status: "done", outcome: "PASS" });
  await send("issue_comment", { action: "created", issue: { number: 7, pull_request: {} }, comment: { body: `/gespann approve ${gh.current.head.sha}`, user: person }, sender: person });
  assert.equal(db.hold(project().id, 7)?.approved_head, gh.current.head.sha);
  assert.deepEqual(gh.checks, []);
});

test("merge gate: PRs without the label and the author's own drafts are left alone", async () => {
  const { gh, send } = setup();
  await send("pull_request", { action: "opened", pull_request: pr(), sender: person });
  await send("pull_request", { action: "opened", pull_request: pr({ draft: true, labels: [{ name: "gespann" }] }), sender: person });
  assert.deepEqual(gh.calls, [], "no matching paths, no label: nothing; a draft by its author: not tested, not touched");
});

test("a PR merged or closed while its run waits: the queued run is cancelled and its check skipped", async () => {
  const { db, gh, send, project } = setup();
  gh.current = pr({ labels: [{ name: "gespann" }] });
  await send("pull_request", { action: "labeled", label: { name: "gespann" }, pull_request: gh.current, sender: person });
  const run = db.runForHead(project().id, 7, gh.current.head.sha)!;
  assert.equal(run.status, "queued");
  // A late "closed" for a PR reopened since leaves its run alone.
  await send("pull_request", { action: "closed", pull_request: { ...gh.current, state: "closed" }, sender: person });
  assert.equal(db.run_(run.id)?.status, "queued");
  assert.deepEqual(db.closedPrs(project().id), [], "still open on GitHub: not marked closed");
  gh.current = { ...gh.current, state: "closed", merged: true };
  await send("pull_request", { action: "closed", pull_request: gh.current, sender: person });
  const after = db.run_(run.id)!;
  assert.equal(after.status, "cancelled");
  assert.equal(after.error, "the PR was merged before its test started");
  assert.equal(db.jobOfRun(run.id)?.status, "cancelled", "the orchestrator never picks it up");
  assert.deepEqual(gh.checks, [{ id: 1, conclusion: "skipped", title: "Skipped: the PR was merged" }]);
  assert.deepEqual(db.closedPrs(project().id), [{ pr: 7, merged: true }], "the Runs page moves it to merged or closed");
  // Reopened: it is open again.
  gh.current = { ...gh.current, state: "open", merged: false };
  await send("pull_request", { action: "reopened", pull_request: gh.current, sender: person });
  assert.deepEqual(db.closedPrs(project().id), []);
});

test("files answer byte ranges, which Safari on iOS needs to play a video", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-range-"));
  writeFileSync(join(dir, "v.mp4"), "0123456789");
  const app = new Hono();
  app.get("/v", (c) => sendFile(c, join(dir, "v.mp4"), "no-cache"));
  const full = await app.request("/v");
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  const etag = full.headers.get("etag");
  const lastModified = full.headers.get("last-modified");
  assert.ok(etag, "ETag validator is set");
  assert.ok(lastModified, "Last-Modified validator is set");
  assert.equal(await full.text(), "0123456789");
  assert.equal((await app.request("/v", { headers: { "If-None-Match": etag } })).status, 304);
  assert.equal((await app.request("/v", { headers: { "If-None-Match": etag, Range: "bytes=0-1" } })).status, 304);
  const part = await app.request("/v", { headers: { Range: "bytes=0-1", "If-Range": etag } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), "bytes 0-1/10");
  assert.equal(await part.text(), "01");
  const stale = await app.request("/v", { headers: { Range: "bytes=0-1", "If-Range": '"stale"' } });
  assert.equal(stale.status, 200);
  assert.equal(await stale.text(), "0123456789");
  assert.equal(await (await app.request("/v", { headers: { Range: "bytes=7-" } })).text(), "789");
  assert.equal(await (await app.request("/v", { headers: { Range: "bytes=-2" } })).text(), "89");
  assert.equal((await app.request("/v", { headers: { Range: "bytes=20-" } })).status, 416);
});

test("the PR comment shows what needs a person and folds the rest away", () => {
  const judged = judge(
    JSON.stringify({
      verdict: "BLOCKED",
      summary: "Most flows work. The landing page is not on the copy. " + "Filler that makes the summary long. ".repeat(5) + "A third sentence that is cut off because the summary only keeps what fits.",
      checks: [
        { expect: "Sign in works", observed: "Dashboard opened", result: "pass", proof: ["a.png"] },
        { expect: "Pricing | shows the new plan", observed: "Landing not built", result: "blocked", proof: ["b.png"] },
      ],
      proof: ["a.png", "b.png"],
    }),
    () => true,
  );
  const body = renderComment({ outcome: judged.outcome, judged, files: ["a.png", "b.png", "recording.mp4"], fileUrl: (f) => `https://x/${f}`, runUrl: "https://x/runs/1", baseUrl: "https://x", head: "abcdef123", baseRef: "main", gate: gateLine("failed") });
  assert.match(body, /^<h2><img src="https:\/\/x\/badges\/blocked\.svg"[^>]*alt="Blocked"> Blocked: 1 of 2 checks<\/h2>/);
  assert.match(body, /\n\nMost flows work\./, "the tester's summary follows the title in plain words");
  assert.match(body, /Held as draft/);
  // The blocked check is in the open, the passed one inside <details>.
  const open = body.slice(0, body.indexOf("<details>"));
  // In the open: what was expected and what was seen, its proof, under a heading that says it was blocked.
  assert.match(open, /<h3>Blocked checks<\/h3>\n\n<img [^>]*alt="Blocked"> \*\*Expected:\*\* Pricing \\\| shows the new plan<br>\*\*Seen:\*\* Landing not built · \[Screenshot\]\(https:\/\/x\/b\.png\)/);
  assert.doesNotMatch(open, /Sign in works/);
  assert.match(body, /<summary>1 passed check<\/summary>/);
  assert.match(body, /<summary>2 screenshots<\/summary>/);
  // The recording link comes before the screenshots.
  // The run and the video are buttons in a row under the title; GitHub's dark theme gets their dark twins.
  const title = body.slice(body.indexOf("</h2>"), body.indexOf("Most flows"));
  assert.match(title, /<a href="https:\/\/x\/runs\/1"><picture><source media="\(prefers-color-scheme: dark\)" srcset="https:\/\/x\/badges\/view-dark\.svg"><img alt="View in gespann" src="https:\/\/x\/badges\/view\.svg"/);
  assert.match(title, /<a href="https:\/\/x\/recording\.mp4"><picture>.*alt="Watch recording"/);
  assert.match(body, /\[Tested by gespann\]\(https:\/\/gespann\.app\//);
  assert.doesNotMatch(body, /\p{Extended_Pictographic}/u, "icons are images, not emoji");
  const clipped = renderComment({ outcome: judged.outcome, judged, files: ["a.png", "change.mp4", "recording.mp4"], fileUrl: (f) => `https://x/${f}`, runUrl: "https://x/runs/1", baseUrl: "https://x", head: "abcdef123", baseRef: "main", gate: gateLine("failed") });
  assert.match(clipped, /<a href="https:\/\/x\/change\.mp4"><picture>.*alt="Watch the change"/, "the short video of the change leads");
  assert.match(clipped, /\*\*More videos:\*\* \[whole test\]\(https:\/\/x\/recording\.mp4\)/, "the whole test follows");
  assert.ok(!body.includes("A third sentence"), "the summary keeps whole sentences that fit");
  assert.doesNotMatch(clipped, /change\.gif/, "no GIF, no image");
  // With the GIF, the tester's path plays at the top, before the checks, linked to the full video; the button stays.
  const gif = renderComment({ outcome: judged.outcome, judged, files: ["a.png", "change.gif", "change.mp4", "recording.mp4"], fileUrl: (f) => `https://x/${f}`, runUrl: "https://x/runs/1", baseUrl: "https://x", head: "abcdef123", baseRef: "main", gate: gateLine("failed") });
  assert.match(gif, /Held as draft[^\n]*\n\n<a href="https:\/\/x\/change\.mp4"><img src="https:\/\/x\/change\.gif" alt="The tester's path, sped up"><\/a>\n\n<h3>Blocked checks/);
  assert.match(gif, /alt="Watch the change"/);
  assert.equal(gif.match(/change\.gif/g)?.length, 1, "the GIF is no screenshot");
  const gifOnly = renderComment({ outcome: judged.outcome, judged, files: ["change.gif", "demo.webm", "recording.mp4"], fileUrl: (f) => `https://x/${f}`, runUrl: "https://x/runs/1", baseUrl: "https://x", head: "abcdef123", baseRef: "main" });
  assert.match(gifOnly, /<a href="https:\/\/x\/recording\.mp4"><img src="https:\/\/x\/change\.gif"/, "without the clip, the GIF links the whole test");
  const flagOn = renderComment({ outcome: judged.outcome, judged, files: ["change.gif", "change-flag-on.mp4", "recording.mp4"], fileUrl: (f) => `https://x/${f}`, runUrl: "https://x/runs/1", baseUrl: "https://x", head: "abcdef123", baseRef: "main" });
  assert.match(flagOn, /<a href="https:\/\/x\/change-flag-on\.mp4"><img src="https:\/\/x\/change\.gif"/, "the GIF links the video it was made from");
  const none = renderComment({ outcome: "FAIL", judged: null, error: "sandbox 502", files: [], fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: "h", baseRef: "main" });
  assert.match(none, /^<h2><img src="https:\/\/x\/badges\/untested\.svg"[^>]*alt="Could not test"> Could not test: the test machine failed<\/h2>/, "gespann's own failure is grey, never the red of a failed PR");
  assert.doesNotMatch(none, /fail\.svg/);
  assert.match(none, /\*\*This is not a verdict on the PR:\*\*.*use Rerun on the run page/);
  assert.match(none, /<details><summary>What went wrong<\/summary>\n\n```text\nsandbox 502\n```/, "the raw error is folded");
});

test("a hold table from before comment ids gets the column", () => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-db-"));
  const old = new Db(join(dir, "g.db"));
  old.sql.exec("drop table holds; create table holds (project_id integer not null, pr integer not null, held integer not null default 0, approved_by text, approved_head text, updated text not null, primary key (project_id, pr))");
  const db = new Db(join(dir, "g.db"));
  const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  const id = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/r", repo_id: 42, default_branch: "main" });
  db.setHold(id, 7, { comment_id: 5 });
  assert.equal(db.prComment(id, 7), 5);
});


test("merge gate: when GitHub refuses the draft switch, the PR is still tested", async () => {
  const { db, gh, send, project } = setup();
  gh.setDraft = async () => {
    throw new Error("GitHub 422: convertPullRequestToDraft: Resource not accessible by integration");
  };
  gh.current = pr({ labels: [{ name: "gespann" }] });
  await send("pull_request", { action: "labeled", label: { name: "gespann" }, pull_request: gh.current, sender: person });
  assert.deepEqual(gh.calls, ["check"]);
  assert.equal(db.runForHead(project().id, 7, gh.current.head.sha)?.status, "queued");
  assert.equal(db.hold(project().id, 7)?.held, 0);
});

test("merge gate: off by default; with the gate off the label holds nothing, and switching it off releases held PRs", async () => {
  const { db, gh, github, send, project } = setup();
  db.updateProject(project().id, { gate: 0 });
  gh.current = pr({ labels: [{ name: "gespann" }] });
  await send("pull_request", { action: "labeled", label: { name: "gespann" }, pull_request: gh.current, sender: person });
  assert.deepEqual(gh.calls, [], "gate off: the label neither holds nor starts a run");

  db.updateProject(project().id, { gate: 1 });
  await send("pull_request", { action: "labeled", label: { name: "gespann" }, pull_request: gh.current, sender: person });
  assert.deepEqual(gh.calls, ["draft", "check"]);
  const { releaseAll } = await import("../src/server/gate.ts");
  db.updateProject(project().id, { gate: 0 });
  await releaseAll({ db, github, baseUrl: "https://x" }, project());
  assert.equal(gh.calls[2], "ready");
  assert.equal(db.hold(project().id, 7)?.held, 0);
  const fresh = new Db(":memory:");
  const u = fresh.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  assert.equal(fresh.project(fresh.createProject({ owner_id: u.id, installation_id: 9, repo: "o/x", repo_id: 1, default_branch: "main" }))?.gate, 0, "new projects start with the gate off");
});


test("merge gate: only the project's gate lets a FAIL fail the check, whatever the recipe says", () => {
  const fail = { outcome: "FAIL" as const, tested: true, approved: false };
  assert.equal(checkConclusion({ ...fail, gate: false }), "neutral", "gate off: reported, merging stays free");
  assert.equal(checkConclusion({ ...fail, gate: true }), "failure");
  assert.equal(checkConclusion({ ...fail, gate: true, approved: true }), "neutral", "a person released this head");
  assert.equal(checkConclusion({ ...fail, gate: true, tested: false }), "neutral", "gespann could not test");
  assert.equal(checkConclusion({ outcome: "PASS", tested: true, gate: false, approved: false }), "success");
});

test("switching the merge gate off turns a finished FAIL check neutral, including PRs without a hold", async () => {
  const { db, gh, github, config, switchOff, project } = setup();
  const { withPrLock } = await import("../src/server/gate.ts");
  const p = project();
  const pr = gh.current;
  const id = db.createRun({ project_id: p.id, pr: pr.number, title: "t", head: pr.head.sha, base: pr.base.sha, base_ref: pr.base.ref, token: "0".repeat(32) });
  const judged = judge(JSON.stringify({ verdict: "FAIL", summary: "The total is wrong.", checks: [{ expect: "Total is 10", observed: "Total is 9", result: "fail", proof: ["a.png"] }], proof: ["a.png"] }), () => true);
  db.updateRun(id, { status: "done", outcome: "FAIL", verdict: JSON.stringify(judged), check_run_id: 12 });
  await drainRunPublications({ db, github, config });
  assert.equal(gh.checks.at(-1)?.conclusion, "failure");
  assert.equal(db.hold(p.id, pr.number)?.held, 0);

  assert.equal((await switchOff()).status, 200);
  await withPrLock(p, pr.number, async () => {});
  assert.deepEqual(gh.checks.at(-1), { id: 12, conclusion: "neutral", title: undefined });
  assert.equal(db.run_(id)?.outcome, "FAIL");
  assert.equal(db.run_(id)?.verdict, JSON.stringify(judged));
});

function seedFailedCheck(db: Db, p: Project, pull: PullRequest): void {
  const id = db.createRun({ project_id: p.id, pr: pull.number, title: pull.title, head: pull.head.sha, base: pull.base.sha, base_ref: pull.base.ref, token: "failed-check" });
  db.updateRun(id, { status: "done", outcome: "FAIL", verdict: "{}", check_run_id: 12 });
  db.sql.prepare("delete from run_publications where run_id = ?").run(id);
}

test("a failed gate-off PATCH is retried from the database after restart", async (t) => {
  const { db, gh, github, config, path, switchOff, project } = setup(true);
  const gate = await import("../src/server/gate.ts");
  const p = project();
  seedFailedCheck(db, p, gh.current);
  const update = gh.updateCheck.bind(gh);
  let attempts = 0;
  gh.updateCheck = async (...args) => {
    if (++attempts === 1) throw new Error("GitHub 502");
    await update(...args);
  };
  assert.equal((await switchOff()).status, 200);
  await gate.withPrLock(p, gh.current.number, async () => {});
  assert.equal(attempts, 1);
  const restarted = new Db(path);
  t.after(async () => {
    await Promise.all([restarted.close(), db.close()]);
    rmSync(config.dataDir, { force: true, recursive: true });
  });
  const deps = { db: restarted, github, baseUrl: config.baseUrl };
  // The startup sweep has no in-memory state from the request.
  await gate.reconcileGateReleases(deps);
  assert.equal(gh.checks.at(-1)?.conclusion, "neutral");
  await gate.reconcileGateReleases(deps);
  assert.equal(attempts, 2, "successful delivery clears the retry");
});

test("gate-off repairs a failed approval PATCH and publishes the approval output", async () => {
  const { db, gh, github, config, switchOff, project } = setup();
  const { approve, withPrLock } = await import("../src/server/gate.ts");
  const p = project();
  seedFailedCheck(db, p, gh.current);
  const update = gh.updateCheck.bind(gh);
  gh.updateCheck = async () => { throw new Error("GitHub 502"); };
  await assert.rejects(approve({ db, github, baseUrl: config.baseUrl }, p, gh.current, "tobi"), /GitHub 502/);
  gh.updateCheck = update;
  assert.equal((await switchOff()).status, 200);
  await withPrLock(p, gh.current.number, async () => {});
  assert.deepEqual(gh.checks.at(-1), { id: 12, conclusion: "neutral", title: "Approved by @tobi without a passing test" });
});

for (const late of [false, true]) {
  test(`a gate-off check stays neutral when an in-flight report arrives ${late ? "last" : "first"}`, async (t) => {
    const { db, gh, github, config, path, project } = setup(true);
    const second = new Db(path);
    t.after(async () => {
      await Promise.all([second.close(), db.close()]);
      rmSync(config.dataDir, { recursive: true, force: true });
    });
    // Separate module instance gives the second server its own process-local PR locks.
    const gate = await import(new URL("../src/server/gate.ts?other-server", import.meta.url).href) as typeof import("../src/server/gate.ts");
    const p = project();
    seedFailedCheck(db, p, gh.current);
    const judged = judge(JSON.stringify({ verdict: "FAIL", summary: "Wrong total.", checks: [{ expect: "10", observed: "9", result: "fail", proof: ["a.png"] }], proof: ["a.png"] }), () => true);
    const run = db.runsOfPr(p.id, 7)[0]!;
    db.updateRun(run.id, { verdict: JSON.stringify(judged), files: JSON.stringify(["a.png"]) });
    db.republishRun(run.id);
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((r) => { entered = r; });
    const blocked = new Promise<void>((r) => { release = r; });
    const patch = gh.updateCheck.bind(gh);
    gh.updateCheck = async (...args) => {
      if (args[3].conclusion === "failure") { entered(); await blocked; }
      await patch(...args);
    };
    const reporting = publishRun({ db, github, config }, run.id);
    await started;
    second.setProjectGate(p.id, false);
    const deps = { db: second, github, baseUrl: config.baseUrl };
    if (late) await gate.reconcileGateReleases(deps);
    release();
    await reporting;
    await drainRunPublications({ db: second, github, config });
    await gate.reconcileGateReleases(deps);
    assert.equal(gh.checks.at(-1)?.conclusion, "neutral");
    assert.deepEqual(second.gateReleaseRequests(), []);
  });
}

test("disabling the gate while closed repairs the same check for a later reopen", async () => {
  const { db, gh, github, project, config } = setup();
  const p = project();
  seedFailedCheck(db, p, gh.current);
  gh.current.state = "closed";
  db.setProjectGate(p.id, false);
  const gate = await import("../src/server/gate.ts");
  await gate.reconcileGateReleases({ db, github, baseUrl: config.baseUrl });
  gh.current.state = "open";
  await gate.reconcileGateReleases({ db, github, baseUrl: config.baseUrl });
  assert.equal(gh.checks.at(-1)?.conclusion, "neutral");
});

test("manual overrides require the sender's current repository permission and immutable ID", async () => {
  const { db, gh, send, project } = setup();
  gh.current = pr({ labels: [{ name: "gespann" }] });
  await send("pull_request", { action: "opened", pull_request: gh.current, sender: person });
  const body = `/gespann approve ${gh.current.head.sha}`;
  const comment = (sender = person) => send("issue_comment", { action: "created", issue: { number: 7, pull_request: {} }, comment: { body, author_association: "MEMBER", user: sender }, sender });
  for (const grant of [{ permission: "read", id: person.id }, { permission: "write", id: 99 }]) {
    gh.collaboratorPermission = async () => ({ permission: grant.permission, user: { id: grant.id } });
    await comment();
    assert.equal(db.hold(project().id, 7)?.approved_head, null);
    gh.current = { ...gh.current, draft: false };
    await send("pull_request", { action: "ready_for_review", pull_request: gh.current, sender: person });
    assert.ok(gh.current.draft);
    assert.equal(db.hold(project().id, 7)?.approved_head, null);
  }
  gh.collaboratorPermission = async () => { throw new Error("lookup unavailable"); };
  await comment();
  assert.equal(db.hold(project().id, 7)?.approved_head, null);
  gh.collaboratorPermission = async () => ({ permission: "read", user: { id: 1 } });
  await comment({ id: 1, login: "renamed-creator", type: "User" });
  assert.equal(db.hold(project().id, 7)?.approved_head, gh.current.head.sha);
});

test("confirmed mode holds eligible PRs without a label and releases warnings without approving a head", async () => {
  for (const [outcome, row, confirmed, blocks] of [
    ["BLOCKED", "D-5", false, false], ["BLOCKED", "D-12", false, false],
    ["FAIL", "D-8", false, false], ["FAIL", "D-1", true, true],
    ["FAIL", "D-1", false, false], ["FAIL", "D-2", false, true],
    ["PASS", "D-14", false, false], ["SKIP", "D-13", false, false],
  ] as const) {
    const { db, gh, github, config, settings, send, project } = setup();
    assert.equal((await settings("gate", { gate: "confirmed" })).status, 200);
    const p = project();
    assert.equal(p.gate, 2);
    gh.matchChangedFiles = async () => "match";
    await send("pull_request", { action: "opened", pull_request: gh.current, sender: person });
    assert.equal(gh.current.draft, true);
    const run = db.runForHead(p.id, 7, gh.current.head.sha)!;
    const decision = { v: 2, headline: "Test result", row, outcome, confirmed, lines: [], proof: [], changed: [], attempts: [], fix: null };
    const judged = { outcome, decision, problems: [], verdict: row === "D-5" ? null : { verdict: outcome, summary: "Result", checks: [], proof: [] } };
    db.updateRun(run.id, { status: "done", outcome, verdict: JSON.stringify(judged), error: row === "D-5" ? "out of credits" : null });
    await drainRunPublications({ db, github, config });
    assert.equal(gh.current.draft, blocks, row);
    assert.equal(gh.checks.at(-1)?.conclusion, blocks ? "failure" : outcome === "PASS" ? "success" : "neutral", row);
    assert.equal(db.hold(p.id, 7)?.approved_head, null);
    if (row === "D-5") assert.match(gh.comments[0]!, /Warning/);
    if (blocks) {
      await send("issue_comment", { action: "created", issue: { number: 7, pull_request: {} }, comment: { body: `/gespann approve ${run.head}`, user: person }, sender: person });
      assert.equal(gh.current.draft, false);
      assert.equal(gh.checks.at(-1)?.conclusion, "neutral");
    }
  }
});

test("confirmed mode respects path filters, author drafts and invalid settings", async () => {
  const { gh, settings, send, project } = setup();
  assert.equal((await settings("gate", { gate: "typo" })).status, 400);
  assert.equal(project().gate, 1);
  await settings("gate", { gate: "confirmed" });
  await send("pull_request", { action: "opened", pull_request: gh.current, sender: person });
  gh.current = pr({ draft: true });
  gh.matchChangedFiles = async () => "match";
  await send("pull_request", { action: "synchronize", pull_request: gh.current, sender: person });
  assert.deepEqual(gh.calls, []);
});

test("a push outside the trigger releases only the draft created by confirmed mode", async () => {
  const { gh, settings, send } = setup();
  await settings("gate", { gate: "confirmed" });
  gh.matchChangedFiles = async () => "match";
  await send("pull_request", { action: "opened", pull_request: gh.current, sender: person });
  assert.equal(gh.current.draft, true);
  gh.current = { ...gh.current, head: { ...gh.current.head, sha: "c".repeat(40) } };
  gh.matchChangedFiles = async () => "no-match";
  await send("pull_request", { action: "synchronize", pull_request: gh.current, sender: person });
  assert.equal(gh.current.draft, false);
});

test("direct failures require a focus check, proof and a line from this diff", () => {
  const verdict = (focus: boolean, proof: string[], line: string) => judge(JSON.stringify({
    verdict: "FAIL", summary: "Wrong total", proof, checks: [{
      expect: "Total is 10", observed: "Got 9 twice", result: "fail", focus, proof, change_failure: "Reproduced at `return total - 1`",
      base_passed: true, inconclusive: true,
    }],
  }), () => true, [], [], [], [], { diff: [line] }).verdict?.checks[0];
  const good = verdict(true, ["total.png"], "return total - 1");
  assert.ok(good?.change_failure);
  assert.ok(!("base_passed" in good) && !good.inconclusive);
  assert.ok(!verdict(false, ["total.png"], "return total - 1")?.change_failure);
  assert.ok(!verdict(true, [], "return total - 1")?.change_failure);
  assert.ok(!verdict(true, ["total.png"], "return total + 1")?.change_failure);
});

test("switching back to labels releases an unlabeled PR without stale instructions on its failed check", async () => {
  const { db, gh, github, config, settings, send, project } = setup();
  await settings("gate", { gate: "confirmed" });
  const p = project();
  gh.matchChangedFiles = async () => "match";
  await send("pull_request", { action: "opened", pull_request: gh.current, sender: person });
  const run = db.runForHead(p.id, 7, gh.current.head.sha)!;
  const decision = { v: 2, headline: "Checkout failed", row: "D-1", outcome: "FAIL", confirmed: true, lines: [], proof: [], changed: [], attempts: [], fix: null };
  const judged = { outcome: "FAIL", decision, problems: [], verdict: { verdict: "FAIL", summary: "Order rejected", checks: [], proof: [] } };
  db.updateRun(run.id, { status: "done", outcome: "FAIL", verdict: JSON.stringify(judged) });
  await drainRunPublications({ db, github, config });
  assert.match(gh.comments[0]!, /Held as draft/);
  assert.equal(gh.current.draft, true);
  assert.equal((await settings("gate", { gate: true })).status, 200);
  await withPrLock(p, 7, async () => {});
  assert.equal(gh.current.draft, false);
  assert.doesNotMatch(gh.editedComment, /was removed|Held as draft/);
  assert.match(gh.editedComment, /no longer held/);
  assert.match(gh.checkSummary, /Order rejected/);
  assert.doesNotMatch(gh.checkSummary, /Held as draft|gespann approve/);
  assert.equal(gh.checks.at(-1)?.conclusion, "failure", "the failure still belongs to this commit");
  assert.equal(db.hold(p.id, 7)?.approved_head, null);
});
