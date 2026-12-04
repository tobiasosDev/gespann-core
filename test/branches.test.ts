import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { BRANCH_RE, projectBranches, storeBranches, targetBranches } from "../src/server/branches.ts";
import { gateState } from "../src/server/gate.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { report } from "../src/server/jobs.ts";
import { judge } from "../src/verify/verdict.ts";
import { Github, GithubError, type PullRequest } from "../src/server/github.ts";

const RECIPE = (branches = "") => `
version: 1
trigger:
  paths: ["src/**"]${branches ? `\n  branches: [${branches}]` : ""}
env:
  up: "true"
  down: "true"
  url: http://127.0.0.1:3000
`;

function pr(base: string, over: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 7,
    node_id: "PR_7",
    title: "t",
    body: null,
    draft: false,
    state: "open",
    head: { sha: "a".repeat(40), ref: "f", repo: { full_name: "o/r" } },
    base: { sha: "b".repeat(40), ref: base, repo: { full_name: "o/r", id: 42 } },
    labels: [],
    html_url: "",
    ...over,
  };
}

class FakeGithub {
  calls: string[] = [];
  current = pr("main");
  comments: string[] = [];
  async matchChangedFiles() {
    return "match"; // matches the recipe's paths: only the target branch decides
  }
  async compareFiles() {
    return [];
  }
  async createCheck() {
    this.calls.push("check");
    return 1;
  }
  conclusions: (string | undefined)[] = [];
  async updateCheck(_i: number, _r: string, _id: number, fields: { conclusion?: string }) {
    this.conclusions.push(fields.conclusion);
  }
  async setDraft(_i: number, _id: string, draft: boolean) {
    this.calls.push(draft ? "draft" : "ready");
    this.current = { ...this.current, draft };
  }
  async comment(_i: number, _r: string, _n: number, body: string) {
    this.comments.push(body);
    return 5;
  }
  async updateComment(_i: number, _r: string, _id: number, body: string) {
    this.comments.push(body);
  }
  async pull() {
    return this.current;
  }
  async branches() {
    return ["develop", "main", "t3/some-agent-branch"];
  }
}

function setup(recipe = RECIPE()) {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-branches-")) });
  const db = new Db(":memory:");
  db.setSetting("github_app", JSON.stringify({ appId: "1", slug: "gespann-test", privateKey: "x", webhookSecret: "whs", clientId: "c", clientSecret: "s" }));
  const u = db.upsertUser({ github_id: 1, login: "t", name: null, avatar: null });
  const id = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/r", repo_id: 42, default_branch: "main" });
  db.updateProject(id, { setup: "ready", active: 1, recipe });
  db.setRepos(u.id, [{ role: "read", repo_id: 42, installation_id: 9, account: "o", full_name: "o/r", private: true, default_branch: "main" }]);
  db.createSession("s".repeat(64), u.id);
  const gh = new FakeGithub();
  const tasks: Promise<void>[] = [];
  const server = createApp({ config, db, github: () => gh as unknown as Github, githubReady: () => true, webhookTask: (task) => { tasks.push(task); } });
  const headers = { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1", "Content-Type": "application/json" };
  const api = async (path: string, body?: unknown) => {
    const res = await server.request(`/api/projects/${id}${path}`, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const send = async (payload: Record<string, unknown>) => {
    const body = JSON.stringify({ repository: { id: 42 }, sender: { login: "tobi", type: "User" }, ...payload });
    const sig = `sha256=${createHmac("sha256", "whs").update(body).digest("hex")}`;
    assert.equal((await server.request("/github/webhook", { method: "POST", body, headers: { "x-github-event": "pull_request", "x-hub-signature-256": sig } })).status, 202);
    await Promise.all(tasks.splice(0));
  };
  const runs = () => db.runs(id).length;
  return { db, gh, api, send, runs, id, config };
}

test("target branches: stored as names, null leaves them to the recipe, empty means any", () => {
  assert.equal(projectBranches({ branches: null }), null);
  assert.deepEqual(projectBranches({ branches: "" }), []);
  assert.deepEqual(projectBranches({ branches: "main,develop" }), ["main", "develop"]);
  assert.deepEqual(targetBranches({ branches: null }, ["dev"]), ["dev"]);
  assert.deepEqual(targetBranches({ branches: "" }, ["dev"]), [], "the project's choice wins over the recipe");
  assert.equal(storeBranches(["main", "main", "develop"]), "main,develop");
  assert.equal(storeBranches(null), null);
  for (const ok of ["main", "develop", "release/2.0", "feat_x-1", "release/v2+hotfix", "ümlaut"]) assert.ok(BRANCH_RE.test(ok), ok);
  for (const bad of ["", "a,b", "a b", "../x", "a..b", "/x", "x/", "x.", "a//b", "a~1", "a^", "a:b", "a?", "a*", "a[b", "a\\b", "a@{1}", "-x", "a/.b", "x.lock", ".hidden", "HEAD"]) assert.ok(!BRANCH_RE.test(bad), bad);
});

test("target branches: only PRs into the chosen branches are tested", async () => {
  const { api, send, runs, gh } = setup();
  assert.deepEqual((await api("")).json.branches, null, "a new project follows the recipe");
  assert.equal((await api("/branches", { branches: ["main"] })).status, 200);
  assert.deepEqual((await api("")).json.branches, ["main"]);

  gh.current = pr("develop");
  await send({ action: "opened", pull_request: gh.current });
  assert.equal(runs(), 0, "a PR into develop is left alone");

  gh.current = pr("main");
  await send({ action: "opened", pull_request: gh.current });
  assert.equal(runs(), 1, "a PR into main is tested");

  // main and develop: both are tested.
  await api("/branches", { branches: ["main", "develop"] });
  gh.current = pr("develop", { number: 8, head: { sha: "c".repeat(40), ref: "g", repo: { full_name: "o/r" } } });
  await send({ action: "opened", pull_request: gh.current });
  assert.equal(runs(), 2);
});

test("target branches: the project's choice takes the place of the recipe's trigger.branches", async () => {
  const { api, send, runs, gh } = setup(RECIPE("main"));
  assert.deepEqual((await api("")).json.recipe_branches, ["main"]);
  gh.current = pr("develop");
  await send({ action: "opened", pull_request: gh.current });
  assert.equal(runs(), 0, "the recipe tests only main");
  await api("/branches", { branches: [] });
  await send({ action: "synchronize", pull_request: gh.current });
  assert.equal(runs(), 1, "all branches: develop is tested too");
  // Back to the recipe.
  await api("/branches", { branches: null });
  assert.deepEqual((await api("")).json.branches, null);
});

test("target branches: a PR retargeted into a chosen branch is tested; other edits start nothing", async () => {
  const { api, send, runs, gh } = setup();
  await api("/branches", { branches: ["main"] });
  gh.current = pr("develop");
  await send({ action: "opened", pull_request: gh.current });
  gh.current = pr("main");
  await send({ action: "edited", changes: { title: { from: "old" } }, pull_request: gh.current });
  assert.equal(runs(), 0, "a title edit is not a reason to test");
  await send({ action: "edited", changes: { base: { ref: { from: "develop" } } }, pull_request: gh.current });
  assert.equal(runs(), 1);
});

test("target branches: the merge gate holds only PRs into them, and releases the ones a new choice leaves out", async () => {
  const { db, api, send, gh, id } = setup();
  db.updateProject(id, { gate: 1 });
  await api("/branches", { branches: ["main"] });
  gh.current = pr("develop", { labels: [{ name: "gespann" }] });
  await send({ action: "labeled", label: { name: "gespann" }, pull_request: gh.current });
  assert.deepEqual(gh.calls, [], "no hold and no run for a PR into develop, label or not");

  gh.current = pr("main", { labels: [{ name: "gespann" }] });
  await send({ action: "edited", changes: { base: { ref: { from: "develop" } } }, pull_request: gh.current });
  assert.deepEqual(gh.calls, ["draft", "check"], "retargeted to main: held and tested");
  assert.equal(db.hold(id, 7)?.held, 1);

  // Only develop now: the held PR into main is released, and its gespann comment says why.
  db.setHold(id, 7, { comment_id: 5 });
  await api("/branches", { branches: ["develop"] });
  await new Promise((ok) => setTimeout(ok, 30));
  assert.equal(db.hold(id, 7)?.held, 0);
  assert.equal(gh.calls.at(-1), "ready");
  assert.match(gh.comments.at(-1) ?? "", /does not test pull requests into `main`/);
});

test("target branches: with no choice made, the recipe's branches also bound the merge gate", async () => {
  const { db, send, gh, id } = setup(RECIPE("main"));
  db.updateProject(id, { gate: 1 });
  gh.current = pr("develop", { labels: [{ name: "gespann" }] });
  await send({ action: "labeled", label: { name: "gespann" }, pull_request: gh.current });
  assert.deepEqual(gh.calls, [], "the recipe tests only main: no hold and no run for develop");
  gh.current = pr("main", { labels: [{ name: "gespann" }] });
  await send({ action: "edited", changes: { base: { ref: { from: "develop" } } }, pull_request: gh.current });
  assert.deepEqual(gh.calls, ["draft", "check"]);
});

test("target branches: a PR retargeted between two chosen branches is tested again against the new one", async () => {
  const { db, api, send, runs, gh, id } = setup();
  await api("/branches", { branches: ["main", "develop"] });
  gh.current = pr("main");
  await send({ action: "opened", pull_request: gh.current });
  const first = db.runs(id)[0]!;
  db.updateRun(first.id, { status: "done", outcome: "PASS" });
  gh.current = pr("develop");
  await send({ action: "edited", changes: { base: { ref: { from: "main" } } }, pull_request: gh.current });
  assert.equal(runs(), 2, "the pass on main does not count for develop");
  assert.equal(db.runs(id)[0]!.base_ref, "develop");

  // Retargeted back while the develop test still waits: that test is replaced, not joined.
  gh.current = pr("main");
  await send({ action: "edited", changes: { base: { ref: { from: "develop" } } }, pull_request: gh.current });
  const [latest, replaced] = db.runs(id);
  assert.equal(latest!.base_ref, "main");
  assert.equal(latest!.status, "queued");
  assert.equal(replaced!.status, "cancelled");
});

test("target branches: a pass against the old target branch does not satisfy the gate after a retarget", () => {
  const { db, id } = setup();
  db.updateProject(id, { gate: 1 });
  const p = db.project(id)!;
  const run = db.createRun({ project_id: id, pr: 7, title: "t", head: "a".repeat(40), base: "b".repeat(40), base_ref: "main", token: "0".repeat(32) });
  db.updateRun(run, { status: "done", outcome: "PASS" });
  const labels = [{ name: "gespann" }];
  assert.equal(gateState(db, p, pr("main", { labels })), "passed");
  assert.equal(gateState(db, p, pr("develop", { labels })), "testing", "retargeted: held until develop is tested");
});

test("target branches: the setting refuses what is not a branch name", async () => {
  const { api } = setup();
  assert.equal((await api("/branches", { branches: ["a b"] })).status, 400);
  assert.equal((await api("/branches", { branches: "main" })).status, 400);
  assert.equal((await api("/branches", { branches: Array.from({ length: 31 }, (_, i) => `b${i}`) })).status, 400);
  assert.deepEqual((await api("/repo-branches")).json.branches, ["main", "develop", "t3/some-agent-branch"], "the default branch first");
});

test("retargeting out of scope cancels the old test and its late result cannot update the PR", async () => {
  const { db, gh, send, id, config } = setup(RECIPE("main"));
  await send({ action: "opened", pull_request: gh.current });
  const run = db.runs(id)[0]!;
  db.updateRun(run.id, { status: "running" });
  gh.current = pr("develop");
  await send({ action: "edited", changes: { base: {} }, pull_request: gh.current });
  assert.equal(db.run_(run.id)?.status, "cancelled");
  assert.equal(gh.conclusions.at(-1), "neutral");

  const judged = judge(JSON.stringify({ verdict: "PASS", summary: "Works.", checks: [{ expect: "Works", observed: "Works", result: "pass", proof: ["a.png"] }], proof: ["a.png"] }), () => true);
  await report({ db, config, github: () => gh as unknown as Github }, db.project(id)!, { ...run, status: "done", outcome: "PASS" }, judged, ["a.png"], () => {});
  assert.deepEqual(gh.comments, []);
  assert.equal(gh.conclusions.at(-1), "neutral");
});

async function finishPassingTest(t: ReturnType<typeof setup>) {
  await t.send({ action: "opened", pull_request: t.gh.current });
  const run = t.db.runs(t.id)[0]!;
  t.db.updateRun(run.id, { status: "done", outcome: "PASS" });
  const judged = judge(JSON.stringify({ verdict: "PASS", summary: "Works.", checks: [{ expect: "Works", observed: "Works", result: "pass", proof: ["a.png"] }], proof: ["a.png"] }), () => true);
  await report({ db: t.db, config: t.config, github: () => t.gh as unknown as Github }, t.db.project(t.id)!, t.db.run_(run.id)!, judged, ["a.png"], () => {});
  assert.match(t.gh.comments.at(-1) ?? "", /Works/);
  return run;
}

test("retargeting a completed test with the gate off explains what happens on the new target", async () => {
  for (const [recipe, message] of [["main", /automatic testing does not cover/i], ["main,develop", /waiting for a test result/i]] as const) {
    const t = setup(RECIPE(recipe));
    await finishPassingTest(t);
    t.gh.current = pr("develop");
    await t.send({ action: "edited", changes: { base: {} }, pull_request: t.gh.current });
    const comment = t.gh.comments.at(-1) ?? "";
    assert.match(comment, /target branch changed to `develop`.*earlier result no longer applies/);
    assert.match(comment, message);
  }
});

test("later webhooks on the same excluded target leave the neutral check and retarget note alone", async () => {
  const t = setup(RECIPE("main"));
  await finishPassingTest(t);
  t.gh.current = pr("develop");
  await t.send({ action: "edited", changes: { base: {} }, pull_request: t.gh.current });
  assert.equal(t.gh.conclusions.at(-1), "neutral");
  const checks = t.gh.conclusions.length;
  const comments = t.gh.comments.length;
  await t.send({ action: "edited", changes: { base: {} }, pull_request: t.gh.current });
  await t.send({ action: "labeled", label: { name: "gespann" }, pull_request: t.gh.current });
  t.gh.current = pr("develop", { head: { ...t.gh.current.head, sha: "c".repeat(40) } });
  await t.send({ action: "synchronize", pull_request: t.gh.current });
  assert.equal(t.gh.conclusions.length, checks);
  assert.equal(t.gh.comments.length, comments);
  assert.equal(t.runs(), 1);
});

test("returning to the original target at the same head replaces the neutralized test", async () => {
  const t = setup(RECIPE("main"));
  const first = await finishPassingTest(t);
  t.gh.current = pr("develop");
  await t.send({ action: "edited", changes: { base: {} }, pull_request: t.gh.current });
  assert.equal(t.gh.conclusions.at(-1), "neutral");
  t.gh.current = pr("main");
  await t.send({ action: "edited", changes: { base: {} }, pull_request: t.gh.current });
  const [fresh, historical] = t.db.runs(t.id);
  assert.equal(fresh?.status, "queued");
  assert.equal(fresh?.base_ref, "main");
  assert.equal(fresh?.head, first.head);
  assert.equal(historical?.id, first.id);
  assert.equal(historical?.outcome, "PASS");
  assert.deepEqual(t.gh.calls, ["check", "check"]);
  assert.match(t.gh.comments.at(-1) ?? "", /target branch changed to `main`/);
});

test("an author draft pauses automatic testing and an explicit test of a draft can still run", async () => {
  const { db, gh, api, send, id } = setup();
  await send({ action: "opened", pull_request: gh.current });
  const automatic = db.runs(id)[0]!;
  gh.current = pr("main", { draft: true });
  await send({ action: "converted_to_draft", pull_request: gh.current });
  assert.equal(db.run_(automatic.id)?.status, "cancelled");
  const manual = await api("/runs", { pr: 7 });
  assert.equal(manual.status, 200);
  await send({ action: "converted_to_draft", pull_request: gh.current });
  assert.equal(db.runs(id)[0]?.status, "queued");
});

test("a trigger label can start a run while the GitHub files endpoint is down", async (t) => {
  const { gh, send, runs } = setup(RECIPE("main").replace('  paths:', '  label: "please-test"\n  paths:'));
  t.mock.method(gh, "matchChangedFiles", async () => { throw new Error("GitHub files unavailable"); });
  gh.current = pr("main", { labels: [{ name: "please-test" }] });
  await send({ action: "labeled", label: { name: "please-test" }, pull_request: gh.current });
  assert.equal(runs(), 1);
  gh.current = pr("develop", { number: 8, labels: [{ name: "please-test" }] });
  await send({ action: "labeled", label: { name: "please-test" }, pull_request: gh.current });
  assert.equal(runs(), 1);
});

test("a PR known to exceed GitHub's file listing cap runs without requesting any pages", async (t) => {
  const { db, gh, id, send, runs } = setup();
  gh.current = pr("main", { changed_files: 3_001 });
  const pages: number[] = [];
  const real = new Github({ appId: "", slug: "", privateKey: "", webhookSecret: "", clientId: "", clientSecret: "" });
  t.mock.method(real, "asInstallation", async (_i: number, _method: string, path: string) => {
    const page = Number(new URL(path, "https://api.github.com").searchParams.get("page"));
    pages.push(page);
    return Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${page}-${i}.md` }));
  });
  t.mock.method(gh, "matchChangedFiles", real.matchChangedFiles.bind(real));
  await send({ action: "opened", pull_request: gh.current });
  assert.deepEqual(pages, []);
  assert.equal(runs(), 1);
  assert.match(db.jobOfRun(db.runs(id)[0]!.id)?.log ?? "", /GitHub did not list all changed files/);

  pages.length = 0;
  gh.current = pr("main", { number: 8, changed_files: 3_000 });
  await send({ action: "opened", pull_request: gh.current });
  assert.equal(pages.length, 30);
  assert.equal(runs(), 1, "a complete list of exactly 3,000 nonmatching files does not run");
});

test("an interrupted file listing still starts an eligible PR and keeps branch and fork checks", async (t) => {
  const { db, gh, id, send, runs } = setup(RECIPE("main"));
  const pages: number[] = [];
  const real = new Github({ appId: "", slug: "", privateKey: "", webhookSecret: "", clientId: "", clientSecret: "" });
  t.mock.method(real, "asInstallation", async (_i: number, _method: string, path: string) => {
    const page = Number(new URL(path, "https://api.github.com").searchParams.get("page"));
    pages.push(page);
    if (page === 2) throw new GithubError(502, "bad gateway");
    return Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${i}.md` }));
  });
  t.mock.method(gh, "matchChangedFiles", real.matchChangedFiles.bind(real));
  gh.current = pr("main", { changed_files: 101 });
  await send({ action: "opened", pull_request: gh.current });
  assert.deepEqual(pages, [1, 2]);
  assert.equal(runs(), 1);
  assert.match(db.jobOfRun(db.runs(id)[0]!.id)?.log ?? "", /GitHub did not list all changed files/);

  pages.length = 0;
  gh.current = pr("develop", { number: 8, changed_files: 101 });
  await send({ action: "opened", pull_request: gh.current });
  assert.deepEqual(pages, []);
  assert.equal(runs(), 1);

  db.setSetting("orchestrator", JSON.stringify({
    kind: "docker", parallel: 1, why: "", instance: "test", beat: new Date().toISOString(),
    providers: [{ spec: "docker", kind: "docker", parallel: 1, why: "", logins: [], default: true, platform: "linux", forks: true }],
  }));
  gh.current = pr("main", {
    number: 9, changed_files: 101, author_association: "CONTRIBUTOR",
    head: { ...gh.current.head, repo: { full_name: "fork/r" } },
  });
  await send({ action: "opened", pull_request: gh.current });
  assert.deepEqual(pages, [1, 2]);
  assert.equal(runs(), 1);
  assert.equal(db.hold(id, 9)?.wait_head, gh.current.head.sha);
  assert.equal(db.hold(id, 9)?.scan_head, JSON.stringify([gh.current.base.ref, gh.current.base.sha, gh.current.head.sha]), "the fork reached the maintainer approval flow");
});

test("a matching rename on a later page stops the files read immediately", async (t) => {
  const { gh, send, runs } = setup();
  gh.current = pr("main", { changed_files: 225 });
  const pages: number[] = [];
  const real = new Github({ appId: "", slug: "", privateKey: "", webhookSecret: "", clientId: "", clientSecret: "" });
  t.mock.method(real, "asInstallation", async (_i: number, _method: string, path: string) => {
    const page = Number(new URL(path, "https://api.github.com").searchParams.get("page"));
    pages.push(page);
    const files = Array.from({ length: 100 }, (_, i) => ({ filename: `docs/${page}-${i}.md` }));
    return page === 2 ? [{ filename: "docs/moved.md", previous_filename: "src/moved.ts" }, ...files.slice(1)] : files;
  });
  t.mock.method(gh, "matchChangedFiles", real.matchChangedFiles.bind(real));
  await send({ action: "opened", pull_request: gh.current });
  assert.deepEqual(pages, [1, 2]);
  assert.equal(runs(), 1);
});
