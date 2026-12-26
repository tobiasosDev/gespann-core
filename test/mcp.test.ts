import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { mcpRespond, waitHint } from "../src/server/mcp.ts";
import { SKILL_MD } from "../src/server/skill.ts";
import type { Github, PullRequest } from "../src/server/github.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5f3d2b50000000049454e44ae426082", "hex");

function setup(gh?: unknown, persistent = false) {
  const dataDir = mkdtempSync(join(tmpdir(), "gespann-mcp-"));
  const config = loadConfig({ DATA_DIR: dataDir, ADMIN_TOKEN: "adm-token", BASE_URL: "http://localhost:3000" });
  const db = new Db(persistent ? config.dbPath : ":memory:");
  const server = createApp({ config, db, github: () => { if (!gh) throw new Error("no github in this test"); return gh as Github; }, githubReady: () => !!gh });
  const tobi = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  const eve = db.upsertUser({ github_id: 2, login: "eve", name: null, avatar: null });
  db.setRepos(tobi.id, [{ role: "read", repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  db.setRepos(eve.id, [{ role: "read", repo_id: 2, installation_id: 9, account: "evil", full_name: "evil/other", private: true, default_branch: "main" }]);
  const shop = db.createProject({ owner_id: tobi.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  const other = db.createProject({ owner_id: eve.id, installation_id: 9, repo: "evil/other", repo_id: 2, default_branch: "main" });

  const old = db.createRun({ project_id: shop, pr: 7, title: "Checkout", head: "a".repeat(40), base: "b".repeat(40), base_ref: "main", token: "1".repeat(32) });
  db.updateRun(old, { status: "done", outcome: "PASS" });
  const run = db.createRun({ project_id: shop, pr: 7, title: "Checkout", head: "c".repeat(40), base: "b".repeat(40), base_ref: "main", token: "2".repeat(32) });
  const judged = {
    outcome: "FAIL",
    problems: [],
    verdict: {
      verdict: "FAIL",
      summary: "The pay button does nothing.",
      proof: ["cart.png"],
      checks: [
        { expect: "Cart shows the item", observed: "It does", result: "pass", proof: ["cart.png"] },
        { expect: "Pay opens the payment page", observed: "Nothing happens on click", result: "fail", proof: ["pay.png"] },
        { expect: "Print a receipt", observed: "This order only has an electronic receipt.", result: "not_applicable" },
        { expect: "The cart badge counts items", observed: "It shows 0", result: "fail", pre_existing: "Badge.tsx is unchanged and reads the old count on main too" },
      ],
    },
  };
  db.updateRun(run, { status: "done", outcome: "FAIL", verdict: JSON.stringify(judged), files: JSON.stringify(["cart.png", "pay.png", "recording.mp4", "verdict.json"]) });
  const dir = join(dataDir, "runs", String(run));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "cart.png"), PNG);
  writeFileSync(join(dir, "pay.png"), PNG);
  writeFileSync(join(dir, "recording.mp4"), Buffer.alloc(2048));
  writeFileSync(join(dir, "verdict.json"), JSON.stringify(judged.verdict));
  const job = db.enqueue(shop, "run", run);
  db.appendLog(job, "copy up");
  db.appendLog(job, "verdict: FAIL");
  const foreign = db.createRun({ project_id: other, pr: 1, title: "secret", head: "d".repeat(40), base: "e".repeat(40), base_ref: "main", token: "3".repeat(32) });

  let n = 0;
  const rpc = async (token: string | null, method: string, params?: unknown, extra: Record<string, string> = {}) => {
    const res = await server.request("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, ...(params === undefined ? {} : { params }) }),
    });
    return { status: res.status, body: res.status === 202 ? null : ((await res.json()) as { result?: any; error?: { code: number; message: string } }) };
  };
  const call = async (token: string, name: string, args: Record<string, unknown> = {}) => (await rpc(token, "tools/call", { name, arguments: args })).body?.result;
  return { db, server, config, dataDir, tobi, eve, shop, run, old, foreign, rpc, call };
}

test("MCP: a token is needed; a revoked or wrong token is refused; the admin token sees every project", async () => {
  const { db, server, tobi, rpc, call } = setup();
  assert.equal((await rpc(null, "ping")).status, 401);
  assert.equal((await rpc("gsp_nope", "ping")).status, 401);
  assert.equal((await rpc("adm-token-x", "ping")).status, 401);
  const { id, token } = db.createToken(tobi.id, "laptop");
  assert.match(token, /^gsp_[0-9a-f]{48}$/);
  assert.equal((await rpc(token, "ping")).status, 200);
  assert.ok(db.tokens(tobi.id)[0]?.last_used, "use is noted");
  assert.ok(!JSON.stringify(db.tokens(tobi.id)).includes(token.slice(4, 40)), "only a hash is stored");
  const all = await call("adm-token", "list_projects");
  assert.deepEqual(all.structuredContent.projects.map((p: { repo: string }) => p.repo), ["acme/shop", "evil/other"]);
  // Repository access comes from the last sign-in; after 7 days the token waits for a new one.
  db.sql.prepare("update users set repos_synced = ? where id = ?").run(new Date(Date.now() - 8 * 86_400_000).toISOString(), tobi.id);
  const stale = await rpc(token, "ping");
  assert.equal(stale.status, 401);
  assert.match(stale.body?.error?.message ?? "", /sign in to gespann again/);
  db.setRepos(tobi.id, db.repos(tobi.id));
  assert.equal((await rpc(token, "ping")).status, 200, "a new sign-in restores access");
  db.deleteToken(tobi.id, id);
  assert.equal((await rpc(token, "ping")).status, 401);
  // A foreign web page in the user's browser cannot use the endpoint.
  assert.equal((await rpc("adm-token", "ping", undefined, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await server.request("/mcp")).status, 405);
  assert.equal((await server.request("/.well-known/openid-configuration")).status, 404, "no web app page for other discovery documents");
});

test("MCP: handshake and tool list; only rerun and the setup tools change state", async () => {
  const { db, tobi, rpc, server } = setup();
  const { token } = db.createToken(tobi.id, "x");
  const init = await rpc(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(init.body?.result.protocolVersion, "2025-06-18");
  assert.equal(init.body?.result.serverInfo.name, "gespann");
  assert.equal((await rpc(token, "initialize", { protocolVersion: "2024-11-05" })).body?.result.protocolVersion, "2025-11-25", "versions without resource_link are not offered");
  const note = await server.request("/mcp", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  assert.equal(note.status, 202);
  const tools = (await rpc(token, "tools/list")).body?.result.tools as { name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }[];
  assert.deepEqual(tools.map((t) => t.name), ["list_projects", "list_runs", "get_stats", "get_run", "get_review", "get_run_file", "get_run_log", "rerun", "setup_status", "list_repos", "add_project", "connect_tester", "prepare_project", "start_pr_testing"]);
  assert.ok(tools.every((t) => !t.annotations.destructiveHint));
  assert.deepEqual(tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name), ["rerun", "add_project", "connect_tester", "prepare_project", "start_pr_testing"]);
  assert.equal((await rpc(token, "tools/call", { name: "cancel", arguments: {} })).body?.error?.code, -32602);
  assert.match(init.body?.result.instructions, /read the skill skill:\/\/gespann\/SKILL\.md/);
});

test("MCP: serves the gespann skill over the skills extension and as a plain resource", async () => {
  const { db, tobi, rpc } = setup();
  const { token } = db.createToken(tobi.id, "x");
  const caps = (await rpc(token, "initialize", { protocolVersion: "2025-11-25" })).body?.result.capabilities;
  assert.deepEqual(caps.extensions, { "io.modelcontextprotocol/skills": {} });
  assert.ok(caps.resources, "the extension needs the resources capability");

  const listed = (await rpc(token, "resources/list")).body?.result.resources;
  assert.deepEqual(listed.map((r: { uri: string; mimeType: string }) => [r.uri, r.mimeType]), [["skill://gespann/SKILL.md", "text/markdown"]]);
  const read = (await rpc(token, "resources/read", { uri: "skill://gespann/SKILL.md" })).body?.result.contents[0];
  const md = read.text as string;
  assert.match(md, /^---\nname: gespann\ndescription: "Use after you open or push to a pull request/);
  assert.match(md, /show_user\.screenshots/);
  assert.equal((await rpc(token, "resources/read", { uri: "skill://other/SKILL.md" })).body?.error?.code, -32602);

  const list = (await rpc(token, "skills/list")).body?.result;
  assert.equal(list.resultType, "complete");
  assert.ok(list.ttlMs > 0 && list.cacheScope);
  const [entry] = list.skills;
  assert.equal(entry.uri, "skill://gespann/SKILL.md");
  assert.equal(entry.frontmatter.name, "gespann", "the last path segment is the name");
  const bytes = Buffer.from(md, "utf8");
  assert.deepEqual(entry.resources, [{ uri: entry.uri, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, size: bytes.length }]);
  assert.deepEqual((await rpc(token, "skills/get", { uri: entry.uri })).body?.result.skill, entry);
  assert.equal((await rpc(token, "skills/get", { uri: "skill://nope/SKILL.md" })).body?.error?.code, -32602);
});

test("MCP: an agent reads the newest run of its PR: status, issues, review, screenshot, recording and log", async () => {
  const { db, tobi, run, call } = setup();
  const { token } = db.createToken(tobi.id, "x");
  const job = (db.sql.prepare("select id from jobs where run_id = ? order by id limit 1").get(run) as { id: number }).id;
  db.sql.prepare("insert into agent_usage (job_id, step, provider, model, input, cached, output, created) values (?, 'tester', 'codex', 'gpt-6.1-terra', 400000, 360000, 2700, '')").run(job);

  const r = (await call(token, "get_run", { repo: "acme/shop", pr: 7 })).structuredContent;
  assert.equal(r.run_id, run, "the newest run of the PR");
  assert.deepEqual(r.tokens, { input: 400000, cached: 360000, output: 2700, steps: 1 });
  assert.equal(r.spans[0]?.phase, "Queue wait");
  assert.equal(r.status, "done");
  assert.equal(r.outcome, "FAIL");
  assert.equal(r.summary, "The pay button does nothing.");
  assert.deepEqual(r.issues, [
    { kind: "check_failed", text: "Pay opens the payment page", observed: "Nothing happens on click", proof: ["pay.png"] },
    { kind: "pre_existing", text: "The cart badge counts items", observed: "It shows 0", base: "Badge.tsx is unchanged and reads the old count on main too" },
  ]);
  assert.equal(r.checks.length, 4);
  assert.equal(r.checks[2].result, "not_applicable");
  assert.deepEqual(r.files.map((f: { kind: string }) => f.kind), ["image", "image", "video", "data"]);
  assert.equal(r.files[2].url, `http://localhost:3000/proof/${"2".repeat(32)}/recording.mp4`);
  // What the agent shows the person: the failed check's screenshot first, then the passed one, and the video.
  assert.deepEqual(r.show_user, {
    screenshots: [
      { url: `http://localhost:3000/proof/${"2".repeat(32)}/pay.png`, check: "Pay opens the payment page", result: "fail", observed: "Nothing happens on click" },
      { url: `http://localhost:3000/proof/${"2".repeat(32)}/cart.png`, check: "Cart shows the item", result: "pass", observed: "It does" },
    ],
    video: `http://localhost:3000/proof/${"2".repeat(32)}/recording.mp4`,
    run: `http://localhost:3000/runs/${run}`,
  });

  const runs = (await call(token, "list_runs", { project: "acme/shop", pr: 7 })).structuredContent.runs;
  assert.equal(runs.length, 2);

  assert.match((await call(token, "get_review", { run_id: run })).content[0].text, /^Not posted on the pull request/, "no comment id: an ungated SKIP or a failed post");
  db.updateRun(run, { comment_id: 99 });
  const review = (await call(token, "get_review", { run_id: run })).content[0].text as string;
  assert.match(review, /^<h2>.*alt="Failed"> Failed: 1 of 4 checks<\/h2>/);
  assert.match(review, /Not applicable/);
  assert.match(review, /Pay opens the payment page/);

  const shot = await call(token, "get_run_file", { run_id: run, file: "pay.png" });
  assert.equal(shot.content[0].type, "image");
  assert.equal(shot.content[0].mimeType, "image/png");
  assert.deepEqual(Buffer.from(shot.content[0].data, "base64"), PNG);

  const video = await call(token, "get_run_file", { run_id: run, file: "recording.mp4" });
  assert.match(video.content[0].text, /screen recording \(2048 bytes, video\/mp4\)/);
  assert.equal(video.content[1].type, "resource_link");
  assert.equal(video.content[1].uri, `http://localhost:3000/proof/${"2".repeat(32)}/recording.mp4`);

  assert.match((await call(token, "get_run_file", { run_id: run, file: "verdict.json" })).content[0].text, /pay button/);
  const traversal = await call(token, "get_run_file", { run_id: run, file: "../../etc/passwd" });
  assert.equal(traversal.isError, true, "only files the run kept");

  assert.deepEqual(r.merge_gate, { on: false });
  db.updateProject(db.run_(run)!.project_id, { gate: 1 });
  db.setHold(db.run_(run)!.project_id, 7, { held: 1 });
  assert.deepEqual((await call(token, "get_run", { run_id: run })).structuredContent.merge_gate, { on: true, held_as_draft: true, approved_by: null, approved_head: null });
  const queued = db.createRun({ project_id: db.run_(run)!.project_id, pr: 7, title: "t", head: "f".repeat(40), base: "b".repeat(40), base_ref: "main", token: "4".repeat(32) });
  db.cancelQueuedRuns(db.run_(run)!.project_id, 7);
  assert.match((await call(token, "get_review", { run_id: queued })).content[0].text, /was cancelled .*no review/);

  const log = (await call(token, "get_run_log", { run_id: run })).content[0].text as string;
  assert.match(log, /copy up\n.*verdict: FAIL/);
});

test("MCP: a run with merge conflicts tells the agent to update the branch; it is not a FAIL", async () => {
  const { db, tobi, shop, call } = setup();
  const { token } = db.createToken(tobi.id, "x");
  const run = db.createRun({ project_id: shop, pr: 8, title: "Sizes", head: "9".repeat(40), base: "b".repeat(40), base_ref: "main", token: "5".repeat(32) });
  db.updateRun(run, { status: "done", outcome: null, conflict: JSON.stringify(["web/src/pages/Project.tsx"]) });
  const r = (await call(token, "get_run", { repo: "acme/shop", pr: 8 })).structuredContent;
  assert.equal(r.outcome, null);
  assert.deepEqual(r.conflict, ["web/src/pages/Project.tsx"]);
  assert.deepEqual(r.issues, [
    {
      kind: "merge_conflict",
      text: "Merge conflict with main in `web/src/pages/Project.tsx`",
      fix: "Merge main into the PR branch (or rebase onto it), resolve the conflicts in `web/src/pages/Project.tsx` and push. gespann tests the new head when the push starts a run; if none starts (a draft, or a PR outside the recipe's triggers), use Rerun on the run page.",
    },
  ]);
  const review = (await call(token, "get_review", { run_id: run })).content[0].text as string;
  assert.match(review, /alt="Merge conflict"> Merge conflict with main<\/h2>/);
  assert.match(review, /`9999999` does not merge onto `main`/);
});

test("MCP: a flag never switched on is an issue with its fix", async () => {
  const { db, tobi, shop, call } = setup();
  const { token } = db.createToken(tobi.id, "x");
  const run = db.createRun({ project_id: shop, pr: 9, title: "Cart", head: "8".repeat(40), base: "b".repeat(40), base_ref: "main", token: "6".repeat(32) });
  const judged = { outcome: "BLOCKED", problems: [], verdict: { verdict: "PASS", summary: "The cart loads.", checks: [{ expect: "the cart loads", observed: "ok", result: "pass", proof: ["cart.png"] }], flags: [{ flag: "new-cart", tested: false, why: "no switch" }], untestedFlags: ["new-cart"], proof: ["cart.png"] } };
  db.updateRun(run, { status: "done", outcome: "BLOCKED", verdict: JSON.stringify(judged) });
  const r = (await call(token, "get_run", { repo: "acme/shop", pr: 9 })).structuredContent;
  assert.deepEqual(r.issues, [
    { kind: "flag_untested", text: "Feature flag new-cart was never switched on in the test copy, and no exception quoting the diff applies", observed: "no switch", fix: "add a flags.switch command to the recipe that switches new-cart on the copy" },
  ]);
});

test("MCP: a user never reads runs of projects they cannot see", async () => {
  const { db, tobi, foreign, call } = setup();
  const { token } = db.createToken(tobi.id, "x");
  assert.deepEqual((await call(token, "list_projects")).structuredContent.projects.map((p: { repo: string }) => p.repo), ["acme/shop"]);
  for (const [name, args] of [
    ["get_run", { run_id: foreign }],
    ["get_run", { repo: "evil/other", pr: 1 }],
    ["get_review", { run_id: foreign }],
    ["get_run_log", { run_id: foreign }],
    ["get_run_file", { run_id: foreign, file: "x.png" }],
    ["list_runs", { project: "evil/other" }],
    ["get_stats", { project: "evil/other" }],
  ] as const) {
    const res = await call(token, name, args);
    assert.equal(res.isError, true, name);
    assert.doesNotMatch(JSON.stringify(res), /secret/);
  }
  // Without a project, the stats count only the projects the user can see.
  const stats = (await call(token, "get_stats")).structuredContent;
  assert.equal(stats.projects_counted, 1);
  assert.ok(stats.by_project.every((p: { repo: string }) => p.repo === "acme/shop"));
});

test("API: tokens are created, listed without the secret, and revoked only by their owner", async () => {
  const { db, server, tobi, eve } = setup();
  db.createSession("t".repeat(64), tobi.id);
  db.createSession("e".repeat(64), eve.id);
  const as = (sid: string) => ({ Cookie: `gs=${sid}`, "x-gespann": "1", "Content-Type": "application/json" });
  const created = (await (await server.request("/api/tokens", { method: "POST", headers: as("t".repeat(64)), body: JSON.stringify({ name: "laptop" }) })).json()) as { id: number; token: string };
  assert.match(created.token, /^gsp_/);
  const list = (await (await server.request("/api/tokens", { headers: as("t".repeat(64)) })).json()) as { tokens: { name: string; hint: string }[]; mcpUrl: string };
  assert.equal(list.mcpUrl, "http://localhost:3000/mcp");
  assert.deepEqual(list.tokens.map((t) => [t.name, t.hint]), [["laptop", created.token.slice(-4)]]);
  assert.ok(!JSON.stringify(list).includes(created.token));
  await server.request(`/api/tokens/${created.id}/revoke`, { method: "POST", headers: as("e".repeat(64)), body: "{}" });
  assert.equal(db.tokens(tobi.id).length, 1, "another user cannot revoke it");
  await server.request(`/api/tokens/${created.id}/revoke`, { method: "POST", headers: as("t".repeat(64)), body: "{}" });
  assert.equal(db.tokens(tobi.id).length, 0);
});

test("MCP OAuth: Claude Code-style discovery, consent, writes and refresh across server processes", async (t) => {
  const { db, config, server, tobi, shop, rpc, call } = setup(undefined, true);
  db.updateProject(shop, { active: 0, setup: "ready" });
  const peerDb = new Db(config.dbPath);
  const peer = createApp({ config, db: peerDb, github: () => { throw new Error("no github in this test"); }, githubReady: () => false });
  t.after(async () => {
    await Promise.all([peerDb.close(), db.close()]);
    rmSync(config.dataDir, { recursive: true, force: true });
  });
  const base = "http://localhost:3000";
  // 1. The 401 points at the protected-resource metadata, which names gespann as authorization server.
  const denied = await server.request("/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get("www-authenticate") ?? "", /resource_metadata="http:\/\/localhost:3000\/\.well-known\/oauth-protected-resource\/mcp"/);
  const prm = (await (await server.request("/.well-known/oauth-protected-resource/mcp")).json()) as { resource: string; authorization_servers: string[]; scopes_supported: string[] };
  assert.deepEqual(prm, { ...prm, resource: `${base}/mcp`, authorization_servers: [base] });
  const asm = (await (await server.request("/.well-known/oauth-authorization-server")).json()) as Record<string, string & string[]>;
  assert.equal(asm.issuer, base);
  assert.deepEqual(asm.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(asm.scopes_supported, ["read", "write"]);

  // 2. Dynamic client registration: loopback http is fine, plain http elsewhere is not.
  const reg = async (body: unknown) => server.request("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await reg({ redirect_uris: ["http://evil.example/cb"] })).status, 400);
  const scope = prm.scopes_supported.join(" ");
  const registered = await reg({ client_name: "Claude Code (gespann)", redirect_uris: ["http://localhost:61234/callback"], token_endpoint_auth_method: "none", scope });
  assert.equal(registered.status, 201);
  const client = (await registered.json()) as { client_id: string };
  const forged = client.client_id.replace(/\.[^.]+$/, ".AAAAAAAAAAAAAAAAAAAAAA");

  const verifier = "v".repeat(50);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const redirect = "http://localhost:50000/callback"; // loopback: any port
  const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "st8", resource: `${base}/mcp`, scope });

  // 3. Not signed in: off to GitHub, and back here afterwards.
  const anon = await server.request(`/oauth/authorize?${q}`);
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.get("location"), "/auth/github");
  assert.match(anon.headers.get("set-cookie") ?? "", /gs_next=%2Foauth%2Fauthorize%3F/);
  // A forged client id or an unregistered return address is shown, never redirected to.
  assert.equal((await server.request(`/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(q), client_id: forged })}`)).status, 400);
  assert.equal((await server.request(`/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(q), redirect_uri: "https://evil.example/cb" })}`)).status, 400);
  assert.equal((await server.request(`/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(q), redirect_uri: "https://localhost:50000/callback" })}`)).status, 400, "loopback: only the port may differ");
  // Other request errors are shown too: anyone can register a client, so no error redirects.
  assert.equal((await server.request(`/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(q), code_challenge: "" })}`)).status, 400);

  // 4. Signed in: the consent page names the agent; its policy lets the form return to the agent.
  db.createSession("sid-tobi", tobi.id);
  const cookie = { Cookie: "gs=sid-tobi" };
  const consent = await server.request(`/oauth/authorize?${q}`, { headers: cookie });
  assert.equal(consent.status, 200);
  assert.match(consent.headers.get("content-security-policy") ?? "", /form-action 'self' http:\/\/localhost:50000;/);
  const pageHtml = await consent.text();
  assert.match(pageHtml, /Allow <b>Claude Code \(gespann\)<\/b> to use gespann for you\?/);
  const csrf = /name="csrf" value="([^"]+)"/.exec(pageHtml)?.[1] ?? "";
  const post = (fields: Record<string, string>) => server.request("/oauth/authorize", { method: "POST", headers: { ...cookie, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...Object.fromEntries(q), ...fields }).toString() });
  assert.equal((await post({ csrf: "wrong", decision: "allow" })).status, 400, "a cross-site form cannot approve");
  const no = await post({ csrf, decision: "deny" });
  assert.equal(no.status, 200, "cancel stays on gespann");
  assert.match(await no.text(), /href="http:\/\/localhost:50000\/callback\?state=st8&amp;iss=[^"]*&amp;error=access_denied"/);
  const yes = new URL((await post({ csrf, decision: "allow" })).headers.get("location") ?? "");
  assert.equal(`${yes.origin}${yes.pathname}`, redirect);
  assert.equal(yes.searchParams.get("state"), "st8");
  assert.equal(yes.searchParams.get("iss"), base);
  const code = yes.searchParams.get("code") ?? "";

  // 5. Code for tokens: PKCE is checked, a code works once.
  const token = async (fields: Record<string, string>, target = server) => {
    const res = await target.request("/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: client.client_id, resource: `${base}/mcp`, ...fields }).toString() });
    return { status: res.status, body: (await res.json()) as { access_token: string; refresh_token: string; expires_in: number; scope: string; error?: string } };
  };
  assert.equal((await token({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: "w".repeat(50) })).body.error, "invalid_grant");
  // The wrong verifier burnt the code: the client has to start over, as with a stolen code.
  const again = await post({ csrf, decision: "allow" });
  const code2 = new URL(again.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const code3 = new URL((await post({ csrf, decision: "allow" })).headers.get("location") ?? "").searchParams.get("code") ?? "";
  assert.equal((await token({ grant_type: "authorization_code", code: code3, redirect_uri: redirect })).body.error, "invalid_grant", "no verifier, no token");
  const t1 = await token({ grant_type: "authorization_code", code: code2, redirect_uri: redirect, code_verifier: verifier }, peer);
  assert.equal(t1.status, 200);
  assert.equal(t1.body.expires_in, 3600);
  assert.equal(t1.body.scope, "read write");
  assert.equal((await token({ grant_type: "authorization_code", code: code2, redirect_uri: redirect, code_verifier: verifier })).body.error, "invalid_grant", "a code works once");

  // 6. The access token reads only the user's projects; the sign-in shows up under Agent access.
  const projects = await call(t1.body.access_token, "list_projects");
  assert.deepEqual(projects.structuredContent.projects.map((p: { repo: string }) => p.repo), ["acme/shop"]);
  assert.equal((await call(t1.body.access_token, "start_pr_testing", { project: shop })).structuredContent.testing_prs, true);
  assert.equal(db.project(shop)?.active, 1);
  const listed = db.tokens(tobi.id);
  assert.deepEqual(listed.map((t) => [t.name, t.client]), [["Claude Code (gespann)", client.client_id]]);

  // 7. Refresh rotates both tokens; the old ones stop working.
  const t2 = await token({ grant_type: "refresh_token", refresh_token: t1.body.refresh_token }, peer);
  assert.equal(t2.status, 200);
  assert.equal((await rpc(t1.body.access_token, "ping")).status, 401);
  assert.equal((await rpc(t2.body.access_token, "ping")).status, 200);
  // An expired access token is refused, which makes the agent refresh.
  db.sql.prepare("update api_tokens set expires = ? where client is not null").run(new Date(Date.now() - 1000).toISOString());
  assert.equal((await rpc(t2.body.access_token, "ping")).status, 401);
  // A stale repository list makes the refresh fail, so the agent sends the user through GitHub again.
  db.sql.prepare("update users set repos_synced = ? where id = ?").run(new Date(Date.now() - 8 * 86_400_000).toISOString(), tobi.id);
  assert.match((await token({ grant_type: "refresh_token", refresh_token: t2.body.refresh_token })).body.error ?? "", /invalid_grant/);
  // Revoking under Settings ends the sign-in.
  db.setRepos(tobi.id, db.repos(tobi.id));
  const t3 = await token({ grant_type: "refresh_token", refresh_token: t2.body.refresh_token });
  assert.equal(t3.status, 200);
  db.deleteToken(tobi.id, listed[0]!.id);
  assert.equal((await rpc(t3.body.access_token, "ping")).status, 401);
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: t3.body.refresh_token })).body.error, "invalid_grant");

  // A made-up refresh token for someone's sign-in changes nothing.
  const s0 = await token({ grant_type: "authorization_code", code: new URL((await post({ csrf, decision: "allow" })).headers.get("location") ?? "").searchParams.get("code") ?? "", redirect_uri: redirect, code_verifier: verifier });
  const forgedRefresh = s0.body.refresh_token.replace(/_[0-9a-f]{32}_/, `_${"0".repeat(32)}_`);
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: forgedRefresh })).body.error, "invalid_grant");
  assert.equal((await rpc(s0.body.access_token, "ping")).status, 200, "the sign-in survives");
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: s0.body.refresh_token })).status, 200);
  // An out-of-range port is refused, not a server error.
  assert.equal((await server.request(`/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(q), redirect_uri: "http://localhost:99999/callback" })}`, { headers: cookie })).status, 400);

  // A spent refresh token, even from two renewals ago, ends the sign-in for whoever holds the newest one.
  const again2 = await post({ csrf, decision: "allow" });
  const c4 = new URL(again2.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const s1 = await token({ grant_type: "authorization_code", code: c4, redirect_uri: redirect, code_verifier: verifier });
  const s2 = await token({ grant_type: "refresh_token", refresh_token: (await token({ grant_type: "refresh_token", refresh_token: s1.body.refresh_token })).body.refresh_token });
  assert.equal(s2.status, 200, "renewed twice");
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: s1.body.refresh_token })).body.error, "invalid_grant");
  assert.equal((await rpc(s2.body.access_token, "ping")).status, 401, "the successor is revoked");
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: s2.body.refresh_token })).body.error, "invalid_grant");
});

/** The PR on GitHub and the checks gespann creates for it. */
class FakeGithub {
  checks = 0;
  current: PullRequest = {
    number: 7,
    node_id: "PR_7",
    title: "Checkout",
    body: null,
    draft: false,
    state: "open",
    head: { sha: "f".repeat(40), ref: "checkout", repo: { full_name: "acme/shop" } },
    base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "acme/shop", id: 1 } },
    labels: [],
    html_url: "",
  };
  onPull = () => {};
  async pull() {
    this.onPull();
    return this.current;
  }
  async createCheck() {
    return ++this.checks;
  }
  async updateCheck() {}
}

test("MCP: an agent reruns a failed PR at its current head; no second run while one is queued, none for a closed PR, at most 3 per head", async () => {
  const gh = new FakeGithub();
  const { db, tobi, eve, shop, run, foreign, call } = setup(gh);
  const { token } = db.createToken(tobi.id, "x");

  const notReady = await call(token, "rerun", { run_id: run });
  assert.equal(notReady.isError, true);
  assert.match(notReady.content[0].text, /no prepared environment/);
  db.updateProject(shop, { setup: "ready" });

  const started = await call(token, "rerun", { repo: "acme/shop", pr: 7 });
  assert.equal(started.structuredContent.started, true);
  const fresh = started.structuredContent.run;
  assert.ok(fresh.run_id > run);
  assert.equal(fresh.head, "f".repeat(40), "the PR's current head, not the failed run's");
  assert.equal(fresh.status, "queued");
  assert.equal(db.jobOfRun(fresh.run_id)?.kind, "run", "the worker gets a job");
  assert.equal(gh.checks, 1, "the PR gets its check");

  const again = await call(token, "rerun", { run_id: run });
  assert.equal(again.structuredContent.started, false, "a queued run is not replaced");
  assert.equal(again.structuredContent.run.run_id, fresh.run_id);

  // Up to 3 runs of the same head, then a person decides.
  db.updateRun(fresh.run_id, { status: "done", outcome: "BLOCKED" });
  for (let i = 0; i < 2; i++) {
    const r = (await call(token, "rerun", { run_id: run })).structuredContent;
    assert.equal(r.started, true);
    db.updateRun(r.run.run_id, { status: "failed" });
  }
  const capped = await call(token, "rerun", { run_id: run });
  assert.equal(capped.isError, true);
  assert.match(capped.content[0].text, /already tested 3 times/);
  assert.equal(gh.checks, 3);

  // A new push is a new head: the agent may rerun it.
  gh.current = { ...gh.current, head: { ...gh.current.head, sha: "9".repeat(40) } };
  assert.equal((await call(token, "rerun", { run_id: run })).structuredContent.started, true);
  db.updateRun(db.runsOfPr(shop, 7, 1)[0]!.id, { status: "done", outcome: "PASS" });

  // Someone clicks Rerun on the run page while gespann asks GitHub: that run is kept, not superseded.
  let clicked = 0;
  gh.onPull = () => void (clicked = db.createRun({ project_id: shop, pr: 7, title: "Checkout", head: "9".repeat(40), base: "b".repeat(40), base_ref: "main", token: "4".repeat(32) }));
  const raced = (await call(token, "rerun", { run_id: run })).structuredContent;
  assert.equal(raced.started, false);
  assert.equal(raced.run.run_id, clicked);
  assert.equal(db.run_(clicked)?.status, "queued");
  db.updateRun(clicked, { status: "done", outcome: "PASS" });
  gh.onPull = () => {};

  gh.current = { ...gh.current, state: "closed" };
  const closed = await call(token, "rerun", { run_id: run });
  assert.equal(closed.isError, true);
  assert.match(closed.content[0].text, /closed/);

  // Nobody reruns a project they cannot see.
  const { token: eveToken } = db.createToken(eve.id, "x");
  const denied = await call(eveToken, "rerun", { run_id: run });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /not found/);
  void foreign;
});

test("MCP: without a GitHub App the instance says it cannot rerun", async () => {
  const { db, tobi, shop, run, call } = setup();
  db.updateProject(shop, { setup: "ready" });
  const { token } = db.createToken(tobi.id, "x");
  const r = await call(token, "rerun", { run_id: run });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /no GitHub App/);
});

const GH = { pull: async () => { throw new Error("not used"); }, installUrl: () => "https://github.com/apps/gespann/installations/new" };
const RECIPE = `
version: 1
trigger: { paths: ["**"] }
setup:
  - { name: deps, run: npm ci }
env:
  up: npm start
  down: pkill -f "npm start"
  url: http://127.0.0.1:3000/
access:
  - { name: STRIPE_KEY, about: Stripe test mode, paths: ["src/pay/**"] }
`;

test("MCP setup: a new person goes from no repository to tested PRs, one next step at a time, with no key in the chat", async () => {
  const { db, dataDir, eve, call } = setup(GH);
  const neu = db.upsertUser({ github_id: 3, login: "neu", name: null, avatar: null });
  db.setRepos(neu.id, []);
  const { token } = db.createToken(neu.id, "agent");

  // 1. No repository: install the GitHub App.
  let s = (await call(token, "setup_status")).structuredContent;
  assert.equal(s.github_app.repositories, 0);
  assert.match(s.next, /install the gespann GitHub App.*https:\/\/github\.com\/apps\/gespann\/installations\/new/);
  assert.match((await call(token, "add_project", { repo: "acme/new" })).content[0].text, /cannot reach "acme\/new".*installations\/new/);

  // 2. The app is installed (the sign-in read the repositories): connect the tester.
  db.setRepos(neu.id, [{ role: "manage", repo_id: 3, installation_id: 9, account: "acme", full_name: "acme/new", private: false, default_branch: "main" }, { role: "read", repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  const repos = (await call(token, "list_repos")).structuredContent.repos;
  assert.deepEqual(repos.map((r: { repo: string; project: unknown }) => [r.repo, !!r.project]), [["acme/new", false], ["acme/shop", true]]);
  s = (await call(token, "setup_status")).structuredContent;
  assert.equal(s.tester.ready, false);
  assert.match(s.next, /call connect_tester/);

  // The sign-in runs in the orchestrator; without it the tool says so.
  const off = await call(token, "connect_tester");
  assert.ok(off.isError);
  assert.match(off.content[0].text, /job service is not running/);
  db.setSetting("orchestrator", JSON.stringify({ kind: "ssh", parallel: 2, why: "", instance: "i", beat: new Date().toISOString() }));
  // The orchestrator prints the link and code a moment later; the tool waits for them.
  setTimeout(() => db.setCodex(neu.id, { codex_login: JSON.stringify({ url: "https://auth.openai.com/codex/device", code: "AB12-CD345", lines: "" }) }), 100);
  const started = (await call(token, "connect_tester")).structuredContent;
  assert.deepEqual([started.state, started.url, started.code, started.in_use], ["pending", "https://auth.openai.com/codex/device", "AB12-CD345", true]);
  assert.match(started.tell_user, /enter the code AB12-CD345/);
  assert.equal(db.codex(neu.id)?.codex_state, "pending");
  assert.match((await call(token, "setup_status")).structuredContent.next, /still has to open https:\/\/auth\.openai\.com\/codex\/device and enter the code AB12-CD345/);
  // A second call while it waits keeps that sign-in.
  assert.equal((await call(token, "connect_tester")).structuredContent.code, "AB12-CD345");

  // 3. Codex is connected: add the repository; its setup starts at once. (A teammate's acme/shop is already tested.)
  db.updateProject(db.projectByRepoId(1)!.id, { setup: "ready", active: 1 });
  db.setCodex(neu.id, { codex_state: "connected", codex_login: null });
  assert.match((await call(token, "setup_status")).structuredContent.next, /^done: gespann tests every PR of acme\/shop\..* To test another repository, call add_project/);
  assert.match((await call(token, "add_project", { repo: "acme/new", platform: "android" })).content[0].text, /platform: web or ios/);
  assert.match((await call(token, "add_project", { repo: "acme/new", platform: "ios" })).content[0].text, /no Macs right now/);
  const added = (await call(token, "add_project", { repo: "ACME/new" })).structuredContent;
  assert.deepEqual([added.added, added.repo, added.platform, added.setup], [true, "acme/new", "web", "queued"]);
  assert.match(added.next, /preparing the copy of acme\/new/);
  const p = added.project_id as number;
  assert.equal(db.jobs(p).filter((j) => j.kind === "setup").length, 1);
  assert.equal((await call(token, "add_project", { repo: "acme/new" })).structuredContent.added, false, "a second add returns the project");
  assert.equal(db.jobs(p).filter((j) => j.kind === "setup").length, 1);
  assert.equal((await call(token, "prepare_project", { project: "acme/new" })).structuredContent.started, false, "no second setup while one is queued");
  assert.match((await call(token, "start_pr_testing", { project: "acme/new" })).content[0].text, /no prepared environment yet \(setup: queued\)/);

  // 4. The setup failed: the agent reads why and starts it again.
  const job = db.jobs(p).find((j) => j.kind === "setup")!;
  db.appendLog(job.id, "npm ci\nnpm ERR! missing lockfile");
  db.updateProject(p, { setup: "failed", setup_error: "npm ci failed: missing lockfile" });
  let detail = (await call(token, "setup_status", { repo: "acme/new" })).structuredContent;
  assert.equal(detail.setup_error, "npm ci failed: missing lockfile");
  assert.match(detail.setup_job.log_tail, /missing lockfile/);
  assert.match(detail.next, /preparing acme\/new failed.*prepare_project/);
  assert.equal((await call(token, "prepare_project", { project: "acme/new" })).structuredContent.started, true);
  assert.equal(db.jobs(p).filter((j) => j.kind === "setup").length, 2);

  // 5. Ready: the person sees the setup screenshot, keys stay out of the chat, PR testing goes on.
  db.updateProject(p, { setup: "ready", setup_error: null, recipe: RECIPE });
  const dir = join(dataDir, "projects", String(p));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "setup-proof.png"), PNG);
  const ready = await call(token, "setup_status", { repo: "acme/new" });
  detail = ready.structuredContent;
  assert.deepEqual(detail.keys_missing.services, [{ name: "STRIPE_KEY", about: "Stripe test mode" }]);
  assert.match(detail.keys_missing.how, /never in the chat/);
  assert.equal(ready.content[1]?.type, "image");
  assert.match(detail.next, /call start_pr_testing/);
  assert.equal((await call(token, "start_pr_testing", { project: "acme/new" })).structuredContent.testing_prs, true);
  assert.equal(db.project(p)?.active, 1);
  // The agent whose PRs are tested has no switch to turn the test off, and cannot set a prepared project up anew.
  assert.equal(db.project(p)?.active, 1);
  assert.match((await call(token, "prepare_project", { project: "acme/new" })).content[0].text, /already prepared; a person starts a new setup on the project page/);
  assert.match((await call(token, "setup_status")).structuredContent.next, /^done: gespann tests every PR of acme\/new, acme\/shop\. After you open or push to a PR, follow the skill skill:\/\/gespann\/SKILL\.md\.$/);

  // A teammate's project is prepared with its owner's tester: the teammate is told who has to act.
  const mate = db.upsertUser({ github_id: 4, login: "mate", name: null, avatar: null });
  db.setRepos(mate.id, db.repos(neu.id));
  const { token: mateToken } = db.createToken(mate.id, "x");
  db.updateProject(p, { setup: "failed" });
  assert.match((await call(mateToken, "setup_status", { repo: "acme/new" })).structuredContent.next, /preparing acme\/new failed/, "the owner's tester is ready, the teammate needs none");
  db.setCodex(neu.id, { codex_state: "none" });
  db.setCodex(mate.id, { codex_state: "connected" });
  assert.match((await call(mateToken, "setup_status", { repo: "acme/new" })).structuredContent.next, /tester of its owner \(neu\), who has none connected/);
  assert.match((await call(mateToken, "prepare_project", { project: "acme/new" })).content[0].text, /owner \(neu\) has no tester agent connected/);
  db.setCodex(neu.id, { codex_state: "connected" });
  db.setCodex(mate.id, { codex_state: "none" });
  db.updateProject(p, { setup: "ready" });
  assert.match((await call(mateToken, "setup_status")).structuredContent.next, /^done: gespann tests every PR of acme\/new, acme\/shop/, "a teammate who sees only others' projects needs no tester of their own");

  // Nobody sets up a project they cannot see, and the admin token belongs to no person.
  const { token: eveToken } = db.createToken(eve.id, "x");
  assert.match((await call(eveToken, "prepare_project", { project: "acme/new" })).content[0].text, /no project "acme\/new" that you can see/);
  assert.match((await call(eveToken, "add_project", { repo: "acme/new" })).content[0].text, /cannot reach/);
  assert.match((await call("adm-token", "setup_status")).content[0].text, /admin token belongs to no person/);
});

test("MCP setup: a working tester stays when the person signs in another; key testers point to Settings", async () => {
  const { db, call } = setup(GH);
  const neu = db.upsertUser({ github_id: 3, login: "neu", name: null, avatar: null });
  db.setRepos(neu.id, [{ role: "manage", repo_id: 3, installation_id: 9, account: "acme", full_name: "acme/new", private: false, default_branch: "main" }]);
  const { token } = db.createToken(neu.id, "agent");
  db.setSetting("orchestrator", JSON.stringify({ kind: "ssh", parallel: 2, why: "", instance: "i", beat: new Date().toISOString() }));

  // Claude Code needs a key: the agent sends the person to Settings, never asks for it.
  db.setAgent(neu.id, { agent: "claude" });
  assert.match((await call(token, "setup_status")).structuredContent.next, /needs a key: the person pastes it in gespann's Settings \(http:\/\/localhost:3000\/settings\); never ask for it in the chat/);
  assert.match((await call(token, "connect_tester", { tester: "claude" })).content[0].text, /tester: codex, copilot, grok/);
  // An agent that cannot run gives way to the one signing in.
  setTimeout(() => db.setKeyAgent(neu.id, "copilot", { login: JSON.stringify({ url: "https://github.com/login/device", code: "WXYZ-1234", lines: "" }) }), 50);
  const copilot = (await call(token, "connect_tester", { tester: "copilot" })).structuredContent;
  assert.deepEqual([copilot.code, copilot.in_use], ["WXYZ-1234", true]);
  assert.equal(db.agent(neu.id)?.agent, "copilot");

  // A connected Codex stays the tester when Grok signs in too.
  db.setAgent(neu.id, { agent: "codex" });
  db.setCodex(neu.id, { codex_state: "connected" });
  setTimeout(() => db.setKeyAgent(neu.id, "grok", { login: JSON.stringify({ url: "https://accounts.x.ai/device", code: "QRST-5678", lines: "" }) }), 50);
  const grok = (await call(token, "connect_tester", { tester: "grok" })).structuredContent;
  assert.deepEqual([grok.code, grok.in_use, db.agent(neu.id)?.agent], ["QRST-5678", false, "codex"]);
  assert.match(grok.note, /stays Codex \(ChatGPT plan\)/);
  assert.match(grok.next, /call connect_tester with tester grok again/, "setup_status would show only the Codex in use");
  assert.equal((await call(token, "connect_tester")).structuredContent.state, "connected");

  // A failed sign-in says so with the CLI's output.
  db.setKeyAgent(neu.id, "grok", { login_state: "failed", login: JSON.stringify({ url: null, code: null, lines: "grok: network unreachable" }) });
  db.setKeyAgent(neu.id, "grok", { login_state: "pending" });
  setTimeout(() => db.setKeyAgent(neu.id, "grok", { login_state: "failed" }), 50);
  const failed = await call(token, "connect_tester", { tester: "grok" });
  assert.ok(failed.isError);
  assert.match(failed.content[0].text, /sign-in failed.*\n.*network unreachable/s);
});

test("MCP setup: a sign-in or token from before the setup tools reads and reruns, but changes nothing until the person allows it again", async () => {
  const { db, tobi, call } = setup(GH);
  const { token } = db.createToken(tobi.id, "old");
  db.sql.prepare("update api_tokens set setup = 0").run();
  assert.equal((await call(token, "setup_status")).isError, undefined, "reading the setup is fine");
  for (const [name, args] of [["add_project", { repo: "acme/shop" }], ["connect_tester", {}], ["prepare_project", { project: "acme/shop" }], ["start_pr_testing", { project: "acme/shop" }]] as const) {
    const r = await call(token, name, args);
    assert.ok(r.isError, name);
    assert.match(r.content[0].text, /allowed before agents could set gespann up.*Sign in to gespann again/, name);
  }
  assert.equal(db.jobs(db.projectByRepoId(1)!.id).filter((j) => j.kind === "setup").length, 0);
  // A new sign-in or token is allowed to.
  const { token: fresh } = db.createToken(tobi.id, "new");
  db.setCodex(tobi.id, { codex_state: "connected" });
  assert.equal((await call(fresh, "prepare_project", { project: "acme/shop" })).structuredContent.started, true);
});

test("OAuth scopes restrict discovery and calls, survive refresh, and preserve legacy grants", async () => {
  const { db, server, tobi, shop, run, rpc, call } = setup(new FakeGithub());
  const base = "http://localhost:3000";
  const cookie = { Cookie: "gs=scope-session" };
  db.createSession("scope-session", tobi.id);
  db.updateProject(shop, { active: 0, setup: "ready" });
  const redirect = "http://localhost:50000/callback";
  const register = async (client_name: string, scope?: string) => {
    const res = await server.request("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name, redirect_uris: [redirect], token_endpoint_auth_method: "none", scope }),
    });
    assert.equal(res.status, 201);
    return await res.json() as { client_id: string; scope: string };
  };
  const { client_id } = await register("Codex");
  const verifier = "v".repeat(50);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const fields = { client_id, redirect_uri: redirect, response_type: "code", code_challenge: challenge, code_challenge_method: "S256" };
  const ask = (extra: Record<string, string> = {}) => server.request(`/oauth/authorize?${new URLSearchParams({ ...fields, ...extra })}`, { headers: cookie });
  const form = (path: string, data: Record<string, string>) => server.request(path, { method: "POST", headers: cookie, body: new URLSearchParams(data) });
  const approve = (csrf: string, extra: Record<string, string> = {}) => form("/oauth/authorize", { ...fields, ...extra, csrf, decision: "allow" });
  const exchange = async (data: Record<string, string>) => {
    const res = await form("/oauth/token", { client_id, resource: `${base}/mcp`, ...data });
    return { status: res.status, body: await res.json() as { access_token: string; refresh_token: string; scope: string; error?: string } };
  };
  const grant = async (consent: Response, extra: Record<string, string> = {}, tokenScope?: string) => {
    assert.equal(consent.status, 200);
    const page = await consent.text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1] ?? "";
    const yes = await approve(csrf, extra);
    assert.equal(yes.status, 302);
    const code = new URL(yes.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const result = await exchange({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: extra.client_id ?? client_id, ...(tokenScope ? { scope: tokenScope } : {}) });
    assert.equal(result.status, 200);
    return result;
  };
  const refresh = (token: string, scope?: string) => exchange({ grant_type: "refresh_token", refresh_token: token, ...(scope ? { scope } : {}) });

  assert.equal((await ask({ scope: "read delete" })).status, 400);
  const defaultPage = await ask();
  assert.match(await defaultPage.clone().text(), /Read and write access/);
  const defaultGrant = await grant(defaultPage);
  assert.equal(defaultGrant.body.scope, "read write");
  assert.equal((await call(defaultGrant.body.access_token, "start_pr_testing", { project: shop })).structuredContent.testing_prs, true);
  assert.equal(db.project(shop)?.active, 1);

  const restricted = await register("Codex read-only", "read");
  const restrictedAsk = { client_id: restricted.client_id };
  assert.equal(restricted.scope, "read");
  assert.equal((await ask({ ...restrictedAsk, scope: "read write" })).status, 400);
  assert.equal((await grant(await ask(restrictedAsk), restrictedAsk)).body.scope, "read", "default to the client's registered scope");
  const readAsk = { scope: "read" };
  const readPage = await ask(readAsk);
  const readConsent = await readPage.clone().text();
  assert.match(readConsent, /Read-only access/);
  assert.doesNotMatch(readConsent, /Rerun a pull request|Set gespann up:/);
  const readCsrf = /name="csrf" value="([^"]+)"/.exec(readConsent)?.[1] ?? "";
  assert.equal((await approve(readCsrf, { scope: "read write" })).status, 400, "a read consent cannot be used to grant write");
  const read = await grant(readPage, readAsk);
  assert.equal(read.body.scope, "read");
  assert.equal((await call(read.body.access_token, "list_projects")).structuredContent.projects.length, 1);
  const writeCalls = {
    rerun: { run_id: run },
    add_project: { repo: "acme/shop" },
    connect_tester: {},
    prepare_project: { project: shop },
    start_pr_testing: { project: shop },
  };
  const allTools = (await rpc(defaultGrant.body.access_token, "tools/list")).body?.result.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
  assert.deepEqual(allTools.filter((tool) => !tool.annotations.readOnlyHint).map((tool) => tool.name).sort(), Object.keys(writeCalls).sort());
  const readTools = (await rpc(read.body.access_token, "tools/list")).body?.result.tools as { name: string }[];
  for (const [name, args] of Object.entries(writeCalls)) {
    const refused = await call(read.body.access_token, name, args);
    assert.equal(refused.isError, true, name);
    assert.match(refused.content[0].text, /write scope/, name);
    assert.ok(!readTools.some((tool) => tool.name === name), name);
  }
  assert.equal((await refresh(read.body.refresh_token, "read write")).body.error, "invalid_scope");
  const readRenewed = await refresh(read.body.refresh_token);
  assert.equal(readRenewed.body.scope, "read");
  assert.match((await call(readRenewed.body.access_token, "rerun", { run_id: run })).content[0].text, /write scope/);

  const writeOnly = await register("Codex write scope", "write");
  assert.equal(writeOnly.scope, "read write");
  const aliasAsk = { client_id: writeOnly.client_id, scope: "write" };
  const aliasGrant = await grant(await ask(aliasAsk), aliasAsk, "write");
  assert.equal(aliasGrant.body.scope, "read write");
  assert.equal((await call(aliasGrant.body.access_token, "start_pr_testing", { project: shop })).structuredContent.testing_prs, true);

  const writeAsk = { scope: "read write" };
  const writePage = await ask(writeAsk);
  assert.match(await writePage.clone().text(), /Rerun a pull request/);
  const write = await grant(writePage, writeAsk);
  assert.equal(write.body.scope, "read write");
  assert.equal((await call(write.body.access_token, "start_pr_testing", { project: shop })).structuredContent.testing_prs, true);
  assert.equal((await call(write.body.access_token, "rerun", { run_id: run })).structuredContent.started, true);
  const narrowed = await refresh(write.body.refresh_token, "read");
  assert.equal(narrowed.body.scope, "read");
  assert.match((await call(narrowed.body.access_token, "rerun", { run_id: run })).content[0].text, /write scope/);

  const legacy = await grant(await ask(writeAsk), writeAsk);
  db.sql.prepare("update api_tokens set oauth_scope = null where id = (select max(id) from api_tokens)").run();
  assert.equal((await call(legacy.body.access_token, "start_pr_testing", { project: shop })).structuredContent.testing_prs, true);
  const legacyRenewed = await refresh(legacy.body.refresh_token);
  assert.equal(legacyRenewed.body.scope, "read write");
  assert.equal((await call(legacyRenewed.body.access_token, "start_pr_testing", { project: shop })).structuredContent.testing_prs, true);
  db.sql.prepare("update api_tokens set setup = 0 where id = (select max(id) from api_tokens)").run();
  const legacyBeforeSetup = await refresh(legacyRenewed.body.refresh_token);
  assert.equal((await call(legacyBeforeSetup.body.access_token, "start_pr_testing", { project: shop })).isError, true);
  assert.equal((await call(legacyBeforeSetup.body.access_token, "rerun", { run_id: run })).structuredContent.started, false, "legacy rerun access still follows the queued run");
});

test("MCP project writes respect the repository role even with a setup-enabled token", async () => {
  const { db, tobi, eve, shop, run, call } = setup(GH);
  const repo = db.repos(tobi.id)[0]!;
  const { token } = db.createToken(eve.id, "agent");
  for (const role of ["read", "run", "manage"] as const) {
    db.setRepos(eve.id, [{ ...repo, role }, { ...repo, repo_id: 3, full_name: "acme/new", role }]);
    const cases = [
      ["add_project", { repo: "acme/new" }, role !== "manage"],
      ["prepare_project", { project: shop }, role !== "manage"],
      ["start_pr_testing", { project: shop }, role !== "manage"],
      ["rerun", { run_id: run }, role === "read"],
      ["rerun", { repo: repo.full_name, pr: 7 }, role === "read"],
    ] as const;
    for (const [name, args, denied] of cases) {
      const result = await call(token, name, args);
      assert.equal(/GitHub (write access|repository admin)/.test(result.content[0].text), denied, `${role} ${name}: ${result.content[0].text}`);
    }
  }
});

test("MCP get_run exposes recipe_patch and blocked gap, and get_run_file serves recipe-patch.diff", async () => {
  const { db, dataDir, tobi, run, server, call } = setup(GH);
  const { token } = db.createToken(tobi.id, "agent");
  const patch = "diff --git a/.gespann/verify.yml b/.gespann/verify.yml\n--- a/.gespann/verify.yml\n+++ b/.gespann/verify.yml\n@@ -1 +1,2 @@\n name: demo\n+fake: true\n";
  writeFileSync(join(dataDir, "runs", String(run), "recipe-patch.diff"), patch);
  db.updateRun(run, {
    status: "done",
    outcome: "BLOCKED",
    files: JSON.stringify(["recipe-patch.diff"]),
    verdict: JSON.stringify({
      outcome: "BLOCKED",
      problems: [],
      verdict: { verdict: "BLOCKED", summary: "s", checks: [{ expect: "Docs-only PR skips", observed: "no fixture", result: "blocked", fix: "Add docs-only demo PR", gap: "setup" }], proof: [] },
    }),
  });
  const got = (await call(token, "get_run", { run_id: run })).structuredContent;
  assert.equal(got.recipe_patch.file, "recipe-patch.diff");
  assert.match(got.recipe_patch.url, /\/proof\/[0-9a-f]{32}\/recipe-patch\.diff$/);
  assert.equal(got.issues[0].gap, "setup");

  const file = await call(token, "get_run_file", { run_id: run, file: "recipe-patch.diff" });
  assert.equal(file.content[0].text, patch);

  const r = db.run_(run)!;
  // The link needs a signed-in viewer of the project; agents read the patch with get_run_file above.
  assert.equal((await server.request(`/proof/${r.token}/recipe-patch.diff`)).status, 404);
  db.createSession("t".repeat(64), tobi.id);
  const httpRes = await server.request(`/proof/${r.token}/recipe-patch.diff`, { headers: { Cookie: `gs=${"t".repeat(64)}` } });
  assert.equal(httpRes.status, 200);
  assert.match(httpRes.headers.get("content-type") ?? "", /^text\/plain/);
  assert.equal(await httpRes.text(), patch);
});

test("get_run's wait: this project's usual run time and when to ask again, without gh", () => {
  const now = Date.parse("2026-12-07T12:00:00Z");
  const created = new Date(now - 10 * 60_000).toISOString();
  assert.equal(waitHint([20], { status: "done", created }, now), null, "only while queued or running");
  const none = waitHint([], { status: "running", created }, now)!;
  assert.deepEqual([none.usual_minutes, none.elapsed_minutes, none.ask_again_in_minutes], [null, 10, 5]);
  assert.match(none.how, /usually take 15 to 40 minutes/);
  const known = waitHint([30, 25, 35, 28], { status: "running", created }, now)!;
  assert.deepEqual([known.usual_minutes, known.ask_again_in_minutes], [29, 10], "median 29, 19 left: ask again in at most 10");
  assert.equal(waitHint([12, 12, 12], { status: "running", created }, now)!.ask_again_in_minutes, 3, "nearly done: at least 3");
  assert.equal(waitHint([18], { status: "running", created }, now)!.usual_minutes, 18, "one finished run is enough for an estimate");
  assert.match(waitHint([], { status: "running", created }, now, "get_run with run_id 7", false)!.how, /^Runs usually take 15 to 40 minutes\. Wait 5 minutes, then call get_run with run_id 7 once\./, "lite publishes no PR check to watch");
  assert.doesNotMatch(known.how, /gh /);
  assert.doesNotMatch(SKILL_MD, /gh pr checks/);
  assert.match(SKILL_MD, /ask_again_in_minutes/);
});

test("MCP get_run summarizes finished spans under 1 s while keeping longer, unfinished and warning spans", async () => {
  const { db, server, tobi, shop, call } = setup();
  const { token } = db.createToken(tobi.id, "x");
  const id = db.createRun({ project_id: shop, pr: 11, title: "Spans", head: "7".repeat(40), base: "b".repeat(40), base_ref: "main", token: "7".repeat(32) });
  db.updateRun(id, { status: "running", started: "2026-12-01T12:00:00.000Z" });
  db.sql.prepare("delete from run_spans where run_id = ?").run(id);
  const ins = db.sql.prepare("insert into run_spans(run_id,attempt,source_key,phase,detail,started,ended,elapsed_ms,outcome) values(?,1,?,?,?,?,?,?,?)");
  ins.run(id, "short", "Prepare step", "Detect tool", 1000, 1040, 40, "ok");
  ins.run(id, "long", "Check", "Checkout flow", 2000, 4000, 2000, "ok");
  ins.run(id, "open", "Screenshot", "Cart view", 5000, null, null, null);

  const running = (await call(token, "get_run", { run_id: id })).structuredContent;
  assert.deepEqual(running.spans.map((s: { phase: string }) => s.phase), ["Check", "Screenshot"]);
  assert.deepEqual(running.spans_under_1s, { count: 1, elapsed_ms: 40 });

  // Web API keeps every span, including short finished ones.
  db.createSession("s".repeat(64), tobi.id);
  const web = (await (await server.request(`/api/runs/${id}`, { headers: { Cookie: `gs=${"s".repeat(64)}` } })).json()) as { spans: { phase: string }[] };
  assert.deepEqual(web.spans.map((s) => s.phase), ["Prepare step", "Check", "Screenshot"]);

  // A finished run with an incomplete timeline still keeps the Timing incomplete warning.
  db.updateRun(id, { status: "done", outcome: "PASS", finished: "2026-12-01T12:01:00.000Z" });
  const done = (await call(token, "get_run", { run_id: id })).structuredContent;
  assert.deepEqual(done.spans.map((s: { phase: string }) => s.phase), ["Check", "Screenshot", "Timing incomplete"]);
  assert.deepEqual(done.spans_under_1s, { count: 1, elapsed_ms: 40 });

  // When no short finished span is omitted, spans_under_1s is omitted.
  db.sql.prepare("delete from run_spans where run_id = ? and source_key = 'short'").run(id);
  const noneShort = (await call(token, "get_run", { run_id: id })).structuredContent;
  assert.equal(noneShort.spans_under_1s, undefined);
});

test("MCP connect_tester records login_request for the orchestrator and enforces sign-in limits", async () => {
  const { db, tobi } = setup(GH);
  db.setCodex(tobi.id, { codex_state: "none", codex_login_request: null });
  const deps = {
    resolveGrant: async () => undefined,
    db,
    dataDir: "/tmp",
    baseUrl: "http://localhost:3000",
    orchestratorUp: () => true,
    signInWaitMs: 10,
    signInLimits: { hour: 2, day: 5 },
  };
  const callTool = (args: Record<string, unknown>) =>
    mcpRespond({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "connect_tester", arguments: args } }, { userId: tobi.id, setup: true }, deps) as Promise<{ result: { isError?: boolean; content: { text: string }[] } }>;

  await callTool({ tester: "codex" });
  const codexRow = db.sql.prepare("select codex_state, codex_login_request from users where id = ?").get(tobi.id) as { codex_state: string; codex_login_request: string | null };
  assert.equal(codexRow.codex_state, "pending");
  assert.ok(codexRow.codex_login_request, "codex_login_request must be set so the running orchestrator claims the sign-in");

  // Calling again while the same request is still pending does not consume another start.
  await callTool({ tester: "codex" });
  const startsAfterRepeat = (db.sql.prepare("select count(*) n from sign_in_starts where user_id = ?").get(tobi.id) as { n: number }).n;
  assert.equal(startsAfterRepeat, 1);

  await callTool({ tester: "copilot" });
  const copilotRow = db.sql.prepare("select copilot_login_state, copilot_login_request from users where id = ?").get(tobi.id) as { copilot_login_state: string; copilot_login_request: string | null };
  assert.equal(copilotRow.copilot_login_state, "pending");
  assert.ok(copilotRow.copilot_login_request, "copilot_login_request must be set for the orchestrator");

  // Third distinct start within the hourly limit of 2 is rejected without switching active agent.
  db.setAgent(tobi.id, { agent: "claude" });
  const limited = await callTool({ tester: "grok" });
  assert.equal(limited.result.isError, true);
  assert.match(limited.result.content[0]?.text ?? "", /You started 2 sign-ins in the last hour/);
  assert.equal(db.agent(tobi.id)?.agent, "claude", "rate-limited sign-in must not switch the active agent");
});
