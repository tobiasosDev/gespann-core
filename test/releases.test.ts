import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { Github } from "../src/server/github.ts";
import { recordPrState, syncClosedPrs } from "../src/server/pulls.ts";
import { seal } from "../src/server/openrouter.ts";
import { applyEdit, featureTitle, planRelease, rangeOf, releaseMarkdown, releasePage, validDate, type ReleaseContent } from "../src/server/releases.ts";
import { promptFor } from "../src/verify/prompt.ts";

/** `runs.verdict` as the orchestrator stores it: the judged verdict. */
const verdict = (summary: string, checks: { expect: string; result: string; proof?: string[] }[], proof: string[] = [], kind = "PASS") =>
  JSON.stringify({ verdict: { verdict: kind, summary, checks: checks.map((c) => ({ observed: "seen", ...c })), proof }, outcome: kind, problems: [] });

/** A project with merged PRs in November, their runs and their files on disk. */
function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "gespann-releases-"));
  const config = loadConfig({ DATA_DIR: dataDir, BASE_URL: "http://localhost:3000" });
  const db = new Db(":memory:");
  const server = createApp({ config, db, github: () => { throw new Error("no github in this test"); }, githubReady: () => false });
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: "T", avatar: null });
  db.setRepos(u.id, [{ role: "read", repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  db.createSession("s".repeat(64), u.id);
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  let n = 0;
  const run = (pr: number, title: string, fields: { outcome: string; verdict?: string; files?: string[]; status?: string }) => {
    const id = db.createRun({ project_id: p, pr, title, head: String(++n).padEnd(40, "a"), base: "b".repeat(40), base_ref: "main", token: String(n).padEnd(32, "0") });
    const files = fields.files ?? [];
    db.updateRun(id, { status: (fields.status ?? "done") as "done", outcome: fields.outcome as "PASS", verdict: fields.verdict ?? null, files: JSON.stringify(files) });
    mkdirSync(join(dataDir, "runs", String(id)), { recursive: true });
    for (const f of files) writeFileSync(join(dataDir, "runs", String(id), f), `file ${f} of run ${id}`);
    return id;
  };
  // PR 10: failed first, then passed with a video and screenshots.
  run(10, "feat: checkout with PayPal", { outcome: "FAIL", verdict: verdict("broken", [{ expect: "Pay", result: "fail" }], [], "FAIL") });
  // A later run gespann could not finish: no verdict, never picked.
  run(10, "feat: checkout with PayPal", { outcome: "FAIL", verdict: JSON.stringify({ verdict: null, outcome: "FAIL", problems: ["the tester wrote no verdict.json"] }) });
  const passed = run(10, "feat: checkout with PayPal", {
    outcome: "PASS",
    verdict: verdict("PayPal checkout works from the cart.", [{ expect: "Pay with PayPal from the cart", result: "pass", proof: ["pay.png"] }, { expect: "The receipt lists PayPal", result: "pass", proof: ["receipt.png"] }], ["pay.png"]),
    files: ["pay.png", "receipt.png", "change.mp4", "recording.mp4", "verdict.json"],
  });
  // PR 11: nothing visible.
  run(11, "refactor: split the cart module", { outcome: "SKIP", verdict: verdict("nothing visible", [], [], "SKIP") });
  // PR 12: merged in October, outside the range.
  run(12, "feat: old", { outcome: "PASS", verdict: verdict("old", [{ expect: "x", result: "pass" }]) });
  // PR 13: closed without merge.
  run(13, "feat: abandoned", { outcome: "PASS", verdict: verdict("no", [{ expect: "x", result: "pass" }]) });
  recordMerge(db, p, db.run_(passed)!.head, "main");
  db.setPrClosed(p, 11, { at: "2026-11-30T23:59:00Z", merged: true });
  db.setPrClosed(p, 12, { at: "2026-10-31T23:59:59Z", merged: true });
  db.setPrClosed(p, 13, { at: "2026-11-21T00:00:00Z", merged: false });
  // PR 14: merged without a gespann test (a draft, or outside the recipe's triggers); GitHub gave its title.
  db.setPrClosed(p, 14, { at: "2026-11-22T00:00:00Z", merged: true, title: "docs: explain the cart" });
  const h = { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1" };
  const get = (path: string) => server.request(path, { headers: h });
  const post = (path: string, body: unknown) => server.request(path, { method: "POST", headers: { ...h, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { dataDir, config, db, server, u, p, passed, get, post, done: () => rmSync(dataDir, { recursive: true, force: true }) };
}

function recordMerge(db: Db, project: number, head: string, target: string): void {
  recordPrState(db, project, {
    number: 10,
    state: "closed",
    merged: true,
    closed_at: "2026-11-20T10:00:00Z",
    head: { sha: head },
    base: { ref: target },
  });
}

for (const sameHead of [false, true]) {
  test(`release notes ignore a merge from a different repository with the same PR number (${sameHead ? "same" : "different"} head)`, async (t) => {
    const s = setup();
    t.after(s.done);
    const local = s.db.run_(s.passed)!;
    s.db.setPrClosed(s.p, local.pr, null);
    const otherRepo = "acme/storefront";
    const otherProject = s.db.createProject({ owner_id: s.u.id, installation_id: 9, repo: otherRepo, repo_id: 2, default_branch: "main" });
    const otherHead = sameHead ? local.head : "d".repeat(40);
    s.db.createRun({
      project_id: otherProject, pr: local.pr, title: "Add a storefront", head: otherHead, base: local.base, base_ref: "main", token: "other-run",
    });

    // GitHub returns the replacement repository under the old project's stored name.
    const github = { pull: async (_installationId: number, repo: string, pr: number) => ({
      number: pr,
      state: "closed",
      merged: true,
      closed_at: "2026-11-20T10:00:00Z",
      title: "Add a storefront",
      head: { sha: otherHead },
      base: { ref: "main", repo: { id: 2, full_name: repo } },
    }) } as unknown as Github;

    const marked = await syncClosedPrs({ db: s.db, github: () => github });
    const localRelease = planRelease(s.db, s.p, "acme/shop", "2026-11-20", "2026-11-20");
    assert.deepEqual(localRelease.content.others, []);
    assert.deepEqual(localRelease.content.features, []);
    assert.deepEqual(localRelease.copies, []);
    const otherRelease = planRelease(s.db, otherProject, otherRepo, "2026-11-20", "2026-11-20");
    assert.deepEqual(otherRelease.content.others, [{ pr: local.pr, title: "Add a storefront" }]);
    assert.equal(marked, 1);
  });
}

test("a prior head, a prior target, and missing merge identity all leave a title-only release entry", (t) => {
  const s = setup();
  t.after(s.done);
  const head = s.db.run_(s.passed)!.head;
  const check = () => {
    const { content, copies } = planRelease(s.db, s.p, "acme/shop", "2026-11-20", "2026-11-20");
    assert.deepEqual(content.features, []);
    assert.deepEqual(content.others, [{ pr: 10, title: "Checkout with PayPal" }]);
    assert.deepEqual(copies, []);
  };
  recordMerge(s.db, s.p, "c".repeat(40), "main");
  check();
  recordMerge(s.db, s.p, head, "develop");
  check();
  s.db.setPrClosed(s.p, 10, null);
  s.db.setPrClosed(s.p, 10, { at: "2026-11-20T10:00:00Z", merged: true });
  check();
});

test("release notes read a run's text through its evidence filter and leave out runs whose tracker details stay private", (t) => {
  const s = setup();
  t.after(s.done);
  const value = "synthetic opaque project credential";
  s.db.setAccessKey(s.p, "TEST_SERVICE", seal(s.config.sessionSecret, value), "test");
  s.db.updateRun(s.passed, {
    verdict: verdict(`PayPal works with ${value}.`, [{ expect: `Pay using ${value}`, result: "pass", proof: ["pay.png"] }], ["pay.png"]),
  });
  const plan = () => planRelease(s.db, s.p, "acme/shop", "2026-11-20", "2026-11-20");
  const { content } = plan();
  assert.equal(content.features.length, 1);
  assert.doesNotMatch(JSON.stringify(content), /synthetic opaque/);
  assert.match(content.features[0]!.text, /redacted run credential/);
  assert.match(content.features[0]!.shots[0]!.caption, /redacted run credential/);
  assert.match(content.features[0]!.source.checks[0]!, /redacted run credential/);

  // A public repository's run tested against private tracker issues: the notes keep only the PR's title.
  s.db.setRepoPrivate(s.db.project(s.p)!.repo_id, false);
  s.db.updateRun(s.passed, { tracker_context: JSON.stringify([{ ref: "ENG-12", title: "Checkout" }]) });
  const hidden = plan();
  assert.deepEqual(hidden.content.features, []);
  assert.deepEqual(hidden.content.others, [{ pr: 10, title: "Checkout with PayPal" }]);
  assert.deepEqual(hidden.copies, []);
});

test("dates and titles: real days only, the end day included, no commit prefixes", () => {
  assert.ok(validDate("2026-11-28"));
  for (const bad of ["2026-02-30", "2026-13-01", "2026-11-28T00:00", "28.11.2026", 20261128]) assert.ok(!validDate(bad), String(bad));
  assert.deepEqual(rangeOf("2026-11-01", "2026-11-30"), { from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z" });
  assert.equal(featureTitle("feat(ui): the run page shows its video"), "The run page shows its video");
  assert.equal(featureTitle("fix!: login works"), "Login works");
  assert.equal(featureTitle("Release: dev → main (reminder mail)"), "Dev → main (reminder mail)");
  assert.equal(featureTitle("Checkout with PayPal"), "Checkout with PayPal");
});

test("release notes: merged PRs of the period become features with their passing test's media, copied out of the run", async () => {
  const s = setup();
  try {
    assert.equal((await s.post(`/api/projects/${s.p}/releases`, { start: "2026-11-30", end: "2026-11-01" })).status, 400, "start after end");
    assert.equal((await s.post(`/api/projects/${s.p}/releases`, { start: "2026-11-01", end: "nope" })).status, 400);
    assert.equal((await s.post(`/api/projects/${s.p}/releases`, { start: "2025-01-01", end: "2025-01-31" })).status, 409, "nothing merged then");

    const res = await s.post(`/api/projects/${s.p}/releases`, { start: "2026-11-01", end: "2026-11-30", instructions: "German, for shop owners" });
    assert.equal(res.status, 200);
    const { id } = (await res.json()) as { id: number };
    const r = (await (await s.get(`/api/releases/${id}`)).json()) as { content: ReleaseContent; writing: boolean; url: string | null; instructions: string; token?: string };
    assert.equal(r.token, undefined, "the public token is no business of the editor's API");
    assert.equal(r.url, null, "not published");
    assert.equal(r.writing, false, "no agent connected: nothing is rewritten");
    assert.equal(r.instructions, "German, for shop owners");
    assert.equal(r.content.features.length, 1);
    const f = r.content.features[0]!;
    assert.equal(f.pr, 10);
    assert.equal(f.title, "Checkout with PayPal");
    assert.equal(f.text, "PayPal checkout works from the cart.");
    assert.equal(f.run, s.passed, "the passing run, not the failed one before it");
    assert.equal(f.video, `${s.passed}-change.mp4`, "the clip of the change, not the whole recording");
    assert.deepEqual(f.shots, [
      { file: `${s.passed}-pay.png`, caption: "Pay with PayPal from the cart" },
      { file: `${s.passed}-receipt.png`, caption: "The receipt lists PayPal" },
    ]);
    assert.deepEqual(
      r.content.others,
      [
        { pr: 14, title: "Explain the cart" },
        { pr: 11, title: "Split the cart module" },
      ],
      "SKIP and untested PRs are listed by title, oldest merge first; October and unmerged PRs are not there",
    );

    // The media live in the release's own folder: deleting the run's media (retention) leaves them.
    rmSync(join(s.dataDir, "runs", String(s.passed)), { recursive: true });
    const shot = await s.get(`/api/releases/${id}/media/${s.passed}-pay.png`);
    assert.equal(shot.status, 200);
    assert.equal(await shot.text(), `file pay.png of run ${s.passed}`);
    assert.equal((await s.get(`/api/releases/${id}/media/${s.passed}-recording.mp4`)).status, 404, "only what the notes show");

    // Someone without access to the project sees nothing.
    const eve = s.db.upsertUser({ github_id: 2, login: "eve", name: null, avatar: null });
    s.db.setRepos(eve.id, []);
    s.db.createSession("e".repeat(64), eve.id);
    const asEve = { Cookie: `gs=${"e".repeat(64)}`, "x-gespann": "1" };
    assert.equal((await s.server.request(`/api/releases/${id}`, { headers: asEve })).status, 404);
    assert.equal((await s.server.request(`/api/releases/${id}/media/${s.passed}-pay.png`, { headers: asEve })).status, 404);
  } finally {
    s.done();
  }
});

test("release notes: the agent is queued when one is connected; edits wait for it, then publish a page and Markdown", async () => {
  const s = setup();
  try {
    s.db.setCodex(s.u.id, { codex_state: "connected", codex_auth: "sealed" });
    const { id } = (await (await s.post(`/api/projects/${s.p}/releases`, { start: "2026-11-01", end: "2026-11-30" })).json()) as { id: number };
    const job = s.db.jobs(s.p).find((j) => j.kind === "release");
    assert.ok(job, "a release job is queued");
    assert.equal(s.db.release(id)?.job_id, job.id);
    let r = (await (await s.get(`/api/releases/${id}`)).json()) as { writing: boolean; content: ReleaseContent };
    assert.equal(r.writing, true);
    const edit = { title: "November", intro: "Pay your way.", features: [{ pr: 10, title: "PayPal", text: "Pay with PayPal.", shots: [`${s.passed}-receipt.png`], video: false }], others: [] };
    assert.equal((await s.post(`/api/releases/${id}`, edit)).status, 409, "no edit while the agent writes");
    assert.equal((await s.post(`/api/releases/${id}/publish`, { on: true })).status, 409);
    assert.equal((await s.post(`/api/releases/${id}/write`, {})).status, 200);
    assert.equal(s.db.jobs(s.p).filter((j) => j.kind === "release").length, 1, "one writer at a time");

    // The agent fails: the error shows, edits are possible again.
    s.db.sql.prepare("update jobs set status = 'failed', error = 'the agent wrote no release notes' where id = ?").run(job.id);
    r = (await (await s.get(`/api/releases/${id}`)).json()) as typeof r & { error: string };
    assert.deepEqual([r.writing, (r as unknown as { error: string }).error], [false, "the agent wrote no release notes"]);

    assert.equal((await s.post(`/api/releases/${id}`, { ...edit, features: [{ ...edit.features[0], pr: 99 }] })).status, 400, "no feature the notes did not have");
    assert.equal((await s.post(`/api/releases/${id}`, { ...edit, features: [{ ...edit.features[0], shots: ["1-other.png"] }] })).status, 400, "no file of another run");
    assert.equal((await s.post(`/api/releases/${id}`, edit)).status, 200);
    r = (await (await s.get(`/api/releases/${id}`)).json()) as typeof r;
    assert.equal(r.content.title, "November");
    assert.deepEqual(r.content.features.map((f) => [f.title, f.video, f.shots.length]), [["PayPal", null, 1]]);
    assert.deepEqual(r.content.others, []);

    const token = s.db.release(id)!.token;
    assert.equal((await s.server.request(`/notes/${token}`)).status, 404, "not public before publishing");
    const pub = (await (await s.post(`/api/releases/${id}/publish`, { on: true })).json()) as { url: string };
    assert.equal(pub.url, `http://localhost:3000/notes/${token}`);
    const page = await s.server.request(`/notes/${token}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<h1>November<\/h1>/, "the title is the user's words, so it stays in Archivo");
    assert.match(html, new RegExp(`/notes/${token}/${s.passed}-receipt\\.png`));
    assert.doesNotMatch(html, /pay\.png|change\.mp4/, "removed media stay off the page");
    assert.equal((await s.server.request(`/notes/${token}/${s.passed}-receipt.png`)).status, 200);
    assert.equal((await s.server.request(`/notes/${token}/${s.passed}-pay.png`)).status, 404, "a removed screenshot is not served");
    const md = await (await s.server.request(`/notes/${token}/notes.md`)).text();
    assert.ok(md.startsWith("# November\n\nPay your way.\n\n## PayPal\n\nPay with PayPal.\n\n![The receipt lists PayPal](http://localhost:3000/notes/"), md);

    await s.post(`/api/releases/${id}/publish`, { on: false });
    assert.equal((await s.server.request(`/notes/${token}`)).status, 404, "unpublished: gone again");

    assert.equal((await s.post(`/api/releases/${id}/delete`, {})).status, 200);
    assert.equal(s.db.release(id), undefined);
    const { id: next } = (await (await s.post(`/api/projects/${s.p}/releases`, { start: "2026-11-01", end: "2026-11-30" })).json()) as { id: number };
    assert.ok(next > id, "a deleted id is never given to new notes, so a stale editor cannot reach them");
    assert.ok(!existsSync(join(s.dataDir, "releases", String(id))), "its media go with it");
  } finally {
    s.done();
  }
});

test("release notes render safely: user text cannot inject HTML or Markdown links", () => {
  const c: ReleaseContent = {
    title: "<script>x</script>",
    intro: "one\n\ntwo",
    features: [{ pr: 1, title: "[click](https://evil)", text: "a <b>b</b>", run: 1, video: "1-change.mp4", shots: [{ file: "1-a.png", caption: 'say "hi"' }], source: { summary: "", checks: [] } }],
    others: [{ pr: 2, title: "*bold*" }],
  };
  const html = releasePage(c, "2026-11-01 – 2026-11-30", (f) => `/n/${f}`, "/n/notes.md");
  assert.doesNotMatch(html, /<script>|<b>/);
  assert.match(html, /<p>one<\/p><p>two<\/p>/);
  assert.match(html, /<video src="\/n\/1-change\.mp4"/);
  assert.match(html, /alt="say &quot;hi&quot;"/);
  const md = releaseMarkdown(c, (f) => `https://x/${f}`);
  assert.match(md, /## \\\[click\\\]\(https:\/\/evil\)/);
  assert.match(md, /- \\\*bold\\\*/);
  assert.match(md, /🎬 \[Watch the video\]\(https:\/\/x\/1-change\.mp4\)/);
  assert.throws(() => applyEdit(c, { title: "t", intro: "", features: [{ pr: 1, title: "t", text: "x".repeat(4001), shots: [] }], others: [] }), /longer than 4000/);
});

test("the release prompt gives the agent the tester's notes and the user's wishes, and asks for JSON", () => {
  const prompt = promptFor("release", {
    repo: "acme/shop",
    repoDir: "/r",
    out: "/g/release-notes.json",
    start: "2026-11-01",
    end: "2026-11-30",
    instructions: "German, for shop owners",
    features: [{ pr: 10, title: "Checkout with PayPal", summary: "PayPal checkout works.", checks: ["Pay with PayPal from the cart"], shots: [{ file: "4-pay.png", caption: "Pay with PayPal from the cart" }] }],
    others: [{ pr: 11, title: "Refactor" }],
  });
  for (const part of ["acme/shop", "2026-11-01 to 2026-11-30", "PR #10: Checkout with PayPal", "PayPal checkout works.", "    - Pay with PayPal from the cart", "    - 4-pay.png: Pay with PayPal from the cart", "at most 3, each with a caption", "PR #11: Refactor", "/g/release-notes.json", "The user asks: German, for shop owners", "Never invent"]) {
    assert.ok(prompt.includes(part), part);
  }
  assert.ok(!prompt.includes("Write in English."), "the user's wish replaces the default language");
});
