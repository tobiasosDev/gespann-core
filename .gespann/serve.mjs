import { execFileSync } from "node:child_process";
import { createCipheriv, createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { getRequestListener } from "/app/node_modules/@hono/node-server/dist/index.mjs";
import { createApp, githubApp } from "/app/dist/server/app.js";
import { loadConfig } from "/app/dist/server/config.js";
import { Db } from "/app/dist/server/db.js";
import { parseRecipe } from "/app/dist/verify/recipe.js";
import { enableModelLog, modelLog } from "./fixture-codex-model.mjs";
import { createGithubFixture, githubAppSettings, guest, legacyWriter, repoAccess, retentionPulls, user } from "./github-fixture.mjs";
import { advanceDemoMain, compareDemo, createFixtureRepos, demoFile, demoMain, fixtureCoreRevision, pushDemoHead, pushScanHead } from "./fixture-git.mjs";
import { mediaFixture } from "./fixture-media.mjs";
import { fixtureRecipe } from "./fixture-access.mjs";
import { redisDemo } from "./fixture-setup.mjs";
import { storedChecks } from "./fixture-ci.mjs";
import { cloudEnabled, cloudPath, cloudResponse, cloudSite } from "./jira-cloud-fixture.mjs";
import { createLinearFixture } from "./linear-fixture.mjs";
import { openRouterFixtureFetch } from "./openrouter-fixture.mjs";

const origin = new URL(process.env.ACCEPTANCE_URL);
const routing = process.env.ACCEPTANCE_ROUTING_PROFILE === "1";
const openRouter = process.env.ACCEPTANCE_OPENROUTER === "1";
const webhookReceiverOrigin = process.env.ACCEPTANCE_WEBHOOK_URL && new URL(process.env.ACCEPTANCE_WEBHOOK_URL).origin;
let linearFixture;
async function fixtureFetch(input, init = {}) {
  const url = new URL(input);
  if (url.origin === webhookReceiverOrigin) return fetch(input, init);
  if (cloudEnabled && url.origin === cloudSite) return cloudResponse(url, init.headers);
  if (url.origin === "https://fixture-images.gespann.invalid" && ["/target.png", "/before.png"].includes(url.pathname)) {
    if (process.env.GITHUB_COMPARE_TOKEN) return fetch(input, init);
    return new Response(readFileSync(`/acceptance/reference-${url.pathname.slice(1)}`), { headers: { "content-type": "image/png" } });
  }
  if (process.env.ACCEPTANCE_JIRA === "1" && url.pathname.startsWith("/fixture/jira/rest/api/2/")) {
    if (process.env.JIRA_API_TOKEN) return Response.json({ errorMessages: ["Use your real Jira address in a keyed run"] }, { status: 401 });
    if (new Headers(init.headers).get("authorization") !== "Bearer gespann-jira-fixture-token") return Response.json({ errorMessages: ["Invalid token"] }, { status: 401 });
    if (url.pathname.endsWith("/myself")) return Response.json({ displayName: "Acceptance Tester" });
    if (url.pathname.endsWith("/serverInfo")) return Response.json({ serverTitle: "Acceptance Jira", deploymentType: "Server" });
    if (url.pathname.endsWith("/issue/FIX-42")) return Response.json({ key: "FIX-42", fields: { summary: "Make release notes discoverable", description: "Show a Release notes link to /release-notes on the demo home page." } });
    return Response.json({ errorMessages: ["Issue does not exist"] }, { status: 404 });
  }
  const confluenceApi = url.hostname.endsWith(".atlassian.net") && url.pathname.startsWith("/wiki/api/v2/");
  if (process.env.JIRA_API_TOKEN && (url.pathname.includes("/rest/api/2/") || confluenceApi)) {
    const headers = new Headers(init.headers);
    if (headers.get("authorization")?.startsWith("Basic ")) {
      const user = Buffer.from(headers.get("authorization").slice(6), "base64").toString().split(":")[0];
      headers.set("authorization", `Basic ${Buffer.from(`${user}:${process.env.JIRA_API_TOKEN}`).toString("base64")}`);
    } else headers.set("authorization", `Bearer ${process.env.JIRA_API_TOKEN}`);
    return fetch(input, { ...init, headers });
  }
  if (url.href === "https://api.linear.app/graphql") {
    if (process.env.LINEAR_API_KEY) {
      const headers = new Headers(init.headers);
      headers.set("Authorization", process.env.LINEAR_API_KEY);
      return fetch(input, { ...init, headers });
    }
    return linearFixture.fetch(init);
  }
  if (url.origin === "https://openrouter.ai") return openRouterFixtureFetch(input, init);
  // First-time GitHub App setup: GitHub turns the manifest code into the new app's id, key and secrets.
  if (url.origin === "https://api.github.com" && /^\/app-manifests\/[^/]+\/conversions$/.test(url.pathname)) {
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
    const { appId, slug, webhookSecret, clientId, clientSecret } = githubAppSettings;
    return Response.json({ id: Number(appId), slug, pem, webhook_secret: webhookSecret, client_id: clientId, client_secret: clientSecret }, { status: 201 });
  }
  const token = new Headers(init.headers).get("authorization");
  if (url.href === "https://api.github.com/user") {
    if (process.env.COPILOT_GITHUB_TOKEN) {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${process.env.COPILOT_GITHUB_TOKEN}`);
      return fetch(input, { ...init, headers });
    }
    return Response.json(token === "Bearer github_pat_gespann_fixture_token_0123456789" ? { login: "acceptance-tester" } : { message: "Bad credentials" }, { status: token === "Bearer github_pat_gespann_fixture_token_0123456789" ? 200 : 401 });
  }
  if (url.href === "https://api.x.ai/v1/api-key") {
    return Response.json(token === "Bearer xai-gespann_fixture_key_0123456789" ? { name: "acceptance fixture", api_key_blocked: false, api_key_disabled: false } : { error: "Bad credentials" }, { status: token === "Bearer xai-gespann_fixture_key_0123456789" ? 200 : 401 });
  }
  throw new Error(`Unexpected provider fixture URL: ${url.origin}${url.pathname}`);
}
const escapeHtml = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
// Fake xAI token endpoint: the orchestrator refreshes the fixture Grok sign-in here (XAI_TOKEN_URL).
const xaiRefreshes = [];
async function xaiRefresh(request) {
  const form = new URLSearchParams(await request.text());
  const ok = form.get("grant_type") === "refresh_token" && !!form.get("refresh_token")?.startsWith("fixture-refresh-token");
  xaiRefreshes.push({ at: new Date().toISOString(), ok });
  if (!ok) return Response.json({ error: "invalid_grant", error_description: "unknown refresh token" }, { status: 400 });
  return Response.json({ access_token: "fixture-access-token", refresh_token: `fixture-refresh-token-${xaiRefreshes.length}`, expires_in: 21600, token_type: "Bearer" });
}
const showModelLog = process.env.ACCEPTANCE_CODEX_MODEL === "1" || process.env.ACCEPTANCE_CI_SCOPE === "1" || openRouter;
if (!/^http:\/\/127\.0\.0\.[123]:\d+$/.test(origin.origin)) throw new Error("Expected a loopback acceptance URL");
if (showModelLog) enableModelLog();
// Production validates an HTTPS origin. This copy uses HTTP solely on host loopback.
/** @type {ReturnType<typeof loadConfig> & {worker?: string, sandboxProvider?: string, maxParallel?: number}} */
const config = loadConfig({
  ...process.env,
  NODE_ENV: process.env.NODE_ENV,
  JIRA_ALLOW_PRIVATE: process.env.JIRA_API_TOKEN ? "0" : "1",
  DATA_DIR: process.env.DATA_DIR,
  BASE_URL: origin.origin.replace("http:", "https:"),
  ADMIN_TOKEN: "gespann-fixture-admin",
  ALLOWED_USERS: process.env.ALLOWED_USERS,
  GESPANN_REF: fixtureCoreRevision(),
  SANDBOX_PROVIDER: process.env.SANDBOX_PROVIDER,
  MAX_PARALLEL_JOBS: process.env.MAX_PARALLEL_JOBS,
});
config.baseUrl = origin.origin;

let serverModule = null;
if (config.serverModule) {
  const { loadServerModule } = await import("/app/dist/server/extension.js");
  serverModule = await loadServerModule(config.serverModule);
  if (serverModule) console.log(JSON.stringify({ level: "info", message: `server module: ${serverModule.name}` }));
  // As dist/server/main.js does on revisions whose server module can add building blocks: the worker takes them from here.
  if (existsSync("/app/dist/verify/blocks.js")) {
    const { publishBlocks } = await import("/app/dist/verify/blocks.js");
    publishBlocks(config.dataDir, serverModule?.blocks ?? []);
  }
}

const commits = createFixtureRepos();
/** @type {Db & {requeueStale?: () => unknown, failPendingLogins?: () => void, failInterrupted?: () => void}} */
const db = new Db(config.dbPath);
const rustOnly = process.env.ACCEPTANCE_RUST_ONLY === "1";
const external = rustOnly || config.worker === "external";
const worker = external ? null : await import("/app/dist/server/worker.js");
const recovery = typeof db.requeueStale === "function" && typeof worker?.STALE_MS === "number";
if (!external) {
  if (recovery) db.failPendingLogins();
  else db.failInterrupted?.();
}
if (!db.setting("github_app")) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  db.setSetting("github_app", JSON.stringify({
    ...githubAppSettings, privateKey: privateKey.export({ type: "pkcs8", format: "pem" }),
  }));
}
// main.ts seals a GitHub App row from before sealing; the fixture owns startup, so it does the same.
const appModule = await import("/app/dist/server/app.js");
appModule.sealStoredGithubApp?.(config, db);
linearFixture = createLinearFixture(origin.origin, join(config.dataDir, "fixture-linear.json"));
const githubFixture = createGithubFixture(config.baseUrl, commits, join(config.dataDir, "fixture-github.json"), { compareDemo, demoFile });
const github = githubFixture.github(githubApp(config, db));
let pool;
let sandboxes;
if (!external) {
  if (routing) {
    const { createPool } = await import("/app/dist/server/provider.js");
    pool = await createPool(config);
  } else if (config.sandboxProvider) {
    const { createSandboxes } = await import("/app/dist/server/provider.js");
    sandboxes = await createSandboxes(config);
    if (!sandboxes) throw new Error(`No sandbox provider loaded for ${config.sandboxProvider}`);
  } else {
    const { FixtureSandboxes } = await import("./sandboxes.mjs");
    sandboxes = new FixtureSandboxes("docker");
  }
}

function fixtureCodexAuth() {
  // Match the persisted credential format opened by the production orchestrator.
  const key = createHash("sha256").update(`gespann-codex-auth:${config.sessionSecret}`).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const auth = process.env.CODEX_AUTH_JSON || JSON.stringify({ fixture: true, last_refresh: "2000-01-01T00:00:00Z", tokens: { access_token: "fixture.eyJleHAiOjF9.fixture", refresh_token: "fixture-refresh-token", account_id: "fixture-account" } });
  const body = Buffer.concat([cipher.update(auth, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64")).join(".");
}

async function seedProject(account, repo, kits = []) {
  if (db.projectByRepoId(repo.repo_id)) return;
  const owner = db.upsertUser({ github_id: account.id, login: account.login, name: account.name, avatar: account.avatar_url });
  db.setRepos(owner.id, repoAccess);
  db.setCodex(owner.id, {
    codex_state: "connected", codex_account: "Local Codex fixture", codex_auth: fixtureCodexAuth(),
  });
  let recipe = fixtureRecipe(kits);
  // Older revisions still use the recipe mode to gate failed runs.
  if (repo.repo_id === repoAccess[0].repo_id && !Object.hasOwn(parseRecipe(recipe), "mode")) {
    recipe = `mode: gate\n${recipe}`;
  }
  const projectId = db.createProject({
    owner_id: owner.id, installation_id: repo.installation_id, repo: repo.full_name,
    repo_id: repo.repo_id, default_branch: repo.default_branch,
  });
  let provision;
  if (routing || external) {
    // Seed the recipe bundle the worker restores when it first allocates a sandbox.
    const dir = join(config.dataDir, "projects", String(projectId));
    mkdirSync(dir, { recursive: true });
    const seed = join(dir, "verify.yml");
    writeFileSync(seed, recipe);
    try {
      execFileSync("tar", [
        "-czf", join(dir, "recipe.tgz"), "-C", dir,
        "--transform=s,^verify.yml$,project/verify.yml,", "verify.yml",
      ]);
    } finally {
      rmSync(seed, { force: true });
    }
    provision = { bundle: 1 };
  } else {
    const { id } = await sandboxes.create({ name: "gespann-acceptance-demo", purpose: "project" });
    await sandboxes.writeFile(id, join(sandboxes.home(id), "gespann", "project", "verify.yml"), recipe);
    provision = { sandbox_id: id };
  }
  db.updateProject(projectId, {
    active: 1, gate: 0, setup: "ready", ...provision,
    recipe,
    criteria: process.env.ACCEPTANCE_CI_SCOPE === "1" && repo.repo_id === repoAccess[0].repo_id
      ? storedChecks : "Open the demo page and check that its heading reads Demo PR #42.",
    notes: "This is a seeded demo project. Its recipe starts the local HTML page." + (kits.includes("redis") ? " The Redis block answers before setup finishes and is removed at teardown." : ""),
  });
}
await seedProject(user, repoAccess[0]);
// Seed the persisted state of a pre-upgrade browser session before its first project request.
let upgradeSession;
if (typeof db.unknownGrant === "function") {
  const member = db.upsertUser({ github_id: legacyWriter.id, login: legacyWriter.login, name: legacyWriter.name, avatar: null });
  db.setRepos(member.id, [{ ...repoAccess[0], role: null }]);
  upgradeSession = randomBytes(32).toString("hex");
  db.createSession(upgradeSession, member.id);
}

// Only revisions with releases understand this historical merged test.
if (existsSync("/app/dist/server/releases.js")) {
  const project = db.projectByRepoId(repoAccess[0].repo_id);
  if (!db.sql.prepare("select 1 from pulls where project_id = ? and pr = 41").get(project.id)) {
    const at = "2026-11-20T12:00:00.000Z";
    const summary = "The demo page now shows a clear welcome heading.";
    // Older revisions ignore the words and moments for the top of the run page.
    const verdict = {
      verdict: {
        verdict: "PASS", summary, headline: "Visitors now see a welcome heading", lead: "Before, the demo page started without a title.",
        changes: [{ title: "The demo page greets its visitors", detail: "The heading reads “Welcome to the demo”.", checks: ["heading"] }, { title: "The heading is translated" }],
        checks: [{ id: "heading", expect: "The demo page shows its welcome heading.", observed: summary, result: "pass", focus: true, proof: ["welcome.png"], area: [120, 60, 520, 160] }], proof: ["welcome.png"],
      }, outcome: "PASS", problems: [],
    };
    const progress = { at: {}, attempt: 1, checks: [], now: [], chapters: [{ id: "heading", expect: "The demo page shows its welcome heading.", ms: 1000 }] };
    const result = db.sql.prepare("insert into runs (project_id, pr, title, head, base, base_ref, status, outcome, verdict, progress, token, files, created, started, finished) values (?, 41, ?, ?, ?, 'main', 'done', 'PASS', ?, ?, ?, ?, ?, ?, ?)").run(project.id, "Show a welcome heading", commits.head, commits.base, JSON.stringify(verdict), JSON.stringify(progress), randomBytes(16).toString("hex"), JSON.stringify(["welcome.png", "change.mp4"]), at, at, at);
    db.setPrClosed(project.id, 41, { at, merged: true, title: "Show a welcome heading" });
    const dir = join(config.dataDir, "runs", String(result.lastInsertRowid));
    mkdirSync(dir, { recursive: true });
    const page = join(dir, "welcome.html");
    writeFileSync(page, '<!doctype html><html><head><meta charset="utf-8"><title>Demo</title><style>body{font:20px system-ui;margin:4rem;color:#172033}main{max-width:700px;margin:auto}h1{font-size:2.5rem}</style></head><body><main><h1>Welcome to the demo</h1><p>Explore the latest improvements.</p></main></body></html>');
    try {
      execFileSync("chromium", ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--disable-background-networking", "--no-first-run", `--user-data-dir=${join(dir, "chrome")}`, "--window-size=1000,650", `--screenshot=${join(dir, "welcome.png")}`, `file://${page}`], { stdio: "ignore", timeout: 15000 });
    } finally {
      rmSync(page, { force: true });
      rmSync(join(dir, "chrome"), { recursive: true, force: true });
    }
    const projectDir = join(config.dataDir, "projects", String(project.id));
    mkdirSync(projectDir, { recursive: true });
    copyFileSync(join(dir, "welcome.png"), join(projectDir, "setup-proof.png"));
    execFileSync("ffmpeg", ["-loglevel", "error", "-nostdin", "-y", "-loop", "1", "-framerate", "10", "-i", join(dir, "welcome.png"), "-t", "2", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", "-movflags", "+faststart", join(dir, "change.mp4")]);
  }
}

// Only revisions with the separate merged retention limit can exercise these cases.
if (existsSync("/app/dist/server/retention.js") && Object.hasOwn(config, "mediaRetentionMergedDays") && existsSync("/app/dist/server/releases.js")) {
  const project = db.projectByRepoId(repoAccess[0].repo_id);
  const source = db.sql.prepare("select id, verdict from runs where project_id = ? and pr = 41").get(project.id);
  if (!source || typeof source.verdict !== "string") throw new Error("The retention fixture has no seed verdict.");
  for (const pull of retentionPulls) {
    if (db.sql.prepare("select 1 from runs where project_id = ? and pr = ?").get(project.id, pull.number)) continue;
    const files = ["welcome.png", "change.mp4", "verdict.json"];
    const result = db.sql.prepare("insert into runs (project_id, pr, title, head, base, base_ref, status, outcome, verdict, token, files, created, started, finished) values (?, ?, ?, ?, ?, 'main', 'done', 'PASS', ?, ?, ?, ?, ?, ?)").run(project.id, pull.number, pull.title, commits.head, commits.base, source.verdict, randomBytes(16).toString("hex"), JSON.stringify(files), pull.closed_at, pull.closed_at, pull.closed_at);
    db.setPrClosed(project.id, pull.number, { at: pull.closed_at, merged: pull.merged, title: pull.title });
    const dir = join(config.dataDir, "runs", String(result.lastInsertRowid));
    mkdirSync(dir, { recursive: true });
    for (const file of files.slice(0, 2)) copyFileSync(join(config.dataDir, "runs", String(source.id), file), join(dir, file));
    writeFileSync(join(dir, "verdict.json"), source.verdict);
  }
}

if (routing) await seedProject(guest, repoAccess[1]);
else if (process.env.ACCEPTANCE_MODULE_QUEUE === "1") await seedProject(guest, repoAccess[3]);
if (process.env.ACCEPTANCE_QUEUE_PROJECT === "1") await seedProject(user, repoAccess[2]);
const redisRepo = repoAccess.find(({ repo_id }) => repo_id === redisDemo.id);
if (redisRepo) await seedProject(user, redisRepo, ["redis"]);
for (const { id } of db.sql.prepare("select id from users where codex_state = 'connected'").all()) {
  if (typeof id === "number") db.autoSetup(id);
}

const mailer = config.mail ? (await import("/app/dist/server/mail.js")).createMailer(config.mail) : undefined;
const deps = { config, db, github: () => github, module: serverModule, mailer, fetch: fixtureFetch };
let appProviders = {};
if (!external) {
  const { startLogin } = await import("/app/dist/server/codex.js");
  if (pool) {
    const providerOf = (id) => pool.forLogin(db.user(id)?.login);
    appProviders = {
      parallel: (id) => providerOf(id)?.parallel.jobs ?? null,
      startCodexLogin: (id) => {
        const provider = providerOf(id);
        if (provider) startLogin(db, provider.sandboxes, config, id);
        return !!provider;
      },
    };
    worker.startWorker(deps, (id) => {
      const provider = providerOf(id);
      return provider ? { key: provider.spec, sandboxes: provider.sandboxes, parallel: provider.parallel.jobs } : null;
    });
  } else {
    const parallel = config.maxParallel ?? undefined;
    appProviders = { parallel, startCodexLogin: (id) => startLogin(db, sandboxes, config, id) };
    worker.startWorker({ ...deps, sandboxes }, parallel);
  }
}
const githubReady = () => !!githubApp(config, db);
const app = createApp({ ...deps, ...appProviders, githubReady });
appModule.startCiRecovery?.({ ...deps, githubReady });
if (existsSync("/app/dist/server/jobs.js")) {
  const { drainRunPublications, drainRunNotices } = await import("/app/dist/server/jobs.js");
  if (typeof drainRunPublications === "function") {
    const publishRuns = () => void drainRunPublications({ db, github: deps.github, config }).catch((err) => console.error(JSON.stringify({ level: "error", at: "publish runs", message: err.message })));
    publishRuns();
    setInterval(publishRuns, 2000).unref();
  }
  if (typeof drainRunNotices === "function") {
    const announce = () => void drainRunNotices({ db, config, module: serverModule }).catch((err) => console.error(JSON.stringify({ level: "error", at: "announce runs", message: err.message })));
    announce();
    setInterval(announce, 5000).unref();
  }
}
if (rustOnly) {
  const { capFor, priorityFor } = await import("/app/dist/server/extension.js");
  const { startPrSync } = await import("/app/dist/server/pulls.js");
  const publish = () => db.publishJobCaps((owner) => capFor(serverModule, owner)?.jobs ?? null, (owner) => priorityFor ? priorityFor(serverModule, owner) : 0);
  publish();
  setInterval(publish, 10_000).unref();
  startPrSync(deps);
}

// The fixture owns server startup, so start the same production sweep main.ts starts.
let media;
if (existsSync("/app/dist/server/retention.js")) {
  const { startMediaSweep, sweepMedia } = await import("/app/dist/server/retention.js");
  const retention = { ...deps, dataDir: config.dataDir, days: config.mediaRetentionDays, mergedDays: config.mediaRetentionMergedDays };
  startMediaSweep(retention);
  if (sweepMedia && Object.hasOwn(config, "mediaRetentionMergedDays")) {
    media = {
      ...mediaFixture(db, config.dataDir, db.projectByRepoId(repoAccess[0].repo_id), commits, "/acceptance/reference-target.png"),
      sweep: () => sweepMedia(retention),
    };
  }
}

const listener = getRequestListener(async (request) => {
  const url = new URL(request.url);
  const { pathname } = url;
  // Resume the seeded session without running the OAuth callback or refreshing grants.
  if (request.method === "GET" && pathname === "/fixture/upgrade-session" && upgradeSession) {
    return new Response(null, { status: 303, headers: {
      location: "/projects/1/runs", "cache-control": "no-store",
      "set-cookie": `gs=${upgradeSession}; Path=/; HttpOnly; SameSite=Lax`,
    } });
  }
  if (pathname === "/fixture/xai") {
    const rows = xaiRefreshes.map(({ at, ok }) => `<li>${at}: ${ok ? "refreshed" : "refused"}</li>`).join("") || "<li>none yet</li>";
    return new Response(`<!doctype html><meta charset="utf-8"><title>Fixture xAI</title><body style="font:16px system-ui;max-width:660px;margin:4rem auto"><h1>Fixture xAI token endpoint</h1><p>Grok sign-in refreshes: <strong id="refreshes">${xaiRefreshes.filter((r) => r.ok).length}</strong></p><ul>${rows}</ul></body>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  if (cloudEnabled && request.method === "GET" && pathname.startsWith(`${cloudPath}/`)) {
    return cloudResponse(new URL(cloudSite + pathname.slice(cloudPath.length) + url.search), request.headers);
  }
  if (pathname === "/fixture/reference/target.png" || pathname === "/fixture/reference/before.png") return new Response(readFileSync(`/acceptance/reference-${pathname.split("/").pop()}`), { headers: { "content-type": "image/png" } });
  if (pathname === "/fixture/jira/browse/FIX-42" && process.env.ACCEPTANCE_JIRA === "1") return new Response('<!doctype html><html><head><title>FIX-42 - Acceptance Jira</title></head><body><h1>FIX-42: Make release notes discoverable</h1><p>Show a Release notes link to /release-notes on the demo home page.</p></body></html>', { headers: { "content-type": "text/html; charset=utf-8" } });
  if (pathname === "/fixture/linear" && process.env.ACCEPTANCE_LINEAR === "1") return linearFixture.browser(request);
  const setupLink = "/setup";
  if (pathname === "/fixture/github-app") {
    if (request.method === "POST") {
      db.setSetting("github_app", "");
      return new Response(null, { status: 303, headers: { location: setupLink } });
    }
    const row = db.setting("github_app");
    const stored = !row ? "none" : row.includes("PRIVATE KEY") ? "private key in plain text" : JSON.parse(row).sealed ? "sealed" : "no private key";
    return new Response(`<!doctype html><meta charset="utf-8"><title>Fixture GitHub App</title><body style="font:16px system-ui;max-width:660px;margin:4rem auto"><h1>Fixture GitHub App</h1><p>Connected app: <strong>${githubApp(config, db)?.slug ?? "none"}</strong></p><p>Stored row: <strong id="stored">${stored}</strong></p><form method="post"><button>Forget the GitHub App</button></form><p>Forgetting it lets <a href="${setupLink}">instance Setup</a> create one again through the manifest flow.</p></body>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  if (request.method === "POST" && /^\/fixture\/github\/(organizations\/[^/]+\/)?settings\/apps\/new$/.test(pathname)) {
    const form = await request.formData();
    const name = JSON.parse(String(form.get("manifest") ?? "{}")).name ?? "gespann";
    const back = `/setup/github/created?state=${encodeURIComponent(url.searchParams.get("state") ?? "")}&code=fixture-manifest-code`;
    return new Response(`<!doctype html><meta charset="utf-8"><title>Fixture GitHub: create app</title><body style="font:16px system-ui;max-width:660px;margin:4rem auto"><h1>Create GitHub App ${escapeHtml(name)}</h1><p>Fixture GitHub received the app manifest.</p><p><a href="${back}">Create GitHub App for acceptance-tester</a></p></body>`, { headers: { "content-type": "text/html; charset=utf-8" } });
  }
  if (pathname.startsWith("/fixture/github/")) {
    return githubFixture.browser(request, { deliver: (webhook) => app.fetch(webhook), pushDemoHead, pushScanHead, demoMain, advanceDemoMain, mediaFixture: media });
  }
  const response = await app.fetch(request);
  const location = response.headers.get("location");
  if (location?.startsWith("https://github.com/")) {
    return new Response(null, { status: response.status, headers: { location: `/fixture/github/${location.slice("https://github.com/".length)}` } });
  }
  if (showModelLog && request.method === "GET" && /^\/api\/runs\/\d+$/.test(pathname) && response.ok) {
    const run = await response.clone().json();
    const evidence = modelLog(run.token);
    if (evidence) {
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      return Response.json({ ...run, log: run.log + evidence }, { status: response.status, headers });
    }
  }
  if (request.method !== "GET" || !response.headers.get("content-type")?.startsWith("text/html")) return response;

  const body = await response.text();
  const localized = pathname === "/setup"
    ? body.replaceAll('href="https://github.com/', 'href="/fixture/github/').replaceAll('action="https://github.com/', 'action="/fixture/github/')
    : body.replace("</head>", '<script src="/fixture/github/links.js" defer></script></head>');
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(localized, { status: response.status, headers });
}, { hostname: origin.host });

const browser = createServer(listener).listen("/transport/app.sock");
const listeners = [once(browser, "listening")];
if (external) {
  const internal = getRequestListener((request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/fixture/xai/token" && request.method === "POST") return xaiRefresh(request);
    if (pathname.startsWith("/fixture/codex-endpoint/")) {
      console.error("A job reached the fixture Codex endpoint.");
      return Response.json({ error: "The fixture only exercises refusal before Codex starts." }, { status: 503 });
    }
    return pathname.startsWith("/internal/") ? app.fetch(request) : new Response(null, { status: 404 });
  });
  listeners.push(once(createServer(internal).listen(config.port, "127.0.0.1"), "listening"));
}
await Promise.all(listeners);
chmodSync("/transport/app.sock", 0o666);
console.log(`Acceptance copy listening at ${config.baseUrl}`);
process.send?.({ type: "ready", recovery });
