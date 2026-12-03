import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { Github, LinkedIssue, PullRequest } from "../src/server/github.ts";
import { internalToken } from "../src/server/internal.ts";
import { type JiraAccess, jiraBaseUrl, jiraIssues as scopedJiraIssues, jiraRefs, jiraSite, type JiraNet, type Lookup } from "../src/server/jira.ts";
import { issuesText, prContext } from "../src/server/jobs.ts";
import { renderComment } from "../src/server/comment.ts";
import { open as openKey, seal as sealKey } from "../src/server/openrouter.ts";
import { parseRecipe } from "../src/verify/recipe.ts";
import { finish, prepare } from "../src/verify/run.ts";
import { judge } from "../src/verify/verdict.ts";
import { setupCopyHttp } from "./fixtures/copy-http.ts";

setupCopyHttp();

const CLOUD: JiraAccess = { url: "https://acme.atlassian.net", user: "tobi@acme.com", token: "ATATT3xFfGF0abc" };
const DC: JiraAccess = { url: "https://jira.acme.com/jira", user: "", token: "NjQ2Mzk4OTc0NTY3OkPAT" };
const PUBLIC: Lookup = async () => ["203.0.113.7"];

function pull(over: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 4,
    node_id: "PR_4",
    title: "Export orders",
    body: "",
    draft: false,
    state: "open",
    merged: false,
    head: { sha: "a".repeat(40), ref: "feature/ENG-12-export-orders", repo: { full_name: "acme/shop" } },
    base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "acme/shop" } },
    labels: [],
    html_url: "https://github.com/acme/shop/pull/4",
    ...over,
  };
}

const jiraIssues = (a: JiraAccess, pr: PullRequest, net?: JiraNet, unread?: string[]) =>
  scopedJiraIssues(a, pr, net, { projects: ["ENG", "OPS"], spaces: ["ENG"], unread });

type Known = Record<string, { summary: string; description?: unknown }>;

type Wiki = { links?: Record<string, { application?: { type?: string }; object?: { url?: string } }[]>; pages?: Record<string, { title: string; storage: string; blog?: boolean }> };

/** A fake Jira at `base`: REST v2 issues, remote links, myself and serverInfo, and Confluence Cloud's v2 pages under /wiki; records each request. */
function fakeJira(base: string, known: Known, deployment: "Cloud" | "Server" = "Cloud", wiki: Wiki = {}) {
  const calls: { url: string; auth: string | null; redirect: RequestRedirect | undefined }[] = [];
  let fail: { status: number; body: string } | null = null;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, auth: new Headers(init.headers).get("authorization"), redirect: init.redirect });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    if (fail) return new Response(fail.body, { status: fail.status });
    assert.ok(url.startsWith(`${base}/rest/api/2/`) || url.startsWith(`${base}/wiki/api/v2/`), url);
    const path = url.slice(base.length);
    const link = /^\/rest\/api\/2\/issue\/([^/?]+)\/remotelink$/.exec(path);
    if (link) return json(wiki.links?.[decodeURIComponent(link[1] ?? "")] ?? []);
    if (path === "/wiki/api/v2/spaces/9") return json({ id: "9", key: "ENG" });
    const wp = /^\/wiki\/api\/v2\/(pages|blogposts)\/(\d+)(\?body-format=storage)?$/.exec(path);
    if (wp) {
      const page = wiki.pages?.[wp[2] ?? ""];
      if (!page || !!page.blog !== (wp[1] === "blogposts")) return json({ errors: [{ status: 404, title: "Not Found" }] }, 404);
      return json({ id: wp[2], spaceId: "9", title: page.title, ...(wp[3] ? { body: { storage: { value: page.storage, representation: "storage" } } } : {}), _links: { webui: `/spaces/ENG/pages/${wp[2]}/${encodeURIComponent(page.title)}` } });
    }
    if (path === "/rest/api/2/myself") return json({ displayName: "Tobi", name: "tobi" });
    if (path === "/rest/api/2/serverInfo") return json({ serverTitle: "Acme Jira", deploymentType: deployment });
    const m = /^\/rest\/api\/2\/issue\/([^?]+)\?fields=(project(?:,summary,description,attachment)?)$/.exec(path);
    if (!m) return json({ errorMessages: ["not found"] }, 404);
    const requested = decodeURIComponent(m[1] ?? "");
    const keys = Object.keys(known);
    const key = known[requested] ? requested : keys[Number(requested) - 1];
    const issue = key ? known[key] : undefined;
    return issue ? json({ id: String(keys.indexOf(key!) + 1), key, fields: { project: { key: key!.split("-")[0] }, ...(m[2] === "project" ? {} : issue) } }) : json({ errorMessages: ["Issue does not exist or you do not have permission to see it."] }, 404);
  }) as typeof fetch;
  return { fetchImpl, calls, failWith: (status: number, body: unknown) => (fail = { status, body: typeof body === "string" ? body : JSON.stringify(body) }) };
}

test("Jira address: an issue link or a board page gives the site; Cloud has no context path, a self-hosted Jira keeps its own", () => {
  assert.equal(jiraBaseUrl("https://acme.atlassian.net/browse/ENG-12"), "https://acme.atlassian.net");
  assert.equal(jiraBaseUrl(" https://acme.atlassian.net/jira/software/projects/ENG/boards/1 "), "https://acme.atlassian.net");
  assert.equal(jiraBaseUrl("https://jira.acme.com/jira/browse/ENG-12"), "https://jira.acme.com/jira");
  assert.equal(jiraBaseUrl("https://jira.acme.com:8443/secure/Dashboard.jspa"), "https://jira.acme.com:8443");
  assert.equal(jiraBaseUrl("http://10.0.0.5:8080/"), "http://10.0.0.5:8080");
  assert.throws(() => jiraBaseUrl("jira.acme.com"), /enter your Jira's address/);
  assert.throws(() => jiraBaseUrl("ftp://jira.acme.com"), /https:\/\//);
  assert.throws(() => jiraBaseUrl("https://tobi:pw@jira.acme.com"), /own fields/);
});

test("Jira keys the PR resolves: branch, title, closing words, and links into this Jira only", () => {
  assert.deepEqual(jiraRefs(pull(), CLOUD.url), ["ENG-12"], "Jira's branch name");
  assert.deepEqual(
    jiraRefs(
      pull({
        head: { sha: "a", ref: "main", repo: null },
        title: "[OPS-7] Export orders",
        body: "Fixes ENG-3, closes https://acme.atlassian.net/browse/ENG-44.\nSee ENG-99. Resolves https://other.atlassian.net/browse/ENG-50.\nFixes [slow export](https://ACME.atlassian.net/browse/eng-60) and closes https://linear.app/acme/issue/ENG-70/x.",
      }),
      CLOUD.url,
    ),
    ["OPS-7", "ENG-3", "ENG-44", "ENG-60"],
  );
  const dc = pull({ head: { sha: "a", ref: "main", repo: null }, title: "x", body: "Fixes https://jira.acme.com/jira/browse/ENG-1, fixes https://jira.acme.com/browse/ENG-2" });
  assert.deepEqual(jiraRefs(dc, DC.url), ["ENG-1"], "a self-hosted Jira's context path is part of the site");
});

test("Jira Cloud issues: email and API token as Basic auth, unknown keys left out, no redirects followed", async () => {
  const j = fakeJira(CLOUD.url, { "ENG-12": { summary: "Export orders", description: "Admins export all orders as *CSV*." }, "ENG-3": { summary: "Paging", description: null } });
  const got = await jiraIssues(CLOUD, pull({ title: "Export orders UTF-8", body: "Fixes ENG-3" }), { fetchImpl: j.fetchImpl, lookup: PUBLIC });
  assert.deepEqual(got, [
    { ref: "ENG-12", title: "Export orders", body: "Admins export all orders as *CSV*.", url: "https://acme.atlassian.net/browse/ENG-12" },
    { ref: "ENG-3", title: "Paging", body: "", url: "https://acme.atlassian.net/browse/ENG-3" },
  ]);
  assert.deepEqual(j.calls.map((c) => c.url.slice(CLOUD.url.length)), [
    ...["ENG-12", "UTF-8", "ENG-3"].map((k) => `/rest/api/2/issue/${k}/remotelink`),
    ...["ENG-12", "ENG-3"].map((k) => `/rest/api/2/issue/${k}?fields=project`),
    ...[1, 2].map((id) => `/rest/api/2/issue/${id}?fields=project,summary,description,attachment`),
  ]);
  assert.equal(j.calls[0]?.auth, `Basic ${Buffer.from("tobi@acme.com:ATATT3xFfGF0abc").toString("base64")}`);
  assert.ok(j.calls.every((c) => c.redirect === "manual"));

  const none = fakeJira(CLOUD.url, {});
  assert.deepEqual(await jiraIssues(CLOUD, pull({ head: { sha: "a", ref: "main", repo: null } }), { fetchImpl: none.fetchImpl, lookup: PUBLIC }), []);
  assert.equal(none.calls.length, 0, "a PR without a key costs no request");

  j.failWith(401, "");
  await assert.rejects(jiraIssues(CLOUD, pull(), { fetchImpl: j.fetchImpl, lookup: PUBLIC }), /Jira 401: .*user or token wrong/);
  j.failWith(200, "<html>Log in</html>");
  await assert.rejects(jiraIssues(CLOUD, pull(), { fetchImpl: j.fetchImpl, lookup: PUBLIC }), /not Jira's API/);
  j.failWith(302, "");
  await assert.rejects(jiraIssues(CLOUD, pull(), { fetchImpl: j.fetchImpl, lookup: PUBLIC }), /redirects/);
});

test("Confluence: pages a Jira Cloud issue links, in its description or as a Jira link, reach the tester as text", async () => {
  const spec = `<h2>Goal</h2><p>Admins export <strong>all</strong> orders &amp; refunds, &Uuml;bersicht&nbsp;&ndash; caf&eacute; &#252;&#x2713;.</p><ul><li>CSV, UTF-8</li><li>Max 10&nbsp;000 rows</li></ul><table><tr><th>Field</th><th>Format</th></tr><tr><td>date</td><td>ISO</td></tr></table><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[a < b]]></ac:plain-text-body></ac:structured-macro><ac:image><ri:attachment ri:filename="mock.png" /></ac:image>`;
  const j = fakeJira(
    CLOUD.url,
    {
      "ENG-12": {
        summary: "Export orders",
        description: "Built from [the spec|https://acme.atlassian.net/wiki/spaces/ENG/pages/111/Export+spec]. Old: https://acme.atlassian.net/wiki/spaces/ENG/pages/111. Shared: https://acme.atlassian.net/wiki/x/8QkxQQY. Notes: https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=555. Elsewhere: https://other.atlassian.net/wiki/spaces/X/pages/9/Y",
      },
      "ENG-13": { summary: "Release" },
    },
    "Cloud",
    {
      links: {
        "ENG-13": [
          { application: { type: "com.atlassian.confluence" }, object: { url: "https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=222" } },
          { application: { type: "com.atlassian.confluence" }, object: { url: "https://acme.atlassian.net/wiki/pages/viewpage.action?pageId=333" } },
          { object: { url: "https://acme.atlassian.net/wiki/spaces/ENG/pages/444/Web" } },
        ],
      },
      pages: { "111": { title: "Export spec", storage: spec }, "26863536625": { title: "Shared", storage: "<p>s</p>" }, "555": { title: "Notes", storage: "<p>n</p>" }, "222": { title: "Release note", storage: "<p>Ships Monday.</p>", blog: true } },
    },
  );
  const [issue] = await jiraIssues(CLOUD, pull(), { fetchImpl: j.fetchImpl, lookup: PUBLIC });
  assert.deepEqual(issue?.pages?.map((p) => [p.title, p.url]), [
    ["Export spec", "https://acme.atlassian.net/wiki/spaces/ENG/pages/111/Export%20spec"],
    ["Shared", "https://acme.atlassian.net/wiki/spaces/ENG/pages/26863536625/Shared"],
    ["Notes", "https://acme.atlassian.net/wiki/spaces/ENG/pages/555/Notes"],
  ]);
  assert.equal(issue?.pages?.[0]?.text, "## Goal\nAdmins export all orders & refunds, Übersicht – café ü✓.\n\n- CSV, UTF-8\n- Max 10 000 rows\nField | Format |\ndate | ISO |\n\na < b\n[image: mock.png]");
  // Linked in Jira: a blog post by page id, and a page that is gone.
  const unread: string[] = [];
  const linked = (await jiraIssues(CLOUD, pull({ head: { sha: "a", ref: "main", repo: null }, title: "ENG-13" }), { fetchImpl: j.fetchImpl, lookup: PUBLIC }, unread))[0]?.pages;
  assert.deepEqual(linked?.map((p) => p.title), ["Release note"]);
  assert.match(unread.join(" "), /Confluence page 333 not read/);
  assert.ok(!j.calls.some((c) => c.url.includes("other.atlassian.net") || c.url.includes("/444")), "only Confluence pages of this site, and only Confluence links");
  assert.ok(j.calls.filter((c) => c.url.includes("/wiki/")).every((c) => c.auth === `Basic ${Buffer.from("tobi@acme.com:ATATT3xFfGF0abc").toString("base64")}`));

  const md = issuesText([{ ref: "ENG-12", title: "Export orders", body: "x", url: "https://acme.atlassian.net/browse/ENG-12", pages: issue?.pages ?? [] }]);
  assert.match(md, /## Confluence page linked from ENG-12: Export spec\n\nhttps:\/\/acme\.atlassian\.net\/wiki\/spaces\/ENG\/pages\/111\/Export%20spec\n\n## Goal/);

  // A self-hosted Jira: its Confluence has its own address and credentials, so nothing is read.
  const dc = fakeJira(DC.url, { "ENG-12": { summary: "x", description: "https://jira.acme.com/jira/wiki/spaces/ENG/pages/111" } }, "Server");
  assert.equal((await jiraIssues(DC, pull(), { fetchImpl: dc.fetchImpl, lookup: PUBLIC }))[0]?.pages, undefined);
  assert.equal(dc.calls.length, 3);
});

test("self-hosted Jira Data Center: a personal access token as Bearer, the context path in every URL", async () => {
  const j = fakeJira(DC.url, { "ENG-12": { summary: "Export orders", description: "h2. Goal\nAll orders." } }, "Server");
  const got = await jiraIssues(DC, pull(), { fetchImpl: j.fetchImpl, lookup: PUBLIC });
  assert.deepEqual(got, [{ ref: "ENG-12", title: "Export orders", body: "h2. Goal\nAll orders.", url: "https://jira.acme.com/jira/browse/ENG-12" }]);
  assert.equal(j.calls[0]?.auth, "Bearer NjQ2Mzk4OTc0NTY3OkPAT");
  assert.deepEqual(await jiraSite(DC, { fetchImpl: j.fetchImpl, lookup: PUBLIC }), { url: DC.url, title: "Acme Jira", deployment: "Server", user: "Tobi" });
});

test("the hosted service calls Jira only over https at public addresses; JIRA_ALLOW_PRIVATE opens the private network", async () => {
  const j = fakeJira("http://10.0.0.5:8080", { "ENG-12": { summary: "Export orders" } }, "Server");
  const inside: JiraAccess = { url: "http://10.0.0.5:8080", user: "", token: "pat" };
  await assert.rejects(jiraIssues(inside, pull(), { fetchImpl: j.fetchImpl }), /https only/);
  await assert.rejects(jiraIssues({ ...inside, url: "https://10.0.0.5" }, pull(), { fetchImpl: j.fetchImpl }), /private network/);
  for (const addr of ["127.0.0.1", "169.254.169.254", "192.168.1.4", "::1", "fd00::1", "::ffff:10.0.0.1", "100.64.0.1"]) {
    await assert.rejects(jiraIssues({ ...DC, url: "https://jira.internal" }, pull(), { fetchImpl: j.fetchImpl, lookup: async () => [addr] }), /private network/, addr);
  }
  await assert.rejects(jiraIssues(DC, pull(), { fetchImpl: j.fetchImpl, lookup: async () => ["203.0.113.7", "10.1.1.1"] }), /private network/, "every address of the name counts");
  await assert.rejects(jiraIssues(DC, pull(), { fetchImpl: j.fetchImpl, lookup: async () => Promise.reject(new Error("ENOTFOUND")) }), /does not resolve/);
  assert.equal(j.calls.length, 0, "none of them was called");
  // The check and the connection resolve separately: a name that looked public to the check still cannot connect to a private address.
  await assert.rejects(jiraIssues({ ...DC, url: "https://localhost:9" }, pull(), { lookup: PUBLIC }), /resolves to a private address/);
  const huge = (async () => new Response("x".repeat(2 << 20), { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(jiraIssues(DC, pull(), { fetchImpl: huge, lookup: PUBLIC }), /more than 1 MB/, "an endless answer is cut off");
  let cancelled = false;
  const redirect = (async () => new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(1024)), cancel: () => void (cancelled = true) }), { status: 302, headers: { location: "https://jira.acme.com/login" } })) as unknown as typeof fetch;
  await assert.rejects(jiraIssues(DC, pull(), { fetchImpl: redirect, lookup: PUBLIC }), /redirects to https:\/\/jira\.acme\.com\/login/);
  assert.ok(cancelled, "a redirect's body is not read on");

  const got = await jiraIssues(inside, pull(), { fetchImpl: j.fetchImpl, allowPrivate: true });
  assert.deepEqual(got.map((i) => i.url), ["http://10.0.0.5:8080/browse/ENG-12"]);
  const env = { SESSION_SECRET: "test-session-secret" };
  assert.equal(loadConfig({ ...env, JIRA_ALLOW_PRIVATE: "1" }).jiraAllowPrivate, true);
  assert.equal(loadConfig(env).jiraAllowPrivate, false);
});

test("the tester's context: GitHub, Linear and Jira issues together, each key once; Jira down keeps the rest and says so", async () => {
  const gh = {
    pull: async () => pull({ body: "Fixes #2, fixes OPS-5" }),
    linkedIssues: async (): Promise<LinkedIssue[]> => [{ ref: "#2", title: "Checkout", body: "Users pay.", url: "https://github.com/acme/shop/issues/2" }],
  } as unknown as Github;
  const p = { installation_id: 9, repo: "acme/shop", tracker_policy: JSON.stringify({ linearTeams: ["ENG", "OPS"], jiraProjects: ["ENG", "OPS"], confluenceSpaces: [], publishDetails: false }) } as never;
  const j = fakeJira(CLOUD.url, { "ENG-12": { summary: "Export orders" }, "OPS-5": { summary: "Slow export" } });
  const both = await prContext(gh, p, 4, { jira: CLOUD }, { fetchImpl: j.fetchImpl, lookup: PUBLIC });
  assert.deepEqual(both.issues.map((i) => i.ref), ["#2", "ENG-12", "OPS-5"]);
  assert.equal(both.unread, null);

  // Linear and Jira both know ENG-12: the tester judges it once.
  const linearFetch = (async (url: string, init: RequestInit) =>
    url.startsWith("https://api.linear.app")
      ? new Response(JSON.stringify({ data: { attachmentsForURL: { nodes: [] }, issues: { nodes: [{ identifier: "ENG-12", title: "Export (Linear)", description: "", url: "https://linear.app/acme/issue/ENG-12/x" }] } } }))
      : j.fetchImpl(url, init)) as typeof fetch;
  const twice = await prContext(gh, p, 4, { linear: `lin_api_${"a".repeat(40)}`, jira: CLOUD }, { fetchImpl: linearFetch, lookup: PUBLIC });
  assert.deepEqual(twice.issues.map((i) => `${i.ref} ${i.title}`), ["#2 Checkout", "ENG-12 Export (Linear)", "OPS-5 Slow export"]);

  j.failWith(503, { errorMessages: ["Jira is down for maintenance"] });
  const down = await prContext(gh, p, 4, { jira: CLOUD }, { fetchImpl: j.fetchImpl, lookup: PUBLIC });
  assert.deepEqual(down.issues.map((i) => i.ref), ["#2"]);
  assert.match(String(down.unread), /^Jira issue goals not checked: Jira 503: Jira is down for maintenance$/);

  const sealedOff = await prContext(gh, p, 4, { jira: new Error("the Jira token cannot be opened with this SESSION_SECRET; connect Jira again in Settings") });
  assert.match(String(sealedOff.unread), /connect Jira again in Settings/);
});

test("Settings → Jira: checked against that Jira, token kept sealed, the site shown until disconnected", async () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-jira-")), SESSION_SECRET: "s3cret" });
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  db.createSession("s".repeat(64), u.id);
  const j = fakeJira(CLOUD.url, {});
  const server = createApp({ config, db, github: () => ({}) as Github, githubReady: () => false, fetch: j.fetchImpl, lookup: PUBLIC });
  const headers = { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1", "Content-Type": "application/json" };
  const post = (path: string, body: unknown) => server.request(path, { method: "POST", headers, body: JSON.stringify(body) });
  const settings = async () => (await (await server.request("/api/settings", { headers })).json()) as { jira: unknown };
  const error = async (r: Response) => ((await r.json()) as { error: string }).error;

  assert.deepEqual((await settings()).jira, { site: null });
  assert.match(await error(await post("/api/settings/jira", { url: "https://acme.atlassian.net", token: "t" })), /Jira Cloud needs the email/);
  assert.match(await error(await post("/api/settings/jira", { url: "https://acme.atlassian.net", user: "tobi@acme.com", token: "" })), /API token/);
  assert.match(await error(await post("/api/settings/jira", { url: "http://localhost:8080", token: "t" })), /Jira did not accept the connection: gespann reaches Jira over https only/);
  assert.equal(j.calls.length, 0, "nothing invalid reaches a Jira");

  const ok = await post("/api/settings/jira", { url: "https://acme.atlassian.net/browse/ENG-1", user: " tobi@acme.com ", token: " ATATT3xFfGF0abc " });
  assert.equal(ok.status, 200);
  assert.deepEqual((await settings()).jira, { site: { url: "https://acme.atlassian.net", title: "Acme Jira", deployment: "Cloud", user: "Tobi" } });
  const stored = db.jira(u.id);
  assert.equal(stored?.jira_url, "https://acme.atlassian.net");
  assert.equal(stored?.jira_user, "tobi@acme.com");
  assert.ok(stored?.jira_token && !stored.jira_token.includes("ATATT3xFfGF0abc"), "never in the clear");
  assert.equal(openKey("s3cret", stored?.jira_token ?? ""), "ATATT3xFfGF0abc");

  j.failWith(401, "");
  const refused = await post("/api/settings/jira", { url: "https://acme.atlassian.net", user: "tobi@acme.com", token: "wrong" });
  assert.equal(refused.status, 400);
  assert.match(await error(refused), /Jira did not accept the connection: Jira 401: user or token wrong/);
  assert.equal(openKey("s3cret", db.jira(u.id)?.jira_token ?? ""), "ATATT3xFfGF0abc", "a refused token does not replace the working one");

  // A self-hosted Jira with username and password: the password stays as typed.
  const dc = fakeJira("https://jira.acme.com", {}, "Server");
  const dcServer = createApp({ config, db, github: () => ({}) as Github, githubReady: () => false, fetch: dc.fetchImpl, lookup: PUBLIC });
  const pw = await dcServer.request("/api/settings/jira", { method: "POST", headers, body: JSON.stringify({ url: "https://jira.acme.com", user: "tobi", token: " correct horse " }) });
  assert.equal(pw.status, 200);
  assert.equal(dc.calls[0]?.auth, `Basic ${Buffer.from("tobi: correct horse ").toString("base64")}`);
  assert.equal(openKey("s3cret", db.jira(u.id)?.jira_token ?? ""), " correct horse ");

  assert.equal((await post("/api/settings/jira/disconnect", {})).status, 200);
  assert.deepEqual((await settings()).jira, { site: null });
  assert.equal(db.jira(u.id)?.jira_token, null);
});

test("a goal from a self-hosted Jira over http keeps its link on the run and in the PR comment", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gespann-jira-")));
  writeFileSync(join(dir, "verify.yml"), "");
  const c = { root: dir, recipeFile: join(dir, "verify.yml"), pr: "7", head: "a".repeat(40), base: "b".repeat(40), run: "0123456789ab", work: join(dir, "work"), out: join(dir, "out") };
  const r = parseRecipe('version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: $TEST_COPY_URL\n');
  assert.ok((await prepare(c, r)).ok);
  mkdirSync(c.out, { recursive: true });
  writeFileSync(join(c.work, "issues.json"), JSON.stringify([{ ref: "FIX-42", url: "http://jira.internal:8080/browse/FIX-42" }, { ref: "X-1", url: "javascript:alert(1)" }]));
  writeFileSync(join(c.out, "a.png"), readFileSync(new URL("fixtures/screenshot.png", import.meta.url)));
  const goal = (issue: string) => ({ issue, goal: "it works", observed: "it works", result: "met", proof: ["a.png"] });
  const check = { expect: "Export works", observed: "CSV downloaded", result: "pass", proof: ["a.png"] };
  writeFileSync(join(c.out, "verdict.json"), JSON.stringify({ verdict: "PASS", summary: "s", checks: [check], goals: [goal("FIX-42"), goal("X-1")], proof: ["a.png"] }));
  const f = await finish(c, r, 1000);
  assert.deepEqual(f.judged.verdict?.goals?.map((g) => g.url), ["http://jira.internal:8080/browse/FIX-42", undefined], "http and https links only");
  const body = renderComment({ outcome: f.outcome, judged: f.judged, files: ["a.png"], fileUrl: (x) => `https://x/${x}`, runUrl: "u", baseUrl: "https://x", head: "abcdef1", baseRef: "main" });
  assert.match(body, /> \[FIX-42\]\(http:\/\/jira\.internal:8080\/browse\/FIX-42\): it works \|/);
});

test("Jira requires an exact tracker link or project allow rule, and Confluence requires a verified space", async () => {
  const j = fakeJira(CLOUD.url, {
    "ENG-12": { summary: "Linked", description: "https://acme.atlassian.net/wiki/spaces/ENG/pages/111/Spec" },
    "OPS-5": { summary: "Other repo", description: "Private" },
  }, "Cloud", {
    links: {
      "ENG-12": [{ object: { url: "https://github.com/acme/shop/pull/4" } }],
      "OPS-5": [{ object: { url: "https://github.com/acme/shop/pull/40" } }],
    },
    pages: { 111: { title: "Private space", storage: "<p>Private</p>" } },
  });
  const unread: string[] = [];
  const got = await scopedJiraIssues(CLOUD, pull({ body: "Fixes OPS-5" }), { fetchImpl: j.fetchImpl, lookup: PUBLIC }, {
    githubPaths: ["/acme/shop", "/acme/shop/pull/4"], spaces: ["OTHER"], unread,
  });
  assert.deepEqual(got.map((i) => [i.ref, i.pages]), [["ENG-12", undefined]]);
  assert.ok(!j.calls.some((c) => c.url.includes("issue/OPS-5?") || c.url.includes("body-format")));
  assert.match(unread.join(" "), /OPS-5 not read/);
  assert.match(unread.join(" "), /Confluence page 111 not read/);
});

test("upgrading a connected Jira project preserves projects used in recent runs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-jira-upgrade-"));
  const config = loadConfig({ DATA_DIR: dir, SESSION_SECRET: "upgrade-secret" });
  const path = join(dir, "upgrade.sqlite");
  const old = new Db(path);
  const u = old.upsertUser({ github_id: 1, login: "owner", name: null, avatar: null });
  const repo = { role: "manage" as const, repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: false, default_branch: "main" };
  old.setRepos(u.id, [repo]);
  old.createSession("s".repeat(64), u.id);
  old.setJira(u.id, { ...CLOUD, token: sealKey(config.sessionSecret, CLOUD.token), site: "{}" });
  const p = old.createProject({ owner_id: u.id, ...repo, repo: repo.full_name });
  const current = pull({ body: "Fixes ENG-13, fixes OPS-2, fixes OLD-2, fixes FORK-2, fixes AWAY-2", base: { ...pull().base, repo: { ...pull().base.repo, id: repo.repo_id } } });
  const makeRun = (db: Db, pr: number, token = String(pr).repeat(32)) =>
    db.createRun({ project_id: p, pr, title: current.title, head: current.head.sha, base: current.base.sha, base_ref: current.base.ref, token });
  const judged = judge(JSON.stringify({
    verdict: "PASS", summary: "Export works", checks: [{ expect: "Export", observed: "CSV saved", result: "pass", proof: ["a.png"] }], proof: ["a.png"],
  }), () => true);
  const remember = (pr: number, issue: string, site = CLOUD.url, fields: Parameters<Db["updateRun"]>[1] = {}) => {
    old.updateRun(makeRun(old, pr), {
      status: "done", outcome: "PASS",
      verdict: JSON.stringify({ ...judged, verdict: { ...judged.verdict, goals: [{ issue, url: `${site}/browse/${issue}`, goal: "Export", observed: "CSV saved", result: "met", proof: ["a.png"] }] } }),
      ...fields,
    });
  };
  remember(3, "ENG-12");
  remember(5, "OLD-1", CLOUD.url, { created: new Date(Date.now() - 91 * 86_400_000).toISOString() });
  remember(6, "FORK-1", CLOUD.url, { fork: 1 });
  remember(7, "AWAY-1", "https://other.atlassian.net");
  old.sql.exec(`alter table projects drop column tracker_policy; alter table projects drop column jira_legacy_scope;
    alter table runs drop column tracker_context; alter table runs drop column tracker_notice`);
  old.sql.close();

  const db = new Db(path);
  t.after(() => {
    db.sql.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const run = makeRun(db, current.number);
  const comments: string[] = [];
  const gh = {
    pull: async () => current, linkedIssues: async () => [],
    updateCheck: async () => {},
    comment: async (_i: number, _r: string, _pr: number, body: string) => { comments.push(body); return 77; },
  } as unknown as Github;
  const jira = fakeJira(CLOUD.url, {
    "ENG-12": { summary: "Export orders", description: "Export to CSV" },
    "ENG-13": { summary: "New goal" },
    "OPS-2": { summary: "Ops goal" },
    "OLD-2": { summary: "Old project goal" },
    "FORK-2": { summary: "Fork project goal" },
    "AWAY-2": { summary: "Other site project goal" },
  });
  const server = createApp({ config, db, github: () => gh, githubReady: () => true, fetch: jira.fetchImpl, lookup: PUBLIC });
  const headers = { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1", "Content-Type": "application/json" };
  const internal = { Authorization: `Bearer ${internalToken(config.sessionSecret)}`, "Content-Type": "application/json" };
  const project = async () => (await server.request(`/api/projects/${p}`, { headers })).json();
  const ctx = async (id: number) => (await server.request(`/internal/runs/${id}/context`, { headers: internal })).json();
  const detail = async (id: number) => (await server.request(`/api/runs/${id}`, { headers })).json();
  const setting = /Setup.+Tracker access.+Jira project keys/;

  const issueKeys = (result: { issues: LinkedIssue[] }) => result.issues.map((issue) => issue.ref);
  const upgraded = await ctx(run);
  assert.deepEqual(issueKeys(upgraded), ["ENG-12", "ENG-13"]);
  for (const ref of ["OPS-2", "OLD-2", "FORK-2", "AWAY-2"]) {
    assert.ok(upgraded.unread.includes(`${ref} not read`));
  }
  const { trackerPolicy, trackerNotice } = await project();
  assert.deepEqual(trackerPolicy.jiraProjects, ["ENG"]);
  assert.equal(trackerNotice, null);
  db.setJira(u.id, { ...CLOUD, url: "https://other.atlassian.net", token: sealKey(config.sessionSecret, CLOUD.token), site: "{}" });
  assert.deepEqual((await project()).trackerPolicy.jiraProjects, []);
  db.setJira(u.id, { ...CLOUD, token: sealKey(config.sessionSecret, CLOUD.token), site: "{}" });
  assert.ok(!jira.calls.some((c) => /issue\/(OPS|OLD|FORK|AWAY)-2\?fields=/.test(c.url)));
  assert.match((await detail(run)).tracker_notice ?? "", setting);
  db.updateRun(run, { status: "done", outcome: "PASS", check_run_id: 31, verdict: JSON.stringify(judged) });
  assert.equal((await server.request(`/internal/runs/${run}/report`, { method: "POST", headers: internal, body: "{}" })).status, 200);
  assert.match(comments[0] ?? "", setting);

  assert.equal((await server.request(`/api/projects/${p}/tracker-policy`, {
    method: "POST", headers,
    body: JSON.stringify({ ...trackerPolicy, linearTeams: ["WEB"] }),
  })).status, 200);
  assert.equal((await project()).trackerNotice, null);
  assert.equal(db.project(p)?.jira_legacy_scope, null);
  const rerun = makeRun(db, current.number, "f".repeat(32));
  assert.deepEqual(issueKeys(await ctx(rerun)), ["ENG-12", "ENG-13"]);
  assert.match((await detail(rerun)).tracker_notice ?? "", setting);
});
