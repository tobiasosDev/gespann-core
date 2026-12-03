import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { renderComment } from "../src/server/comment.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { Github, LinkedIssue, PullRequest } from "../src/server/github.ts";
import { prContext } from "../src/server/jobs.ts";
import { linearIssues, linearRefs } from "../src/server/linear.ts";
import { open as openKey, seal as sealKey } from "../src/server/openrouter.ts";
import { parseRecipe } from "../src/verify/recipe.ts";
import { finish, prepare } from "../src/verify/run.ts";
import { judge } from "../src/verify/verdict.ts";
import { setupCopyHttp } from "./fixtures/copy-http.ts";

setupCopyHttp();

const KEY = `lin_api_${"a".repeat(40)}`;

function pull(over: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 4,
    node_id: "PR_4",
    title: "Export orders",
    body: "",
    draft: false,
    state: "open",
    merged: false,
    head: { sha: "a".repeat(40), ref: "tobi/eng-12-export-orders", repo: { full_name: "acme/shop" } },
    base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "acme/shop" } },
    labels: [],
    html_url: "https://github.com/acme/shop/pull/4",
    ...over,
  };
}

const issue = (id: string, title: string, description: string | null = "") => ({ identifier: id, title, description, url: `https://linear.app/acme/issue/${id}/x` });

/** A fake Linear: answers the ids it knows and the issues attached to the PR, and records each request. */
function fakeLinear(known: ReturnType<typeof issue>[], attached: ReturnType<typeof issue>[] = [], repoAttached: ReturnType<typeof issue>[] = []) {
  const calls: { auth: string | null; query: string; variables: Record<string, unknown> }[] = [];
  let fail: { status: number; body: unknown } | null = null;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.linear.app/graphql");
    const body = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
    calls.push({ auth: new Headers(init.headers).get("authorization"), ...body });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (fail) return json(fail.body, fail.status);
    if (body.query.includes("viewer")) return json({ data: { viewer: { organization: { name: "Acme", urlKey: "acme" } } } });
    const or = ((body.variables.filter as { or: { team: { key: { eqIgnoreCase: string } }; number: { eq: number } }[] }).or ?? []);
    const wanted = new Set(or.map((f) => `${f.team.key.eqIgnoreCase}-${f.number.eq}`.toUpperCase()));
    return json({
      data: {
        attachmentsForURL: { nodes: body.variables.url === "https://github.com/acme/shop/pull/4" ? attached.map((i) => ({ issue: i })) : [] },
        ...(body.variables.repoUrl === "https://github.com/acme/shop" && body.variables.byRepo !== false ? { repo: { nodes: repoAttached.map((i) => ({ issue: i })) } } : {}),
        ...(body.variables.byId ? { issues: { nodes: known.filter((i) => wanted.has(i.identifier)) } } : {}),
      },
    });
  }) as typeof fetch;
  return { fetchImpl, calls, failWith: (status: number, body: unknown) => (fail = { status, body }) };
}

test("Linear ids the PR resolves: branch, title and closing words; a bare mention in the description is none", () => {
  const ids = (p: PullRequest) => linearRefs(p).map((r) => r.id);
  assert.deepEqual(linearRefs(pull()), [{ id: "ENG-12" }], "Linear's branch name");
  assert.deepEqual(
    linearRefs(
      pull({
        head: { sha: "a", ref: "feature/fix-login", repo: null },
        title: "[ENG-7] Export orders as CSV",
        body: "Fixes ENG-3, closes https://linear.app/Acme/issue/OPS-44/slow-export.\nSee ENG-99, refs ENG-98. Resolves eng-3 again. Fixes #12.\nFixes [ENG-20](https://linear.app/acme/issue/ENG-20/paging) and closes [ENG-7](https://linear.app/other/issue/ENG-7/x).\nResolves [Slow search](https://linear.app/acme/issue/ENG-30/slow), fixes [ENG-1](https://linear.app/acme/issue/ENG-31/y).\nCloses [[Bug] Slow sort](https://linear.app/acme/issue/ENG-32/z).",
      }),
    ),
    [{ id: "ENG-7" }, { id: "ENG-3" }, { id: "OPS-44", workspaces: ["acme"] }, { id: "ENG-20", workspaces: ["acme"] }, { id: "ENG-30", workspaces: ["acme"] }, { id: "ENG-31", workspaces: ["acme"] }, { id: "ENG-32", workspaces: ["acme"] }],
    "an id named plainly anywhere is the connected workspace's; one named only by URL keeps its workspace",
  );
  assert.deepEqual(ids(pull({ head: { sha: "a", ref: "main", repo: null }, title: "Bump UTF-8 handling", body: null })), ["UTF-8"], "only a candidate: Linear says which exist");
  assert.deepEqual(ids(pull({ head: { sha: "a", ref: "renovate/node-22", repo: null }, title: "chore", body: "" })), ["NODE-22"]);
});

test("Linear: an id named by another workspace's URL is not this workspace's issue of the same id", async () => {
  const l = fakeLinear([issue("ENG-12", "Export orders"), issue("ENG-20", "Paging")]);
  const p = pull({ head: { sha: "a", ref: "main", repo: null }, title: "Export", body: "Fixes https://linear.app/other/issue/ENG-12/x, fixes [ENG-20](https://linear.app/ACME/issue/ENG-20/paging)" });
  assert.deepEqual((await linearIssues(KEY, p, l.fetchImpl, { teams: ["ENG"] })).map((i) => i.ref), ["ENG-20"]);
  const both = pull({ head: { sha: "a", ref: "main", repo: null }, title: "Export", body: "Fixes https://linear.app/other/issue/ENG-12/x, fixes https://linear.app/acme/issue/ENG-12/x" });
  assert.deepEqual(linearRefs(both), [{ id: "ENG-12", workspaces: ["other", "acme"] }]);
  assert.deepEqual((await linearIssues(KEY, both, l.fetchImpl, { teams: ["ENG"] })).map((i) => i.ref), ["ENG-12"], "one of the named workspaces is this one");
});

test("Linear issues: the ids Linear knows in the order the PR names them, then issues attached to the PR, each once", async () => {
  const l = fakeLinear([issue("ENG-12", "Export orders", "Admins export all orders as CSV."), issue("ENG-3", "Paging", null)], [issue("ENG-12", "Export orders"), issue("OPS-5", "Slow export")]);
  const got = await linearIssues(KEY, pull({ title: "Export orders UTF-8", body: "Fixes ENG-3" }), l.fetchImpl, { teams: ["ENG"] });
  assert.deepEqual(got, [
    { ref: "ENG-12", title: "Export orders", body: "Admins export all orders as CSV.", url: "https://linear.app/acme/issue/ENG-12/x" },
    { ref: "ENG-3", title: "Paging", body: "", url: "https://linear.app/acme/issue/ENG-3/x" },
    { ref: "OPS-5", title: "Slow export", body: "", url: "https://linear.app/acme/issue/OPS-5/x" },
  ]);
  assert.equal(l.calls.length, 1, "one request");
  assert.equal(l.calls[0]?.auth, KEY, "a personal key goes without Bearer");
  assert.deepEqual(l.calls[0]?.variables.filter, {
    or: [
      { team: { key: { eqIgnoreCase: "ENG" } }, number: { eq: 12 } },
      { team: { key: { eqIgnoreCase: "ENG" } }, number: { eq: 3 } },
    ],
  });

  // No id anywhere: only what Linear attached to the PR.
  const none = fakeLinear([], []);
  assert.deepEqual(await linearIssues(KEY, pull({ head: { sha: "a", ref: "main", repo: null } }), none.fetchImpl), []);
  assert.equal(none.calls[0]?.variables.byId, false);

  l.failWith(400, { errors: [{ message: "Authentication required, not authenticated" }] });
  await assert.rejects(linearIssues(KEY, pull(), l.fetchImpl), /Linear 400: Authentication required/, "a Linear failure is no empty list");
  l.failWith(502, "<html>bad gateway</html>");
  await assert.rejects(linearIssues(KEY, pull(), l.fetchImpl), /Linear 502/);
});

test("the tester's context: GitHub and Linear issues together; Linear down keeps the GitHub issues and says so", async () => {
  const gh = {
    pull: async () => pull({ body: "Fixes #2" }),
    linkedIssues: async (): Promise<LinkedIssue[]> => [{ ref: "#2", title: "Checkout", body: "Users pay.", url: "https://github.com/acme/shop/issues/2" }],
  } as unknown as Github;
  const p = { installation_id: 9, repo: "acme/shop", tracker_policy: JSON.stringify({ linearTeams: ["ENG"], jiraProjects: [], confluenceSpaces: [], publishDetails: false }) } as never;
  const l = fakeLinear([issue("ENG-12", "Export orders", "All orders.")]);
  const both = await prContext(gh, p, 4, { linear: KEY }, { fetchImpl: l.fetchImpl });
  assert.deepEqual(both.issues.map((i) => i.ref), ["#2", "ENG-12"]);
  assert.equal(both.unread, null);

  const without = await prContext(gh, p, 4, {}, { fetchImpl: l.fetchImpl });
  assert.deepEqual(without.issues.map((i) => i.ref), ["#2"], "no key: Linear is not asked");
  assert.equal(l.calls.length, 1);

  l.failWith(500, { errors: [{ message: "internal" }] });
  const down = await prContext(gh, p, 4, { linear: KEY }, { fetchImpl: l.fetchImpl });
  assert.deepEqual(down.issues.map((i) => i.ref), ["#2"]);
  assert.match(String(down.unread), /^Linear issue goals not checked: Linear 500: internal$/);

  // A key that no longer opens (SESSION_SECRET changed): the run says so instead of passing quietly.
  const sealedOff = await prContext(gh, p, 4, { linear: new Error("the Linear key cannot be opened with this SESSION_SECRET; connect Linear again in Settings") }, { fetchImpl: l.fetchImpl });
  assert.deepEqual(sealedOff.issues.map((i) => i.ref), ["#2"]);
  assert.match(String(sealedOff.unread), /connect Linear again in Settings/);
});

test("Settings → Linear: the key is checked with Linear, kept sealed, and shows its workspace until disconnected", async () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-linear-")), SESSION_SECRET: "s3cret" });
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  db.createSession("s".repeat(64), u.id);
  const l = fakeLinear([]);
  const server = createApp({ config, db, github: () => ({}) as Github, githubReady: () => false, fetch: l.fetchImpl });
  const headers = { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1", "Content-Type": "application/json" };
  const post = (path: string, body: unknown) => server.request(path, { method: "POST", headers, body: JSON.stringify(body) });
  const settings = async () => (await (await server.request("/api/settings", { headers })).json()) as { linear: unknown };

  assert.deepEqual((await settings()).linear, { workspace: null });
  const bad = await post("/api/settings/linear", { key: "ghp_nope" });
  assert.equal(bad.status, 400);
  assert.equal(l.calls.length, 0, "a key of the wrong shape is not sent to Linear");

  assert.equal((await post("/api/settings/linear", { key: ` ${KEY} ` })).status, 200);
  assert.deepEqual((await settings()).linear, { workspace: { name: "Acme", urlKey: "acme" } });
  const stored = db.linear(u.id)?.linear_key ?? "";
  assert.ok(stored && !stored.includes(KEY), "never in the clear");
  assert.equal(openKey("s3cret", stored), KEY);
  assert.throws(() => openKey("other", stored));

  l.failWith(400, { errors: [{ message: "Authentication required" }] });
  const refused = await post("/api/settings/linear", { key: `lin_api_${"b".repeat(40)}` });
  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as { error: string }).error, /Linear did not accept the key: .*Authentication required/);
  assert.equal(openKey("s3cret", db.linear(u.id)?.linear_key ?? ""), KEY, "a refused key does not replace the working one");

  assert.equal((await post("/api/settings/linear/disconnect", {})).status, 200);
  assert.deepEqual((await settings()).linear, { workspace: null });
  assert.equal(db.linear(u.id)?.linear_key, null);
  assert.ok(sealKey("k", "x") !== sealKey("k", "x"), "a fresh iv each time");
});

test("a Linear goal links to its issue: finish adds the url, the PR comment links the id", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gespann-linear-")));
  writeFileSync(join(dir, "verify.yml"), "");
  const c = { root: dir, recipeFile: join(dir, "verify.yml"), pr: "7", head: "a".repeat(40), base: "b".repeat(40), run: "0123456789ab", work: join(dir, "work"), out: join(dir, "out") };
  const r = parseRecipe('version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: $TEST_COPY_URL\n');
  assert.ok((await prepare(c, r)).ok);
  mkdirSync(c.out, { recursive: true });
  writeFileSync(join(c.work, "issues.json"), JSON.stringify([{ ref: "#2", url: "https://github.com/acme/shop/issues/2" }, { ref: "ENG-12", url: "https://linear.app/acme/issue/ENG-12/x" }]));
  writeFileSync(join(c.out, "a.png"), readFileSync(new URL("fixtures/screenshot.png", import.meta.url)));
  const goal = (issue: string) => ({ issue, goal: "it works", observed: "it works", result: "met", proof: ["a.png"] });
  const check = { expect: "Export works", observed: "CSV downloaded", result: "pass", proof: ["a.png"] };
  writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "PASS", summary: "s", checks: [check], goals: [goal("#2"), goal("eng-12")], proof: ["a.png"] }));
  const f = await finish(c, r, 1000);
  assert.deepEqual(f.judged.problems, []);
  assert.equal(f.outcome, "PASS", "Linear ids compare loosely like GitHub refs");
  assert.deepEqual(f.judged.verdict?.goals?.map((g) => g.url), ["https://github.com/acme/shop/issues/2", "https://linear.app/acme/issue/ENG-12/x"]);

  const body = renderComment({ outcome: f.outcome, judged: f.judged, files: ["a.png"], fileUrl: (x) => `https://x/${x}`, runUrl: "u", baseUrl: "https://x", head: "abcdef1", baseRef: "main" });
  assert.match(body, /\| <img [^|]*alt="Met"> \[eng-12\]\(https:\/\/linear\.app\/acme\/issue\/ENG-12\/x\): it works \|/);
  const old = judge(JSON.stringify({ verdict: "PASS", summary: "s", checks: [check], goals: [goal("#2")], proof: ["a.png"] }), () => true, ["#2"]);
  assert.match(renderComment({ outcome: old.outcome, judged: old, files: [], fileUrl: (x) => x, runUrl: "u", baseUrl: "https://x", head: "abcdef1", baseRef: "main" }), /> #2: it works \|/, "a goal without url stays plain");
});

test("a named tracker issue needs a matching tracker link or a project allow rule", async () => {
  const l = fakeLinear([issue("ENG-12", "Private draft", "Private description")], [issue("OPS-5", "Linked goal")]);
  const got = await linearIssues(KEY, pull(), l.fetchImpl);
  assert.deepEqual(got.map((i) => i.ref), ["OPS-5"]);
  assert.equal(l.calls[0]?.variables.byId, false, "no request for unapproved issue contents");
});

test("repository attachments only qualify issues the PR names", async () => {
  const l = fakeLinear([], [issue("OPS-5", "Attached to the PR")], [
    issue("ENG-12", "Named in the branch"),
    issue("ENG-20", "Mentioned only in the description"),
    issue("ENG-30", "Named via a different workspace"),
  ]);
  const scope = { repoUrl: "https://github.com/acme/shop" };
  const named = pull({ body: "See ENG-20. Fixes https://linear.app/other/issue/ENG-30/x" });
  assert.deepEqual((await linearIssues(KEY, named, l.fetchImpl, scope)).map((i) => i.ref), ["ENG-12", "OPS-5"]);
  const unrelated = pull({ head: { ...named.head, ref: "feature/unrelated" } });
  assert.deepEqual((await linearIssues(KEY, unrelated, l.fetchImpl, scope)).map((i) => i.ref), ["OPS-5"]);
});

test("forks and stale runs do not query either external tracker", async () => {
  const p = { installation_id: 9, repo: "acme/shop", repo_id: 42 } as never;
  const original = pull({ base: { sha: "b", ref: "main", repo: { full_name: "acme/shop", id: 42 } } });
  const fork = pull({ ...original, head: { ...original.head, repo: { full_name: "other/shop" } } });
  const fetchImpl: typeof fetch = async () => assert.fail("tracker request must not run");
  const trackers = { linear: KEY, jira: { url: "https://jira.example", user: "u", token: "t" } };
  for (const [current, run, why] of [
    [fork, { fork: 0, head: fork.head.sha }, /comes from a fork/],
    [original, { fork: 1, head: original.head.sha }, /comes from a fork/],
    [original, { fork: 0, head: "old" }, /different head/],
  ] as const) {
    const gh = { pull: async () => current, linkedIssues: async () => [] } as unknown as Github;
    const result = await prContext(gh, p, 4, trackers, { fetchImpl }, run);
    assert.deepEqual(result.trackerIssues, []);
    assert.match(result.unread ?? "", why);
  }
});
