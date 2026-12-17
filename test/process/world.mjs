import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Db } from "../../src/server/db.ts";
import { seal } from "../../src/server/openrouter.ts";
import { root, sessionSecret, start, until, workerBinary } from "./child.mjs";
import { github, repo, webhookSecret } from "./github.mjs";
import { sandbox, sandboxToken } from "./sandbox.mjs";
import { runnerSource } from "./source.mjs";

export const baseUrl = "https://gespann.example.invalid";
export const recipe = `version: 1
trigger:
  paths: ["**"]
env:
  up: "true"
  down: "true"
  url: http://127.0.0.1:4000
`;
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

export function dataDirectory() {
  const dir = mkdtempSync(join(tmpdir(), "gespann-process-"));
  return { dir, path: join(dir, "gespann.sqlite"), remove: () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) };
}

const roles = { GESPANN_CONTROL_TOKEN: "fixture-control-".repeat(3), GESPANN_CHECKOUT_TOKEN: "fixture-checkout-".repeat(3) };

/**
 * Real binaries of the previous release for mixed-version cases: an orchestrator built from origin/main, and a
 * checkout of origin/main with its runtime dependencies for the server. Without them those cases are skipped.
 */
export const previousWorker = process.env.TEST_OLD_ORCHESTRATOR;
export const previousServer = process.env.TEST_OLD_SERVER;

/** `root`: another checkout's server, e.g. the previous release's (versions.mjs). */
export function startServer(t, dir, { port = 0, githubUrl, preload, scoped, entry = process.env.TEST_GESPANN_SERVER_BIN || "src/bin.ts", serverEnv, root: cwd = root } = {}) {
  const imports = ["test/process/github-fetch.mjs", ...(preload ? [preload] : [])];
  const args = imports.flatMap((file) => ["--import", fileURLToPath(new URL(file, root))]);
  return start(t, process.execPath, [...args, entry, "serve"], {
    ...(scoped && { ...roles, GESPANN_ALLOW_LEGACY_INTERNAL_TOKEN: scoped === "transition" ? "1" : "0" }),
    ...serverEnv,
    DATA_DIR: dir, BASE_URL: baseUrl, PORT: String(port),
    GITHUB_APP_ID: "1", GITHUB_APP_SLUG: "fixture", GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_WEBHOOK_SECRET: webhookSecret, TEST_GITHUB_URL: githubUrl ?? "",
    GITHUB_CLIENT_ID: "fixture-client", GITHUB_CLIENT_SECRET: "fixture-client-secret",
  }, { pause: !!preload, cwd });
}

/**
 * `source`: where the worker reads which runner it installs (test/process/source.mjs); by default an address
 * that refuses at once, so no test reaches GitHub. `ref`: GESPANN_REF.
 */
export function startWorker(t, dir, { origin = "", sandboxUrl = "", binary = workerBinary, env = {}, scoped, maxJobs = 1, platform = "linux", source = "http://127.0.0.1:9/core", ref = "main" } = {}) {
  assert.ok(binary, "Run through cargo test --test process_integration");
  return start(t, binary, [], {
    ...(scoped === "only" && roles),
    DATA_DIR: dir, BASE_URL: baseUrl, UI_URL: origin, HEALTH_PORT: "0", GESPANN_SOURCE_URL: source, GESPANN_REF: ref,
    ...(platform === "macos" && { SANDBOX_PROVIDER_MACOS: "remote", MACOS_SANDBOX_REMOTE_URL: sandboxUrl, MACOS_SANDBOX_REMOTE_TOKEN: sandboxToken }),
    ...(sandboxUrl && { SANDBOX_PROVIDER: "remote", SANDBOX_REMOTE_URL: sandboxUrl, SANDBOX_REMOTE_TOKEN: sandboxToken }),
    ...(maxJobs !== null && { MAX_PARALLEL_JOBS: String(maxJobs) }),
    ...env,
  });
}

export async function world(t, scenario) {
  const data = dataDirectory();
  const gh = await github(t, scenario);
  const sb = await sandbox(t, scenario);
  // The runner the worker installs: this checkout at "main", or the refs a scenario names (versions.mjs).
  const source = await runnerSource(t, scenario.runnerRefs ?? { main: fileURLToPath(root) });
  // Keep the Sqlite connection open for read-only observations across both children.
  const seeded = new Db(data.path);
  const u = seeded.upsertUser({ github_id: 1, login: "owner", name: null, avatar: null });
  const exp = Math.floor(Date.now() / 1000) + 86400 * 5;
  const access_token = `e30.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`;
  seeded.setCodex(u.id, {
    codex_state: "connected",
    codex_auth: seal(sessionSecret, JSON.stringify({
      last_refresh: new Date().toISOString(),
      tokens: { access_token, refresh_token: "fake-refresh", id_token: "fake-id", account_id: "fake-account" },
    })),
  });
  const project = seeded.createProject({ owner_id: u.id, installation_id: 9, repo: repo.full_name, repo_id: repo.id, default_branch: "main" });
  seeded.updateProject(project, { setup: "ready", active: 1, recipe: scenario.recipe ?? recipe });
  if (scenario.platform) seeded.sql.prepare("update projects set platform = ? where id = ?").run(scenario.platform, project);
  if (scenario.accessRecipe && !scenario.keyless) {
    for (const name of ["SHOP", "OTHER"]) seeded.setAccessKey(project, name + "_KEY", seal(sessionSecret, "GESPANN_FIXTURE_" + name), "hint");
  }
  // Before the scenario's seed, which may replace the owner's repositories (versions.mjs: an admin adds the project).
  seeded.setRepos(u.id, [{ repo_id: repo.id, installation_id: 9, account: "owner", full_name: repo.full_name, private: true, default_branch: "main", role: "write" }]);
  scenario.seed?.(seeded, project);
  // A signed-in owner, in the browser (`session`) and over MCP (`token`).
  const session = "s".repeat(64);
  seeded.createSession(session, u.id);
  const token = seeded.createToken(u.id, "process test").token;
  await seeded.close();
  const sql = new DatabaseSync(data.path, { readOnly: true });
  sql.exec("pragma busy_timeout = 2000");
  const children = [];
  const jobLogs = () => sql.prepare("select status, log from jobs order by id").all();
  t.after(async () => {
    await Promise.all(children.map((child) => child.stop()));
    if (t.error) t.diagnostic(JSON.stringify(jobLogs()));
    sql.close();
    data.remove();
  });
  let port = 0;
  let origin;
  /**
   * A server process on the shared database. `root`: another checkout's server (the previous release's).
   * `beside`: another process next to the first, on its own port (compatible versions side by side); the worker keeps its origin.
   */
  async function server({ root: serverRoot = scenario.serverRoot ?? (scenario.previousServer ? previousServer : undefined), beside = false } = {}) {
    const child = startServer(t, data.dir, { port: beside ? 0 : port, githubUrl: gh.url, scoped: scenario.scoped, entry: scenario.serverEntry, serverEnv: scenario.serverEnv, ...(serverRoot && { root: serverRoot }) });
    children.push(child);
    const [, bound] = await child.wait(/gespann listening on (\d+)/);
    child.origin = `http://127.0.0.1:${bound}`;
    if (!beside) {
      port = Number(bound);
      origin = child.origin;
    }
    return child;
  }
  /** Writes to the shared database, as an operator or a test would. */
  function write(fn) {
    const writer = new DatabaseSync(data.path);
    writer.exec("pragma busy_timeout = 5000");
    try {
      return fn(writer);
    } finally {
      writer.close();
    }
  }
  async function worker({ binary = scenario.workerBinary ?? (scenario.previousWorker ? previousWorker : undefined), at = origin, ...options } = {}) {
    const child = startWorker(t, data.dir, { origin: at, sandboxUrl: sb.url, source: source.url, ref: scenario.runnerRef ?? "main", scoped: scenario.scoped, maxJobs: scenario.useProviderLimit ? null : scenario.maxJobs, platform: scenario.platform, ...options, ...(binary && { binary }) });
    children.push(child);
    await child.wait(/orchestrator \w+ started/);
    await until(() => sql.prepare("select value from settings where key = 'orchestrator'").get(), "worker to advertise sandbox capabilities");
    return child;
  }
  function run(head = gh.pr.head.sha) {
    return sql.prepare("select * from runs where pr = 7 and head = ?").get(head);
  }
  function job(head = gh.pr.head.sha) {
    return sql.prepare("select jobs.* from jobs join runs on runs.id = jobs.run_id where runs.pr = 7 and runs.head = ?").get(head);
  }
  function expirePublication() {
    const writer = new DatabaseSync(data.path);
    try {
      assert.equal(writer.prepare("update run_publications set due = '' where run_id = ? and tries > 0").run(run().id).changes, 1);
    } finally {
      writer.close();
    }
  }
  function setOwnerCap(cap) {
    const writer = new DatabaseSync(data.path);
    try {
      writer.exec("pragma busy_timeout = 2000");
      assert.equal(writer.prepare("update users set max_jobs = ? where id = ?").run(cap, u.id).changes, 1);
    } finally {
      writer.close();
    }
  }
  return { dir: data.dir, session, token, dataDir: data.dir, gh, sb, source, run, job, sql, server, worker, write, expirePublication, setOwnerCap, project, image: scenario.image ?? "cart.png", realRunner: scenario.realRunner, get origin() { return origin; } };
}
