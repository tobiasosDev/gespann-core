import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Db } from "../../src/server/db.ts";
import { seal } from "../../src/server/openrouter.ts";
import { listen, root, sessionSecret, start, until, workerBinary } from "./child.mjs";
import { github, repo, webhookSecret } from "./github.mjs";
import { sandbox, sandboxToken } from "./sandbox.mjs";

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

/**
 * Real binaries of the previous release for mixed-version cases: an orchestrator built from origin/main, and a
 * checkout of origin/main with its runtime dependencies for the server. Without them those cases are skipped.
 */
export const previousWorker = process.env.TEST_OLD_ORCHESTRATOR;
export const previousServer = process.env.TEST_OLD_SERVER;

export function startServer(t, dir, { port = 0, githubUrl, preload, cwd } = {}) {
  const imports = ["test/process/github-fetch.mjs", ...(preload ? [preload] : [])];
  const args = imports.flatMap((file) => ["--import", fileURLToPath(new URL(file, root))]);
  return start(t, process.execPath, [...args, "src/bin.ts", "serve"], {
    DATA_DIR: dir, BASE_URL: baseUrl, PORT: String(port),
    GITHUB_APP_ID: "1", GITHUB_APP_SLUG: "fixture", GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_WEBHOOK_SECRET: webhookSecret, TEST_GITHUB_URL: githubUrl ?? "",
    GITHUB_CLIENT_ID: "fixture-client", GITHUB_CLIENT_SECRET: "fixture-client-secret",
  }, { pause: !!preload, cwd });
}

export function startWorker(t, dir, { origin = "", sandboxUrl = "", binary = workerBinary } = {}) {
  assert.ok(binary, "Run through cargo test --test process_integration");
  return start(t, binary, [], {
    DATA_DIR: dir, BASE_URL: baseUrl, UI_URL: origin, HEALTH_PORT: "0",
    ...(sandboxUrl && { SANDBOX_PROVIDER: "remote", SANDBOX_REMOTE_URL: sandboxUrl, SANDBOX_REMOTE_TOKEN: sandboxToken, MAX_PARALLEL_JOBS: "1" }),
  });
}

export async function world(t, scenario) {
  const data = dataDirectory();
  const gh = await github(t, scenario);
  const sb = await sandbox(t, { ...scenario, recipe });
  // The previous server seeds with its own schema, so none of this release's triggers exist.
  const old = scenario.previousServer ? {
    Db: (await import(pathToFileURL(join(previousServer, "src/server/db.ts")).href)).Db,
    seal: (await import(pathToFileURL(join(previousServer, "src/server/openrouter.ts")).href)).seal,
  } : null;
  // Keep the Sqlite connection open for read-only observations across both children.
  const seeded = new (old?.Db ?? Db)(data.path);
  const u = seeded.upsertUser({ github_id: 1, login: "owner", name: null, avatar: null });
  const exp = Math.floor(Date.now() / 1000) + 86400 * 5;
  const access_token = `e30.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`;
  seeded.setCodex(u.id, {
    codex_state: "connected",
    codex_auth: (old?.seal ?? seal)(sessionSecret, JSON.stringify({
      last_refresh: new Date().toISOString(),
      tokens: { access_token, refresh_token: "fake-refresh", id_token: "fake-id", account_id: "fake-account" },
    })),
  });
  const project = seeded.createProject({ owner_id: u.id, installation_id: 9, repo: repo.full_name, repo_id: repo.id, default_branch: "main" });
  seeded.updateProject(project, { setup: "ready", active: 1, recipe });
  seeded.sql.close();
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
  async function server() {
    const child = startServer(t, data.dir, { port, githubUrl: gh.url, ...(scenario.previousServer && { cwd: previousServer }) });
    children.push(child);
    const [, bound] = await child.wait(/gespann listening on (\d+)/);
    port = Number(bound);
    origin = `http://127.0.0.1:${port}`;
    return child;
  }
  async function worker() {
    let ui = origin;
    if (scenario.oldServer || scenario.proofStackServer) {
      ui = await listen(t, async (method, url, body, headers) => {
        if (scenario.oldServer && url.pathname.endsWith("/judge-proof")) return { status: 404, body: "Not found" };
        const response = await fetch(origin + url.pathname + url.search, { method,
          headers: { authorization: headers.authorization, "content-type": "application/json" },
          ...(body && { body: JSON.stringify(body) }),
        });
        // A server of the proof stack (#143/#161) answers BLOCKED with the missing proof as problems.
        if (scenario.proofStackServer && url.pathname.endsWith("/judge-proof") && response.ok) {
          const reply = await response.json();
          if (reply.proofWarnings?.length && reply.outcome === "PASS") {
            reply.outcome = reply.verdict.verdict = "BLOCKED";
            reply.problems = [...reply.problems, ...reply.proofWarnings];
            delete reply.proofWarnings;
          }
          return { status: 200, body: Buffer.from(JSON.stringify(reply)) };
        }
        return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
      });
    }
    const child = startWorker(t, data.dir, { origin: ui, sandboxUrl: sb.url, ...(scenario.previousWorker && { binary: previousWorker }) });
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
  return { gh, sb, run, job, sql, server, worker, expirePublication, get origin() { return origin; } };
}
