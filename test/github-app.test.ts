import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp, githubApp, saveGithubApp, sealStoredGithubApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";

const KEY = "-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----\n";
const APP = { appId: "1", slug: "gespann-test", privateKey: KEY, webhookSecret: "whs-secret", clientId: "c", clientSecret: "cs-secret" };

function setup(secret = "a-session-secret-of-32-characters!!") {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-app-")), SESSION_SECRET: secret });
  return { config, db: new Db(config.dbPath) };
}

test("the GitHub App's key and secrets are stored sealed and read back", () => {
  const { config, db } = setup();
  saveGithubApp(config, db, APP);
  const row = db.setting("github_app") ?? "";
  for (const secret of ["PRIVATE KEY", "whs-secret", "cs-secret"]) assert.ok(!row.includes(secret), `${secret} is not in the row`);
  assert.deepEqual(githubApp(config, db), APP);
  const other = { ...config, sessionSecret: "another-session-secret-of-32-chars" };
  assert.throws(() => githubApp(other, db), "another SESSION_SECRET cannot open it");
  const fromEnv = { privateKey: "env-key", webhookSecret: "env-whs", clientSecret: "env-cs" };
  assert.deepEqual(githubApp({ ...other, github: fromEnv }, db), { ...APP, ...fromEnv }, "secrets from the environment need no opening");
});

test("a row stored in plain text before sealing still works and is sealed once", () => {
  const { config, db } = setup();
  db.setSetting("github_app", JSON.stringify(APP));
  assert.deepEqual(githubApp(config, db), APP);
  assert.equal(sealStoredGithubApp(config, db), true);
  assert.ok(!(db.setting("github_app") ?? "").includes("PRIVATE KEY"));
  assert.deepEqual(githubApp(config, db), APP);
  assert.equal(sealStoredGithubApp(config, db), false, "a sealed row stays as it is");
});

test("without a stored app nothing is sealed", () => {
  const { config, db } = setup();
  assert.equal(sealStoredGithubApp(config, db), false);
  assert.equal(db.setting("github_app"), undefined);
});

test("the setup flow stores the new app sealed", async () => {
  const { config, db } = setup();
  const conversion = { id: 1, slug: APP.slug, pem: KEY, webhook_secret: APP.webhookSecret, client_id: APP.clientId, client_secret: APP.clientSecret };
  const fetch = async (url: string | URL | Request) => (String(url).endsWith("/app-manifests/code-1/conversions") ? Response.json(conversion, { status: 201 }) : new Response(null, { status: 404 }));
  const server = createApp({ config: { ...config, adminToken: "adm" }, db, github: () => { throw new Error("no app yet"); }, githubReady: () => false, fetch: fetch as typeof globalThis.fetch });
  const state = /state=([0-9a-f]{32})/.exec(await (await server.request("/setup", { headers: { Authorization: "Bearer adm" } })).text())?.[1];
  const res = await server.request(`/setup/github/created?state=${state}&code=code-1`);
  assert.equal(res.headers.get("location"), `https://github.com/apps/${APP.slug}/installations/new`);
  assert.ok(!(db.setting("github_app") ?? "").includes("PRIVATE KEY"));
  assert.deepEqual(githubApp(config, db), APP);
});
