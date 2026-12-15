import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildArgs, CONTAINER, createArgs, DEFAULT_PORT, type Docker, IMAGE, liteCommand, liteOptions, startedText } from "../src/lite.ts";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { Github } from "../src/server/github.ts";
import { internalToken } from "../src/server/internal.ts";
import { refusal } from "../src/server/jobs.ts";
import { seal } from "../src/server/openrouter.ts";
import { repairPrompt, setupPrompt } from "../src/verify/prompt.ts";

const SECRET = "lite-test-secret";
const AUTH = { Authorization: `Bearer ${internalToken(SECRET)}` };

function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A repository with main and a branch `feature` one commit ahead, checked out. */
function repo(root: string, name = "shop"): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "--initial-branch=main");
  writeFileSync(join(dir, "README.md"), "shop\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "start");
  git(dir, "checkout", "--quiet", "-b", "feature");
  writeFileSync(join(dir, "pay.ts"), "export const pay = 1;\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "pay");
  return dir;
}

function setup(env: NodeJS.ProcessEnv = {}, net: { fetch?: typeof fetch; lookup?: (host: string) => Promise<string[]> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "gespann-lite-"));
  const dataDir = mkdtempSync(join(tmpdir(), "gespann-lite-data-"));
  const config = loadConfig({ LITE: "1", LITE_ROOT: root, DATA_DIR: dataDir, SESSION_SECRET: SECRET, BASE_URL: "http://localhost:3737", CODEX_BASE_URL: "https://llm.example.com/v1", ...env });
  const db = new Db(":memory:");
  const server = createApp({
    config,
    db,
    github: () => {
      throw new Error("lite makes no GitHub call");
    },
    githubReady: () => false,
    ...net,
  });
  let n = 0;
  const rpc = async (method: string, params?: unknown, headers: Record<string, string> = {}) => {
    const res = await server.request("/mcp", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, ...(params === undefined ? {} : { params }) }) });
    return { status: res.status, body: (await res.json()) as { result?: any; error?: { message: string } } };
  };
  const call = async (name: string, args: Record<string, unknown>) => (await rpc("tools/call", { name, arguments: args })).body.result as { isError?: boolean; content: { text: string }[]; structuredContent?: any };
  const internal = async (method: string, path: string, body?: unknown) => {
    const res = await server.request(path, { method, headers: { ...AUTH, Host: "127.0.0.1:3000", "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { root, dataDir, config, db, server, rpc, call, internal };
}

test("lite config: LITE=1 allows an http BASE_URL in production; LITE_ROOT and CODEX_BASE_URL are read", () => {
  const env = { NODE_ENV: "production", SESSION_SECRET: "x".repeat(64), BASE_URL: "http://localhost:3737" };
  assert.throws(() => loadConfig(env), /https BASE_URL/);
  const c = loadConfig({ ...env, LITE: "1", LITE_ROOT: "/Users/me/", CODEX_BASE_URL: "https://llm.example.com/v1" });
  assert.equal(c.lite, true);
  assert.equal(c.liteRoot, "/Users/me");
  assert.equal(c.codexEndpoint, true);
  assert.equal(loadConfig({ ...env, LITE: "1" }).liteRoot, "/", "default root");
  assert.equal(loadConfig({ ...env, LITE: "1" }).codexEndpoint, false);
  assert.equal(loadConfig({ SESSION_SECRET: SECRET, CODEX_BASE_URL: "https://llm.example.com/v1" }).codexEndpoint, false, "lite only: hosted runs stay on the owner's sign-in");
  assert.throws(() => loadConfig({ ...env, LITE: "1", SESSION_SECRET: "short" }), /SESSION_SECRET/, "the secret is still required");
  assert.throws(() => loadConfig({ ...env, LITE: "1", LITE_ROOT: "repos" }), /absolute/);
});

test("lite auth: every web and MCP request is the local user, without sign-in or token; other hosts are refused", async () => {
  const { db, server, rpc } = setup();
  const me = (await (await server.request("/api/me")).json()) as Record<string, unknown>;
  assert.deepEqual(me.user, { login: "local", avatar: null });
  assert.equal(me.lite, true);
  assert.equal(me.githubReady, false);
  assert.equal((db.sql.prepare("select count(*) n from users").get() as { n: number }).n, 1, "created once at start");
  assert.equal((await server.request("/api/projects")).status, 200, "no cookie needed");
  assert.equal((await server.request("/api/settings/codex/model", { method: "POST", body: "{}" })).status, 403, "the CSRF header is still required");
  const settings = (await (await server.request("/api/settings")).json()) as { codex: { state: string; account: string; endpoint: boolean } };
  assert.deepEqual([settings.codex.state, settings.codex.account, settings.codex.endpoint], ["connected", "own endpoint", true]);

  const tools = (await rpc("tools/list")).body.result.tools.map((t: { name: string }) => t.name);
  assert.ok(tools.includes("verify"));
  for (const github of ["setup_status", "list_repos", "add_project", "connect_tester", "prepare_project", "start_pr_testing"]) assert.ok(!tools.includes(github), `${github} needs the GitHub App`);
  assert.match((await rpc("initialize", { protocolVersion: "2025-06-18" })).body.result.instructions, /call verify/);
  // The hosted skill waits for a GitHub check: lite does not offer it.
  assert.deepEqual((await rpc("resources/list")).body.result.resources, []);
  assert.deepEqual((await rpc("skills/list")).body.result.skills, []);
  assert.equal((await rpc("ping", undefined, { Origin: "https://evil.example" })).status, 403);
  // A web page that points its own name at 127.0.0.1 (DNS rebinding) gets nothing.
  assert.equal((await server.request("http://evil.example/api/me")).status, 403);
  assert.equal((await server.request("http://127.0.0.1:3737/api/me")).status, 200);
});

test("not lite: verify is not offered and the MCP endpoint still wants a token", async () => {
  const db = new Db(":memory:");
  const server = createApp({ config: loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-")), CODEX_BASE_URL: "https://llm.example.com/v1" }), db, github: () => ({}) as Github, githubReady: () => false });
  const res = await server.request("/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(res.status, 401);
  assert.equal(((await (await server.request("/api/me")).json()) as { user: unknown }).user, null);
  const u = db.upsertUser({ github_id: 5, login: "tobi", name: null, avatar: null });
  db.setRepos(u.id, []);
  const { token } = db.createToken(u.id, "x");
  const list = await server.request("/mcp", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.ok(!((await list.json()) as { result: { tools: { name: string }[] } }).result.tools.some((t) => t.name === "verify"));
});

test("MCP verify: creates the project, keeps one pr per branch, joins a live run of the same head, reports a dirty tree", async () => {
  const { root, db, call } = setup();
  const dir = repo(root);
  const head = git(dir, "rev-parse", "feature");
  const base = git(dir, "rev-parse", "main");

  const first = await call("verify", { path: dir, summary: "Add pay button\n\nThe cart shows Pay." });
  assert.ok(!first.isError, first.content[0]?.text);
  const r1 = first.structuredContent;
  assert.equal(r1.started, true);
  assert.equal(r1.branch, "feature", "the checked-out branch");
  assert.equal(r1.base, "main", "no origin: main");
  assert.equal(r1.head, head);
  assert.equal(r1.uncommitted, null);
  assert.equal(r1.project.repo, "local/shop");
  assert.equal(r1.project.source, realpathSync(dir));
  assert.match(r1.next, /get_run with run_id \d+/);
  assert.match(r1.next, /uses the committed recipe if present/);
  const run = db.run_(r1.run.run_id);
  assert.deepEqual([run?.pr, run?.branch, run?.head, run?.base, run?.base_ref, run?.title, run?.check_run_id, run?.status], [1, "feature", head, base, "main", "Add pay button", null, "queued"]);
  assert.equal(run?.summary, "Add pay button\n\nThe cart shows Pay.");
  assert.equal(db.jobOfRun(run!.id)?.kind, "run", "a run job, no separate setup job");
  const p = db.project(run!.project_id)!;
  assert.deepEqual([p.installation_id, p.repo_id, p.default_branch, p.setup], [0, 0, "main", "none"]);

  // Same head again: joins the live run.
  const again = (await call("verify", { path: join(dir, "."), branch: "feature", summary: "again" })).structuredContent;
  assert.equal(again.started, false);
  assert.equal(again.run.run_id, r1.run.run_id);
  // Same head onto another base is another merge: a new run, not the live one.
  git(dir, "branch", "release", "main");
  const otherBase = (await call("verify", { path: dir, branch: "feature", base: "release", summary: "onto release" })).structuredContent;
  assert.equal(otherBase.started, true);
  assert.notEqual(otherBase.run.run_id, r1.run.run_id);
  assert.equal(db.run_(otherBase.run.run_id)?.base_ref, "release");

  // A new commit on the branch: same pr, the older run is superseded.
  writeFileSync(join(dir, "pay.ts"), "export const pay = 2;\n");
  const dirty = (await call("verify", { path: dir, summary: "Pay v2" })).structuredContent;
  assert.match(dirty.uncommitted, /1 uncommitted or untracked file\(s\)\. They are not tested/);
  git(dir, "commit", "--quiet", "-am", "pay 2");
  const second = (await call("verify", { path: dir, summary: "Pay v2" })).structuredContent;
  assert.equal(second.started, true);
  assert.equal(second.run.pr, 1, "stable per branch");
  assert.equal(db.run_(r1.run.run_id)?.status, "cancelled", "superseded by the newer commit");

  // Another branch gets the next number; another repository with the same folder name gets a suffix.
  git(dir, "checkout", "--quiet", "-b", "other", "main");
  writeFileSync(join(dir, "x.ts"), "x\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "x");
  const other = (await call("verify", { path: dir, summary: "Other" })).structuredContent;
  assert.equal(other.run.pr, 2);
  assert.equal(other.project.project_id, r1.project.project_id);
  const twin = repo(join(root, "b"));
  assert.equal((await call("verify", { path: twin, summary: "Twin" })).structuredContent.project.repo, "local/shop-2");

  // The other read tools see lite projects too.
  const projects = (await call("list_projects", {})).structuredContent.projects;
  assert.deepEqual(projects.map((x: { repo: string }) => x.repo).sort(), ["local/shop", "local/shop-2"]);
  const got = (await call("get_run", { repo: realpathSync(dir), pr: 2 })).structuredContent;
  assert.equal(got.branch, "other");
  assert.deepEqual(got.merge_gate, { on: false });
});

test("MCP verify: refuses what it cannot test, with a message the agent can act on", async () => {
  const { root, call } = setup();
  const dir = repo(root);
  const outside = repo(mkdtempSync(join(tmpdir(), "gespann-outside-")));
  const plain = join(root, "plain");
  mkdirSync(plain);
  const err = async (args: Record<string, unknown>) => {
    const r = await call("verify", { summary: "s", ...args });
    assert.equal(r.isError, true, JSON.stringify(r));
    return r.content[0]!.text;
  };
  assert.match(await err({ path: "shop" }), /absolute path/);
  assert.match(await err({ path: join(root, "missing") }), /does not exist/);
  assert.match(await err({ path: outside }), /is outside .*gespann lite start --root/);
  assert.match(await err({ path: plain }), /is not inside a git repository/);
  assert.match(await err({ path: dir, branch: "nope" }), /no local branch "nope"/);
  assert.match(await err({ path: dir, branch: "--upload-pack=x" }), /no local branch/);
  assert.match(await err({ path: dir, base: "develop" }), /no local branch "develop" to test against/);
  assert.match(await err({ path: dir, branch: "main" }), /branch and base are both main/);
  git(dir, "checkout", "--quiet", "-b", "empty", "main");
  assert.match(await err({ path: dir }), /no commits that main lacks: commit your change/);
  git(dir, "checkout", "--quiet", "--detach", "feature");
  assert.match(await err({ path: dir }), /HEAD is detached/);
  const none = await call("verify", { path: dir, branch: "feature", summary: " " });
  assert.match(none.content[0]!.text, /summary/);
});

test("MCP verify: needs Codex (own endpoint or sign-in) and stops after 3 runs of one commit; rerun reads the branch again", async () => {
  const { root, db, call } = setup({ CODEX_BASE_URL: "" });
  const dir = repo(root);
  assert.match((await call("verify", { path: dir, summary: "s" })).content[0]!.text, /Codex is not connected/);
  db.setCodex(db.liteUser().id, { codex_state: "connected" });
  const first = (await call("verify", { path: dir, summary: "Pay" })).structuredContent;
  const id = first.run.run_id as number;

  assert.equal((await call("rerun", { run_id: id })).structuredContent.started, false, "a live run of the branch is followed, not doubled");
  db.updateRun(id, { status: "done", outcome: "FAIL" });
  const rerun = (await call("rerun", { run_id: id })).structuredContent;
  assert.equal(rerun.started, true);
  assert.equal(db.run_(rerun.run.run_id)?.summary, "Pay", "the summary carries over");
  db.updateRun(rerun.run.run_id, { status: "done", outcome: "FAIL" });
  const third = (await call("verify", { path: dir, summary: "Pay" })).structuredContent;
  db.updateRun(third.run.run_id, { status: "done", outcome: "FAIL" });
  assert.match((await call("verify", { path: dir, summary: "Pay" })).content[0]!.text, /already tested 3 times/);
  assert.match((await call("rerun", { run_id: id })).content[0]!.text, /already tested 3 times/);
  git(dir, "branch", "-m", "feature", "renamed");
  assert.match((await call("rerun", { run_id: id })).content[0]!.text, /has no branch "feature" any more/);
});

test("internal API for a lite run: no GitHub, the summary as PR text, a bundle of every branch", async () => {
  const { root, dataDir, db, call, internal } = setup();
  const dir = repo(root);
  const v = (await call("verify", { path: dir, summary: "Add pay button\n\nThe cart shows Pay." })).structuredContent;
  const run = v.run.run_id as number;
  const p = v.project.project_id as number;
  const job = db.jobOfRun(run)!.id;

  assert.deepEqual((await internal("GET", `/internal/runs/${run}/pull`)).body, { pull: null });
  assert.deepEqual((await internal("POST", `/internal/runs/${run}/skip-closed`)).body, { skipped: false });
  assert.deepEqual((await internal("POST", `/internal/runs/${run}/ci-decision`, { jobId: job, protocol: 2 })).body, { kind: "go" });
  assert.deepEqual((await internal("POST", `/internal/runs/${run}/check`, { title: "t", summary: "s" })).body, {});
  assert.deepEqual((await internal("GET", `/internal/runs/${run}/context`)).body, { prText: "# Add pay button\n\nAdd pay button\n\nThe cart shows Pay.\n", issues: [], issuesMd: "", references: [], unread: null, accessFormat: 2 });
  assert.deepEqual((await internal("POST", `/internal/runs/${run}/report`, { jobId: job, judged: null, files: [] })).body, {});
  assert.equal((await internal("POST", `/internal/projects/${p}/git-token`)).status, 409);
  assert.deepEqual((await internal("POST", `/internal/jobs/${job}/admit`)).body, { refused: null });
  // A server module's admit learns the repository is private without asking GitHub.
  let asked: { private: boolean } | undefined;
  const gone = () => {
    throw new Error("lite makes no GitHub call");
  };
  await refusal({ db, github: gone, module: { name: "m", admit: (j) => ((asked = j), null) } }, { id: job, kind: "run" }, db.project(p)!);
  assert.equal(asked?.private, true);

  const b = await internal("POST", `/internal/projects/${p}/bundle`);
  assert.equal(b.status, 200);
  assert.equal(b.body.file, join(dataDir, "projects", String(p), "source.bundle"));
  // The orchestrator's fetch: every branch arrives under refs/remotes/origin/.
  const box = mkdtempSync(join(tmpdir(), "gespann-box-"));
  git(box, "init", "--quiet");
  git(box, "fetch", "--quiet", b.body.file, "+refs/heads/*:refs/remotes/origin/*");
  assert.equal(git(box, "rev-parse", "refs/remotes/origin/feature"), v.head);
  assert.equal(git(box, "rev-parse", "refs/remotes/origin/main"), git(dir, "rev-parse", "main"));

  assert.equal((await internal("POST", `/internal/projects/999/bundle`)).status, 404);
  const gh = db.createProject({ owner_id: db.liteUser().id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  assert.equal((await internal("POST", `/internal/projects/${gh}/bundle`)).status, 409, "GitHub projects clone instead");
  db.updateProject(p, { source: join(root, "gone") });
  const failed = await internal("POST", `/internal/projects/${p}/bundle`);
  assert.equal(failed.status, 502);
  assert.match(failed.body.error, /no longer exists on this machine/);
});

test("lite web API: a local project's run is rerun from the branch; GitHub-only actions answer 409", async () => {
  const { root, server, call } = setup();
  const dir = repo(root);
  const v = (await call("verify", { path: dir, summary: "Pay" })).structuredContent;
  const post = (path: string, body: unknown = {}) => server.request(`/api${path}`, { method: "POST", headers: { "Content-Type": "application/json", "x-gespann": "1" }, body: JSON.stringify(body) });
  const p = v.project.project_id;
  assert.equal((await post(`/projects/${p}/runs`, { pr: 1 })).status, 409);
  assert.equal((await post(`/projects/${p}/gate`, { gate: true })).status, 409);
  assert.equal((await server.request(`/api/projects/${p}/repo-branches`)).status, 409, "target branches are a pull request setting");
  assert.equal((await post(`/projects/${p}/branches`, { branches: ["main"] })).status, 409);
  const detail = (await (await server.request(`/api/projects/${p}`)).json()) as { source: string; codex: string; runs: { branch: string }[] };
  assert.equal(detail.source, realpathSync(dir));
  assert.equal(detail.codex, "connected");
  assert.equal(detail.runs[0]?.branch, "feature");
  const rerun = await post(`/runs/${v.run.run_id}/rerun`);
  assert.equal(rerun.status, 200);
  assert.equal(((await rerun.json()) as { runId: number }).runId, v.run.run_id, "joins the live run of the same head");
  const run = (await (await server.request(`/api/runs/${v.run.run_id}`)).json()) as { project: { source: string } };
  assert.equal(run.project.source, realpathSync(dir));
});

test("launcher: options and docker arguments; secrets go by name only", () => {
  const o = liteOptions({}, "/work", "/Users/me");
  assert.deepEqual(o, {
    source: "https://github.com/tobiasosDev/gespann-core.git#main",
    port: 3737,
    root: "/Users/me",
    sandboxes: "/Users/me/.gespann-lite/sandboxes",
    build: false,
  });
  assert.deepEqual(
    liteOptions({ port: "4000", root: "code/", sandboxes: "sbx/", source: ".", build: true }, "/work", "/Users/me"),
    { source: "/work", port: 4000, root: "/work/code", sandboxes: "/work/sbx", build: true },
  );
  assert.throws(() => liteOptions({ port: "0" }, "/w", "/h"), /--port/);
  assert.throws(() => liteOptions({ port: "65535" }, "/w", "/h"), /--port/);
  assert.throws(() => liteOptions({ port: "80a" }, "/w", "/h"), /--port/);
  assert.throws(() => liteOptions({ root: "/" }, "/w", "/h"), /--root \//);
  assert.throws(() => liteOptions({ root: "/data/repos" }, "/w", "/h"), /overlaps \/data/);
  assert.throws(() => liteOptions({ root: "/var" }, "/w", "/h"), /overlaps \/var\/run/);
  assert.throws(() => liteOptions({ root: "/a:b" }, "/w", "/h"), /cannot mount/);
  assert.throws(() => liteOptions({ sandboxes: "/" }, "/w", "/h"), /--sandboxes \//);
  assert.throws(() => liteOptions({ sandboxes: "/data/sbx" }, "/w", "/h"), /overlaps \/data/);
  assert.throws(() => liteOptions({ sandboxes: "/var" }, "/w", "/h"), /overlaps \/var\/run/);
  assert.throws(() => liteOptions({ sandboxes: "/a:b" }, "/w", "/h"), /cannot mount/);
  assert.throws(() => liteOptions({ sandboxes: "/a,b" }, "/w", "/h"), /cannot mount/);
  assert.throws(() => liteOptions({ root: "/Users/me", sandboxes: "/Users/me" }, "/w", "/h"), /overlaps --root/);
  assert.throws(() => liteOptions({ root: "/Users/me/code", sandboxes: "/Users/me" }, "/w", "/h"), /overlaps --root/);

  assert.deepEqual(buildArgs("https://github.com/x/y.git#main", "gespann-lite", "lite/Dockerfile"), ["build", "-t", "gespann-lite", "-f", "lite/Dockerfile", "https://github.com/x/y.git#main"]);
  assert.deepEqual(buildArgs("/src/core", "gespann-lite", "lite/Dockerfile"), ["build", "-t", "gespann-lite", "-f", "/src/core/lite/Dockerfile", "/src/core"]);

  const env = { CODEX_BASE_URL: "https://llm.example.com/v1", CODEX_API_KEY: "sk-secret", CODEX_MODEL: " ", HOME: "/h" };
  const args = createArgs({ port: 4000, root: "/Users/me", sandboxes: "/Users/me/.gespann-lite/sandboxes" }, IMAGE, "start-id", env);
  assert.deepEqual(args, [
    "create", "--name", "gespann-lite-next", "--network", "host",
    "-v", "gespann-lite-data:/data", "-v", "/var/run/docker.sock:/var/run/docker.sock",
    "-v", "/Users/me:/Users/me:ro", "-v", "/Users/me/.gespann-lite/sandboxes:/Users/me/.gespann-lite/sandboxes",
    "-e", "BIND_HOST=127.0.0.1", "-e", "PORT=4000", "-e", "BASE_URL=http://localhost:4000",
    "-e", "UI_URL=http://127.0.0.1:4000", "-e", "HEALTH_PORT=4001", "-e", "LITE_ROOT=/Users/me",
    "-e", "SANDBOX_ROOT=/Users/me/.gespann-lite/sandboxes", "-e", "LITE_START_ID=start-id",
    "-e", "CODEX_BASE_URL", "-e", "CODEX_API_KEY", "gespann-lite",
  ]);
  assert.ok(!args.includes("--privileged"));
  assert.ok(!args.includes("-p"));
  assert.ok(!args.includes("--add-host"));
  assert.ok(!args.join(" ").includes("sk-secret"), "the key never appears on the command line");
  assert.ok(!createArgs({ port: 1, root: "/r", sandboxes: "/s" }, IMAGE, "start-id", {}).includes("CODEX_BASE_URL"));
  for (const [name, value] of [["MODEL_RELAY_PORT", "3741"], ["MODEL_RELAY_URL", "https://relay.example"]] as const) {
    const enabled = createArgs({ port: 1, root: "/r", sandboxes: "/s" }, IMAGE, "start-id", { [name]: value });
    assert.deepEqual(enabled.slice(-3), ["-e", name, IMAGE], "the operator can turn the model relay on");
  }
  const text = startedText(4000, "/Users/me", {});
  assert.match(text, /claude mcp add --transport http gespann http:\/\/localhost:4000\/mcp/);
  assert.match(text, /codex mcp add gespann --url http:\/\/localhost:4000\/mcp/);
  assert.match(text, /localhost:4000\/settings/);
});

function liteSource() {
  const src = mkdtempSync(join(tmpdir(), "gespann-src-"));
  mkdirSync(join(src, "lite"));
  writeFileSync(join(src, "lite", "Dockerfile"), "FROM scratch\n");
  return src;
}

function liteSandboxes() {
  return join(mkdtempSync(join(tmpdir(), "gespann-sbx-")), "sandboxes");
}

test("launcher: build one image, create the sandboxes folder, and replace the old container only after readiness", async () => {
  const calls: string[][] = [];
  let builds = 0;
  let probes = 0;
  const sandboxes = liteSandboxes();
  assert.equal(existsSync(sandboxes), false);
  const fake: Docker = (args) => {
    calls.push(args);
    if (args[0] === "image") {
      if (builds < 1) return { status: 1, stdout: "" };
      return { status: 0, stdout: `sha256:${args.at(-1)}` };
    }
    if (args[0] === "build") builds++;
    if (args[0] === "container") return { status: 0, stdout: `old ${CONTAINER} running` };
    if (args[0] === "create") {
      assert.equal(existsSync(sandboxes), true, "sandboxes folder exists on the host before docker create");
      return { status: 0, stdout: "next" };
    }
    if (args[0] === "inspect") return { status: 0, stdout: ++probes === 1 ? "running starting" : "running healthy" };
    return { status: 0, stdout: "" };
  };
  const out: string[] = [];
  const pending = liteCommand("start", { source: liteSource(), root: "/Users/me", sandboxes }, (s) => out.push(s), fake, async (port, id) => {
    assert.equal(port, 3737);
    assert.ok(calls.find(([verb]) => verb === "create")?.includes(`LITE_START_ID=${id}`));
    return true;
  }, 0);
  assert.ok(!calls.some(([verb]) => verb === "rm"));
  assert.ok(!out.some((s) => s.includes("lite runs")));
  await pending;
  assert.equal(builds, 1);
  const create = calls.find(([verb]) => verb === "create");
  assert.equal(create?.at(-1), "sha256:gespann-lite");
  assert.ok(create?.includes(`SANDBOX_ROOT=${sandboxes}`));
  assert.ok(create?.includes(`${sandboxes}:${sandboxes}`));
  assert.deepEqual(calls.slice(-3).map(([verb, id]) => [verb, id]), [["rename", "old"], ["rename", "next"], ["rm", "old"]]);
  assert.match(out.at(-1)!, /claude mcp add/);
});

test("launcher: an injected lock port works while the default port is occupied", async (t) => {
  const socket = createSocket("udp4");
  t.after(() => new Promise<void>((resolve) => socket.close(resolve)));
  socket.bind(DEFAULT_PORT, "127.0.0.1");
  await once(socket, "listening").catch((err: NodeJS.ErrnoException) => {
    // Another process holding the port is enough for this regression test.
    if (err.code !== "EADDRINUSE") throw err;
  });
  const fake: Docker = () => ({ status: 0, stdout: "" });
  const out: string[] = [];
  await liteCommand("stop", {}, (message) => out.push(message), fake, undefined, 0);
  assert.deepEqual(out, [`${CONTAINER} is not running`]);
});

test("launcher: start and stop cannot mutate a live replacement", async () => {
  const socket = createSocket("udp4");
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise<void>((resolve) => socket.close(resolve));
  const fake: Docker = (args) => ({
    status: 0,
    stdout: args[0] === "image" ? `sha256:${args.at(-1)}`
      : args[0] === "create" ? "next"
      : args[0] === "inspect" ? "running healthy" : "",
  });
  let enter!: () => void;
  let finish!: (ready: boolean) => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const ready = new Promise<boolean>((resolve) => { finish = resolve; });
  const flags = { source: liteSource(), root: "/Users/me", sandboxes: liteSandboxes() };
  const say = () => undefined;
  const start = liteCommand("start", flags, say, fake, () => {
    enter();
    return ready;
  }, port);
  await Promise.race([entered, start]);
  try {
    const unexpected: Docker = () => assert.fail("a second launcher must not reach Docker");
    await assert.rejects(async () => liteCommand("start", flags, say, unexpected, undefined, port), /another Lite command/);
    await assert.rejects(async () => liteCommand("stop", {}, say, unexpected, undefined, port), /another Lite command/);
  } finally {
    finish(true);
    await start;
  }
  await liteCommand("stop", {}, say, fake, undefined, port);
});

test("launcher: prints Docker's start error or service logs and restores the old container", async () => {
  for (const error of ["address already in use", "orchestrator: database failed"]) {
    const calls: string[][] = [];
    let created = false;
    const fake: Docker = (args) => {
      calls.push(args);
      if (args[0] === "image") return { status: 0, stdout: `sha256:${IMAGE}` };
      if (args[0] === "container") return {
        status: 0,
        stdout: created ? `old ${CONTAINER} exited\nnext ${CONTAINER}-next exited old:true` : `old ${CONTAINER} running`,
      };
      if (args[0] === "create") {
        created = true;
        return { status: 0, stdout: "next" };
      }
      if (args[0] === "start" && args[1] === "next" && error.startsWith("address")) return { status: 1, stdout: "", stderr: error };
      if (args[0] === "inspect") return { status: 0, stdout: "exited" };
      if (args[0] === "logs") return { status: 0, stdout: "", stderr: error };
      return { status: 0, stdout: "" };
    };
    const out: string[] = [];
    await assert.rejects(async () => liteCommand("start", { source: liteSource(), root: "/Users/me", sandboxes: liteSandboxes() }, (s) => out.push(s), fake, undefined, 0), new RegExp(error));
    assert.deepEqual(calls.slice(-2), [["start", "old"], ["rm", "next"]]);
    assert.ok(!out.some((s) => s.includes("lite runs")));
  }
});

const oldId = "a".repeat(64);
const pendingId = "b".repeat(64);
const backup = `${CONTAINER}-previous-${oldId.slice(0, 12)}`;
const candidateName = `${CONTAINER}-next`;

for (const { phase, current, pending, previous, restore, legacy } of [
  { phase: "candidate created", current: "running", pending: "created" },
  { phase: "old stopped", current: "exited", pending: "created", restore: true },
  { phase: "candidate started", current: "exited", pending: "running", restore: true },
  { phase: "restart policy enabled", current: "exited", pending: "restarting", restore: true },
  { phase: "old renamed", pending: "running", previous: true, restore: true },
  { phase: "old launcher renamed the previous container", pending: "running", previous: true, restore: true, legacy: true },
  { phase: "rollback stopped the candidate", pending: "exited", previous: true, restore: true },
  { phase: "rollback renamed the old container back", current: "exited", pending: "exited", restore: true },
  { phase: "rollback restarted the old container", current: "running", pending: "exited" },
  { phase: "candidate promoted", current: "running", previous: true },
  { phase: "cold start interrupted", pending: "running" },
  { phase: "previously stopped", current: "exited", pending: "running" },
]) {
  test(`launcher: recovers after ${phase}`, async () => {
    const calls: string[][] = [];
    const old = new Map<string, { id: string; state: string; previous?: string }>();
    if (current) old.set(CONTAINER, { id: previous ? pendingId : oldId, state: current });
    if (previous) old.set(backup, { id: oldId, state: "exited" });
    if (pending) old.set(candidateName, {
      id: pendingId,
      state: pending,
      previous: legacy ? undefined : phase === "cold start interrupted" ? "none" : `${oldId}:${phase !== "previously stopped"}`,
    });

    const fake: Docker = (args) => {
      calls.push(args);
      const [verb, id, target] = args;
      const container = [...old].find(([, c]) => c.id === (verb === "rm" ? args.at(-1) : id));
      if (verb === "container" && id === "ls") return {
        status: 0,
        stdout: [...old].map(([name, c]) => `${c.id} ${name} ${c.state} ${c.previous ?? ""}`).join("\n"),
      };
      if (verb === "image") return { status: 0, stdout: `sha256:${args.at(-1)}` };
      if (verb === "create") {
        assert.ok(!old.has(candidateName), "the abandoned candidate was removed before creating another");
        old.set(candidateName, { id: "fresh", state: "created" });
        return { status: 0, stdout: "fresh" };
      }
      if (verb === "inspect") return { status: 0, stdout: "running healthy" };
      if (container) {
        const [name, c] = container;
        if (verb === "stop") c.state = "exited";
        if (verb === "start") {
          assert.ok([...old.values()].every((other) => other === c || !["running", "restarting"].includes(other.state)));
          c.state = "running";
        }
        if (verb === "rename") {
          assert.ok(!old.has(target!));
          old.delete(name);
          old.set(target!, c);
        }
        if (verb === "rm") old.delete(name);
      }
      return { status: 0, stdout: "" };
    };

    await liteCommand("start", { source: liteSource(), root: "/Users/me", sandboxes: liteSandboxes() }, () => undefined, fake, async () => true, 0);
    const recovery = calls.slice(0, calls.findIndex(([verb]) => verb === "create"));
    assert.equal(recovery.some(([verb, id]) => verb === "start" && id === oldId), !!restore);
    if (previous && !pending) assert.ok(recovery.some(([verb, id]) => verb === "rm" && id === oldId));
    assert.deepEqual([...old].map(([name, c]) => [name, c.id, c.state]), [[CONTAINER, "fresh", "running"]]);
  });
}

test("launcher: source validation and stop keeps the data", async () => {
  let have = false;
  const calls: string[][] = [];
  const fake: Docker = (args) => {
    calls.push(args);
    return {
      status: 0,
      stdout: args[0] === "container" && have ? `${pendingId} ${candidateName} running\n${oldId} ${backup} exited` : "",
    };
  };
  const out: string[] = [];
  await assert.rejects(async () => liteCommand("start", { source: join(liteSource(), "nope"), root: "/Users/me", sandboxes: liteSandboxes() }, () => undefined, fake, undefined, 0), /no lite\/Dockerfile/);
  await liteCommand("stop", {}, (s) => out.push(s), fake, undefined, 0);
  assert.match(out.at(-1)!, new RegExp(`${CONTAINER} is not running`));
  have = true;
  await liteCommand("status", {}, (s) => out.push(s), fake);
  assert.match(out.at(-1)!, /unfinished start; run gespann lite start to recover/);
  await liteCommand("stop", {}, (s) => out.push(s), fake, undefined, 0);
  assert.deepEqual(calls.slice(-2), [["rm", "-f", pendingId], ["rm", "-f", oldId]]);
  assert.match(out.at(-1)!, /volume gespann-lite-data\) and the sandboxes stay/);
  assert.throws(() => liteCommand("restart", {}, () => undefined, fake), /usage: gespann lite/);
});

test("MCP verify accepts Git branches and bases with non-ASCII names", async () => {
  const { root, call } = setup();
  const dir = repo(root);
  git(dir, "branch", "-m", "docs/échantillon");
  git(dir, "branch", "sortie/été", "main");
  const result = await call("verify", { path: dir, base: "sortie/été", summary: "Pay button" });
  assert.ok(!result.isError, result.content[0]?.text);
  assert.equal(result.structuredContent.branch, "docs/échantillon");
  assert.equal(result.structuredContent.base, "sortie/été");
  const invalid = await call("verify", { path: dir, branch: "--help", summary: "Pay button" });
  assert.match(invalid.content[0]!.text, /has no local branch/);
});

test("MCP verify preserves Git branch and base names with Unicode whitespace", async () => {
  const { root, call } = setup();
  const dir = repo(root);
  const branch = "feature\u00a0";
  const base = "\u00a0";
  const head = git(dir, "rev-parse", "feature");
  const baseSha = git(dir, "rev-parse", "main");
  git(dir, "branch", "-m", branch);
  git(dir, "branch", "feature", "main");
  git(dir, "branch", base, "main");
  git(dir, "branch", "-f", "main", head);
  git(dir, "update-ref", "refs/remotes/origin/\u00a0", baseSha);
  git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/\u00a0");

  for (const refs of [{}, { branch, base }]) {
    const result = await call("verify", { path: dir, ...refs, summary: "Pay button" });
    assert.ok(!result.isError, result.content[0]?.text);
    assert.equal(result.structuredContent.branch, branch);
    assert.equal(result.structuredContent.base, base);
    assert.equal(result.structuredContent.head, head);
  }
  const invalid = await call("verify", { path: dir, branch: " feature", summary: "Pay button" });
  assert.match(invalid.content[0]!.text, /has no local branch/);
});

test("lite readiness needs a current orchestrator heartbeat and a provider", async () => {
  const { db, server } = setup();
  const ready = async () => (await server.request("/readyz")).status;
  const beat = (at: number, parallel: number | null) => db.setSetting("orchestrator", JSON.stringify({ instance: "id", beat: at, parallel }));
  assert.equal((await server.request("/healthz")).status, 200);
  assert.equal(await ready(), 503);
  beat(Date.now() - 5_000, 1);
  assert.equal(await ready(), 503, "a recent heartbeat from the previous container does not count");
  beat(Date.now(), null);
  assert.equal(await ready(), 503, "jobs have nowhere to run");
  beat(Date.now(), 1);
  assert.equal(await ready(), 200);
});

test("lite verify explains Git metadata outside the mount, including an inaccessible gitdir", async () => {
  const { root, call } = setup();
  const parent = mkdtempSync(join(tmpdir(), "gespann-worktree-origin-"));
  const worktree = join(root, "work");
  git(repo(parent), "worktree", "add", "-b", "linked", worktree, "feature");
  const verify = () => call("verify", { path: worktree, summary: "Pay" });
  assert.match((await verify()).content[0]!.text, /Git metadata outside .*--root/);
  // In the container, the absolute pointer exists but its target is absent.
  writeFileSync(join(worktree, ".git"), `gitdir: ${parent}/missing/.git/worktrees/work\n`);
  assert.match((await verify()).content[0]!.text, /Git metadata outside .*--root/);
});

test("the Lite image ships the bundled runner and every setup and repair documentation reference", () => {
  const root = join(import.meta.dirname, "..");
  const input = { repo: "o/r", repoDir: "/repo", projectDir: "/gespann/project", criteria: "" };
  const prompts = [
    setupPrompt(input),
    setupPrompt({ ...input, platform: "macos" }),
    repairPrompt({ ...input, gaps: [] }),
    repairPrompt({ ...input, dataDir: "/gespann/data", gaps: [{ gap: "data", expect: "item", observed: "absent", fix: "seed item" }] }),
  ];
  for (const prompt of prompts) {
    // Project and run files belong to the job. Only runner-owned docs come from the image.
    const references = [...prompt.matchAll(/`([^`\n]+\/docs\/[\w./-]+\.md)`|(\/[^\s`]+\/docs\/[\w./-]+\.md)\b/g)].map(([, quoted, bare]) => (quoted ?? bare)!);
    assert.ok(references.length > 0, "prompt must point to the recipe reference");
    for (const path of references) {
      assert.ok(path.startsWith(join(root, "docs") + "/"), `Reference must resolve relative to the installed runner: ${path}`);
      assert.ok(readFileSync(path, "utf8").trim(), `Missing or empty runner documentation: ${path}`);
    }
  }

  const dockerfile = readFileSync(join(root, "lite/Dockerfile"), "utf8");
  const dockerignore = readFileSync(join(root, "lite/Dockerfile.dockerignore"), "utf8");
  assert.match(dockerfile, /^COPY docs \.\/docs$/m, "Lite image must include the docs");
  assert.match(dockerfile, /\/usr\/local\/bin\/gespann-lite-runner/, "Lite image must ship the bundled runner");
  assert.match(dockerignore, /^!docs$/m, "Lite build context must include the docs");
  assert.match(dockerignore, /^!lite\/sandbox\/toolchain$/m, "Lite build context must include the sandbox toolchain");
  assert.match(dockerignore, /^!lite\/sandbox\/codex-config\.toml$/m, "Lite build context must include Codex config");
});

test("a lite run reads the Jira issues its branch and summary name, with the Jira from Settings and no project list", async () => {
  const site = "https://jira.acme.com/jira";
  const calls: string[] = [];
  let down = false;
  const issues: Record<string, { id: string; summary: string; description: string }> = {
    "RAP-12": { id: "12", summary: "Pay button", description: "The cart shows a Pay button." },
    "OPS-3": { id: "3", summary: "Receipt", description: "Paying sends a receipt." },
  };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push(`${new Headers(init.headers).get("authorization")} ${url}`);
    if (down) throw new Error("connect ETIMEDOUT");
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    const path = url.slice(site.length);
    if (/\/remotelink$/.test(path)) return json({ errorMessages: ["Issue linking is disabled"] }, 403);
    const m = /^\/rest\/api\/2\/issue\/([^?]+)\?fields=/.exec(path);
    const key = m && Object.keys(issues).find((k) => k === m[1] || issues[k]!.id === m[1]);
    if (!key) return json({ errorMessages: ["Issue does not exist"] }, 404);
    const { id, ...fields } = issues[key]!;
    return json({ id, key, fields: { project: { key: key.split("-")[0] }, ...fields } });
  }) as typeof fetch;
  const { root, db, call, internal, config } = setup({}, { fetch: fetchImpl, lookup: async () => ["203.0.113.7"] });
  const dir = repo(root);
  git(dir, "branch", "-m", "feature", "feature/RAP-12-pay");
  db.setCodex(db.liteUser().id, { codex_state: "connected" });
  const context = async (summary: string) => {
    const v = (await call("verify", { path: dir, summary })).structuredContent;
    const run = v.run.run_id as number;
    const body = (await internal("GET", `/internal/runs/${run}/context`)).body;
    db.updateRun(run, { status: "done", outcome: "PASS" });
    return body;
  };

  const none = await context("Add pay button\n\nFixes OPS-3");
  assert.deepEqual([none.issues, none.unread], [[], null], "no Jira connected: no request, nothing unread");
  assert.equal(calls.length, 0);

  db.setJira(db.liteUser().id, { url: site, user: "", token: seal(config.sessionSecret, "PAT-secret"), site: "{}" });
  const ctx = await context("Add pay button\n\nFixes OPS-3, fixes NOPE-1. See OPS-9.");
  assert.deepEqual(ctx.issues.map((i: { ref: string }) => i.ref), ["RAP-12", "OPS-3"], "the branch's key and the summary's closing word; a bare mention does not count; a Jira without remote links still answers");
  assert.match(ctx.issuesMd, /# RAP-12: Pay button\n\nhttps:\/\/jira\.acme\.com\/jira\/browse\/RAP-12\n\nThe cart shows a Pay button\./);
  assert.match(ctx.issuesMd, /Paying sends a receipt\./);
  assert.equal(ctx.unread, "Jira issue goal NOPE-1 not read. Check the key and whether the connected account can read it.");
  assert.ok(calls.every((c) => c.startsWith("Bearer PAT-secret ")), "a personal access token goes as Bearer");

  down = true;
  const offline = await context("Add pay button again");
  assert.deepEqual(offline.issues, []);
  assert.match(offline.unread, /Jira issue goals not checked: Jira at https:\/\/jira\.acme\.com\/jira did not answer \(connect ETIMEDOUT\)/);
  assert.match(offline.prText, /Add pay button again/, "the tester still gets the summary");
});
