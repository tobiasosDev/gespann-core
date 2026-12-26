import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/server/app.ts";
import { loadConfig, type Config } from "../../src/server/config.ts";
import { Db } from "../../src/server/db.ts";
import type { Github, PullRequest } from "../../src/server/github.ts";

export function pullRequest(over: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 7,
    node_id: "PR_7",
    title: "t",
    body: null,
    draft: false,
    state: "open",
    head: { sha: "a".repeat(40), ref: "f", repo: { full_name: "o/r" } },
    base: { sha: "b".repeat(40), ref: "main", repo: { full_name: "o/r", id: 42 } },
    labels: [],
    html_url: "",
    ...over,
  };
}

export function webhookApp<G>(opts: {
  prefix: string;
  recipe: string;
  gh: G;
  dbPath?: (config: Config) => string;
  env?: Record<string, string>;
  login?: string;
  gate?: number;
}) {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), opts.prefix)), ...opts.env });
  const db = new Db(opts.dbPath ? opts.dbPath(config) : ":memory:");
  db.setSetting("github_app", JSON.stringify({ appId: "1", slug: "gespann-test", privateKey: "x", webhookSecret: "whs", clientId: "c", clientSecret: "s" }));
  const user = db.upsertUser({ github_id: 1, login: opts.login ?? "t", name: null, avatar: null });
  const id = db.createProject({ owner_id: user.id, installation_id: 9, repo: "o/r", repo_id: 42, default_branch: "main" });
  db.updateProject(id, { setup: "ready", active: 1, recipe: opts.recipe, ...(opts.gate ? { gate: opts.gate } : {}) });
  const github = () => opts.gh as unknown as Github;
  const tasks: Promise<void>[] = [];
  const server = createApp({ config, db, github, githubReady: () => true, webhookTask: (task) => { tasks.push(task); } });
  const drainTasks = async () => { await Promise.all(tasks.splice(0)); };
  const postWebhook = async (event: string, payload: Record<string, unknown>, extraHeaders: Record<string, string> = {}) => {
    const body = JSON.stringify({ repository: { id: 42 }, ...payload });
    const sig = `sha256=${createHmac("sha256", "whs").update(body).digest("hex")}`;
    assert.equal(
      (await server.request("/github/webhook", {
        method: "POST",
        body,
        headers: { "x-github-event": event, "x-hub-signature-256": sig, ...extraHeaders },
      })).status,
      202,
    );
  };
  return { config, db, user, id, github, server, postWebhook, drainTasks };
}
