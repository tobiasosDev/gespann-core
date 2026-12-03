import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { serve } from "@hono/node-server";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { Github } from "../src/server/github.ts";

const config = loadConfig({ ADMIN_TOKEN: "test-admin", GITHUB_APP_ID: "1", GITHUB_APP_SLUG: "test-app", GITHUB_APP_PRIVATE_KEY: "fixture", GITHUB_WEBHOOK_SECRET: "test-webhook", GITHUB_CLIENT_ID: "fixture-client", GITHUB_CLIENT_SECRET: "fixture-secret" });

function fixture() {
  const db = new Db(":memory:");
  const user = db.upsertUser({ github_id: 1, login: "tester", name: null, avatar: null });
  db.setRepos(user.id, []);
  db.createSession("fixture-session", user.id);
  return createApp({ config, db, github: () => ({}) as Github, githubReady: () => true });
}

function stream(chunks: number, bytes: number) {
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++pulls <= chunks) controller.enqueue(new Uint8Array(bytes));
      else controller.close();
    },
  }, { highWaterMark: 0 });
  return { body, pulls: () => pulls };
}

function post(path: string, body: BodyInit, headers: Record<string, string>) {
  return new Request(`http://localhost${path}`, { method: "POST", body, headers, duplex: "half" } as RequestInit);
}

test("oversized bodies stop at the route limit, including with a small Content-Length", async () => {
  const app = fixture();
  for (const path of ["/oauth/register", "/oauth/token", "/oauth/authorize", "/mcp", "/api/projects", "/github/webhook"]) {
    const input = stream(10, 1024 * 1024);
    const res = await app.request(post(path, input.body, {
      ...(path === "/oauth/register" ? {} : { "Content-Length": "20" }),
      "Content-Type": "application/json",
      Cookie: "gs=fixture-session",
      "X-Gespann": "1",
      Authorization: "Bearer test-admin",
      "X-Hub-Signature-256": `sha256=${"0".repeat(64)}`,
    }));
    assert.equal(res.status, 413, path);
    assert.ok(input.pulls() < 10, path);
    if (path === "/oauth/token" || path === "/oauth/register") assert.equal(res.headers.get("access-control-allow-origin"), "*");
  }
});

test("unauthenticated API and MCP requests and unsigned webhooks do not read the body", async () => {
  const app = fixture();
  for (const path of ["/api/projects", "/mcp", "/github/webhook"]) {
    const input = stream(1, 8);
    const res = await app.request(post(path, input.body, { "x-gespann": "1" }));
    assert.equal(res.status, 401, path);
    assert.equal(input.pulls(), 0, path);
  }
});

test("webhook HMAC uses the received bytes before JSON decoding", async () => {
  const app = fixture();
  const body = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"message":"Grüezi"}')]);
  const signature = (bytes: Uint8Array) => `sha256=${createHmac("sha256", config.github.webhookSecret!).update(bytes).digest("hex")}`;
  const send = (sig: string) => app.request(post("/github/webhook", body, { "X-Hub-Signature-256": sig }));
  assert.equal((await send(signature(body))).status, 202);
  assert.equal((await send(signature(body.subarray(3)))).status, 401);
});

test("OAuth accepts a small request and rejects an oversized chunked request through the Node listener", async (t) => {
  const app = fixture();
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  const address = await new Promise<{ port: number }>((resolve) => server.once("listening", () => resolve(server.address() as { port: number })));
  const url = `http://127.0.0.1:${address.port}/oauth/register`;
  const headers = { "Content-Type": "application/json" };
  const send = (body: BodyInit) => fetch(url, { method: "POST", headers, body, duplex: "half" } as RequestInit);
  const ok = await send(JSON.stringify({ redirect_uris: ["http://localhost:4000/callback"] }));
  assert.equal(ok.status, 201);
  await ok.json();
  const limited = await send(stream(6, 4096).body);
  assert.equal(limited.status, 413);
  await limited.json();
});
