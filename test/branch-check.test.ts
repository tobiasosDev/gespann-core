import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { BRANCH_CHECK_PR, Db } from "../src/server/db.ts";
import { type Github, GithubError } from "../src/server/github.ts";
import { sweepMedia } from "../src/server/retention.ts";
import { runSpans } from "../src/server/timings.ts";
import { promptFor, testerPrompt, type TesterInput } from "../src/verify/prompt.ts";
import { parseRecipe } from "../src/verify/recipe.ts";

const HEAD = "a".repeat(40), NEWER = "b".repeat(40), MAIN = "c".repeat(40), LEFT_AT = "d".repeat(40);

function setup(t: TestContext, env: Record<string, string> = { BRANCH_CHECK_REPOS: "Acme/Shop" }) {
  const dataDir = mkdtempSync(join(tmpdir(), "gespann-branch-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const config = loadConfig({ DATA_DIR: dataDir, ADMIN_TOKEN: "adm", BASE_URL: "http://localhost:3000", ...env });
  const db = new Db(":memory:");
  const tips: Record<string, string> = { main: MAIN, "feat/pay": HEAD, merged: MAIN };
  const asked: string[] = [];
  // Anything else, above all a pull request, a check or a comment, throws: a quick check must never ask for it.
  const gh = {
    installUrl: () => "https://github.com/apps/x",
    branchTip: async (_: number, _repo: string, branch: string) => {
      asked.push(branch);
      if (!tips[branch]) throw new GithubError(404, "Not Found");
      return tips[branch];
    },
    mergeBase: async (_: number, _repo: string, base: string, head: string) => ({ base: LEFT_AT, ahead: base === head ? 0 : 2 }),
  } as unknown as Github;
  const server = createApp({ config, db, github: () => gh, githubReady: () => true });
  const user = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  const reader = db.upsertUser({ github_id: 2, login: "reader", name: null, avatar: null });
  const repo = (id: number, name: string) => ({ repo_id: id, installation_id: 9, account: "acme", full_name: name, private: true, default_branch: "main" });
  db.setRepos(user.id, [{ role: "run", ...repo(1, "acme/shop") }, { role: "run", ...repo(2, "acme/other") }]);
  db.setRepos(reader.id, [{ role: "read", ...repo(1, "acme/shop") }]);
  const shop = db.createProject({ owner_id: user.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  const other = db.createProject({ owner_id: user.id, installation_id: 9, repo: "acme/other", repo_id: 2, default_branch: "main" });
  db.updateProject(shop, { setup: "ready" });
  db.updateProject(other, { setup: "ready" });
  db.agentReady = () => true;
  const token = db.createToken(user.id, "laptop").token;
  let n = 0;
  const rpc = async (method: string, params: unknown, as = token) => {
    const res = await server.request("/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${as}` }, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }) });
    return ((await res.json()) as { result?: any; error?: { message: string } });
  };
  const call = async (name: string, args: Record<string, unknown>, as = token) => {
    const r = await rpc("tools/call", { name, arguments: args }, as);
    if (r.error) return { error: r.error.message };
    const text = r.result.content[0].text as string;
    return r.result.isError ? { error: text } : JSON.parse(text);
  };
  return { db, server, dataDir, tips, asked, shop, other, user, reader, rpc, call };
}

const ask = { repo: "acme/shop", branch: "feat/pay", summary: "Pay by invoice\n\nThe checkout offers an invoice." };

test("check_branch queues the pushed commit alone, against the commit its branch left the base at", async (t) => {
  const { db, shop, tips, call } = setup(t);
  db.createRun({ project_id: shop, pr: 7, title: "PR", head: HEAD, base: MAIN, base_ref: "main", token: "1".repeat(32) });
  const r = await call("check_branch", ask);
  assert.equal(r.started, true);
  assert.equal(r.run.quick_check, true);
  assert.equal(r.run.pr, undefined, "no invented pull request number");
  const run = db.run_(r.run.run_id)!;
  assert.deepEqual([run.branch, run.head, run.base, run.access_base, run.base_ref, run.title], ["feat/pay", HEAD, LEFT_AT, LEFT_AT, "main", "Pay by invoice"]);
  assert.ok(run.pr > BRANCH_CHECK_PR, "a number no pull request reaches");
  assert.equal(db.runsOfPr(shop, 7, 1)[0]?.status, "queued", "the PR's own run is untouched");
  assert.match(r.next, /^Keep working\./);
  assert.equal((await call("check_branch", ask)).started, false, "the same commit joins the running check");
  tips["feat/pay"] = NEWER;
  const newer = await call("check_branch", ask);
  assert.equal(newer.started, true);
  assert.equal(db.run_(run.id)?.status, "cancelled", "a newer commit replaces the older check");
  assert.equal(db.run_(newer.run.run_id)?.pr, run.pr, "the branch keeps its number");
});

test("check_branch is offered and allowed only for the repositories of BRANCH_CHECK_REPOS, and needs the right to run tests", async (t) => {
  const on = setup(t);
  const names = async (s: ReturnType<typeof setup>, as?: string) => ((await s.rpc("tools/list", {}, as)).result.tools as { name: string }[]).map((x) => x.name);
  assert.ok((await names(on)).includes("check_branch"));
  assert.match((await on.call("check_branch", { ...ask, repo: "acme/other" })).error, /not turned on for acme\/other/);
  const readOnly = on.db.createToken(on.reader.id, "r").token;
  assert.ok((await on.call("check_branch", ask, readOnly)).error, "a reader starts nothing");
  assert.equal(on.db.runs(on.shop, 5).length, 0);
  for (const env of [{}, { BRANCH_CHECK_REPOS: "acme/elsewhere" }]) {
    const off = setup(t, env as Record<string, string>);
    assert.ok(!(await names(off)).includes("check_branch"));
    assert.match((await off.call("check_branch", ask)).error, /unknown tool/);
  }
  assert.throws(() => loadConfig({ BRANCH_CHECK_REPOS: "shop" }), /not owner\/repo/);
});

test("check_branch says what to do when the branch cannot be checked", async (t) => {
  const { db, shop, asked, call } = setup(t);
  assert.match((await call("check_branch", { ...ask, branch: "nope" })).error, /no branch nope on GitHub: push it first/);
  assert.match((await call("check_branch", { ...ask, branch: "merged" })).error, /no pushed commits that main lacks/);
  assert.match((await call("check_branch", { ...ask, branch: "main" })).error, /both main/);
  assert.match((await call("check_branch", { ...ask, summary: " " })).error, /summary/);
  const before = asked.length;
  for (const branch of ["../x", "a..b", "-x", "a b", "x?y", "a~1", "x.lock", "", 5]) assert.match((await call("check_branch", { ...ask, branch })).error, /name of a branch/, String(branch));
  assert.equal(asked.length, before, "no odd name reaches GitHub");
  for (let i = 0; i < 3; i++) db.updateRun((await call("check_branch", ask)).run.run_id, { status: "done", outcome: "FAIL" });
  assert.match((await call("check_branch", ask)).error, /already tested 3 times/);
  db.updateProject(shop, { setup: "none" });
  assert.match((await call("check_branch", ask)).error, /no prepared environment/);
});

test("a finished quick check reaches nobody but the agent: no GitHub, no notice, no statistics, no attention list", async (t) => {
  const { db, shop, call } = setup(t);
  db.updateProject(shop, { active: 1, gate: 1 });
  const id = (await call("check_branch", ask)).run.run_id as number;
  db.updateRun(id, { status: "running" });
  db.updateRun(id, { status: "done", outcome: "FAIL", finished: new Date(Date.now() + 1000).toISOString(), verdict: JSON.stringify({ outcome: "FAIL", problems: [], verdict: { verdict: "FAIL", summary: "s", proof: [], checks: [{ expect: "e", observed: "o", result: "fail" }] } }) });
  assert.equal(db.hasPendingRunPublication(id), false);
  db.recoverRunQueue();
  assert.equal(db.hasPendingRunPublication(id), false);
  assert.deepEqual(db.pendingRunNotices(10), []);
  assert.deepEqual(db.prsToSync(), []);
  assert.deepEqual(db.endedRuns(shop, "2000-01-01", "2100-01-01"), []);
  assert.deepEqual(db.runsOfPrsEndedIn([shop], "2000-01-01", "2100-01-01"), []);
  assert.deepEqual(db.attentionRuns([shop]), []);
  assert.equal(db.runMinutes(shop).length, 0);
  assert.equal(db.runMinutes(shop, 20, true).length, 1);
  const r = await call("get_run", { run_id: id });
  assert.deepEqual([r.outcome, r.branch, r.merge_gate.on, r.issues[0].kind], ["FAIL", "feat/pay", false, "check_failed"]);
  assert.match((await call("rerun", { run_id: id })).error, /call check_branch again/);
  const span = (run: number) => db.sql.prepare("insert into run_spans (run_id, attempt, source_key, phase, started, ended, elapsed_ms, outcome) values (?, 1, 'm', 'Checkout and merge', 1, 2, 1, 'ok')").run(run);
  const pull = db.createRun({ project_id: shop, pr: 9, title: "PR", head: HEAD, base: MAIN, base_ref: "main", token: "9".repeat(32) });
  span(id);
  span(pull);
  const phases = (run: number) => runSpans(db, run).map((s) => s.phase);
  assert.ok(phases(id).includes("Checkout") && !phases(id).includes("Checkout and merge"), "nothing was merged");
  assert.ok(phases(pull).includes("Checkout and merge"));
});

test("screenshots of a quick check go after the retention days, without asking GitHub", async (t) => {
  const { db, dataDir, call } = setup(t);
  const id = (await call("check_branch", ask)).run.run_id as number;
  const dir = join(dataDir, "runs", String(id));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.png"), "x");
  writeFileSync(join(dir, "verdict.json"), "{}");
  db.updateRun(id, { status: "done", outcome: "PASS", finished: "2027-01-02T10:00:00.000Z", files: JSON.stringify(["a.png", "verdict.json"]) });
  const sweep = (at: string) => sweepMedia({ db, dataDir, days: 10, mergedDays: 90, github: () => { throw new Error("asked GitHub"); }, now: () => Date.parse(at) });
  assert.deepEqual(await sweep("2027-01-12T09:00:00Z"), []);
  assert.deepEqual(await sweep("2027-01-12T11:00:00Z"), [id]);
  assert.deepEqual([existsSync(join(dir, "a.png")), existsSync(join(dir, "verdict.json"))], [false, true]);
});

test("the tester of a quick check gets the short rules; the prompt of a pull request stays as it was", () => {
  const input = { repo: "acme/shop", pr: 7, head: HEAD, base: LEFT_AT, url: "http://127.0.0.1:3000", out: "/o", work: "/w", criteria: "", recipe: parseRecipe("version: 1\ntrigger:\n  paths: ['**']\nenv:\n  up: ./up.sh\n  down: ./down.sh\n  url: http://127.0.0.1:3000\n") } as unknown as TesterInput;
  const pr = testerPrompt(input), quick = testerPrompt({ ...input, branch: "feat/pay" });
  assert.match(pr, /tester for pull request #7 of acme\/shop/);
  assert.doesNotMatch(pr, /QUICK CHECK/);
  assert.match(quick, /tester for branch feat\/pay of acme\/shop/);
  assert.match(quick, /QUICK CHECK of branch feat\/pay/);
  assert.doesNotMatch(quick.split("\n")[0]!, /merged onto|#7/);

  const flagged = testerPrompt({ ...input, branch: "feat/pay", flags: [{ key: "new-checkout", kind: "added", files: ["cart.ts"] }] } as TesterInput);
  assert.match(flagged, /the diff touches new-checkout\. .*test it on, nothing else/);
  assert.doesNotMatch(flagged, /Test each confirmed flag on this copy twice/);
});

test("a flag in the branch's diff is named to the tester, and the judge asks for no off and on results", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-branch-flag-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoDir = join(dir, "repo"), work = join(dir, "work"), recipeFile = join(dir, "verify.yml");
  mkdirSync(repoDir);
  writeFileSync(recipeFile, "version: 1\ntrigger:\n  paths: ['**']\nenv:\n  up: ./up.sh\n  down: ./down.sh\n  url: http://127.0.0.1:3000\n");
  const git = (...a: string[]) => execFileSync("git", ["-C", repoDir, "-c", "user.name=t", "-c", "user.email=t@example.test", ...a], { encoding: "utf8" }).trim();
  const commit = (text: string) => { writeFileSync(join(repoDir, "cart.ts"), text); git("add", "."); git("commit", "-q", "-m", "c"); return git("rev-parse", "HEAD"); };
  git("init", "-q");
  const base = commit("show();\n"), head = commit('if (isFeatureEnabled("new-cart")) show();\n');
  const listed = (branch?: string) => {
    const prompt = promptFor("tester", { repo: "acme/shop", pr: 7, head, base, url: "http://127.0.0.1:3000", out: join(dir, "out"), work, criteria: "", recipeFile, repoDir, ...(branch ? { branch } : {}) });
    assert.match(prompt, /new-cart/);
    return (JSON.parse(readFileSync(join(work, "flag-changes.json"), "utf8")) as { key: string }[]).map((f) => f.key);
  };
  assert.deepEqual(listed(), ["new-cart"]);
  assert.deepEqual(listed("feat/cart"), []);
});
