import assert from "node:assert/strict";
import { test } from "node:test";
import { githubApp, saveGithubApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { open, seal } from "../src/server/openrouter.ts";
import { openStoredSecret, prepareSecretRotation } from "../src/server/rotate-secrets.ts";

const previous = "previous-synthetic-instance-secret";
const active = "replacement-synthetic-instance-secret";
const config = (secret: string, old?: string, revoke?: string) => loadConfig({
  SESSION_SECRET: secret, SESSION_SECRET_PREVIOUS: old, BROWSER_SESSION_REVOCATION_ID: revoke,
});

test("rotation reads both generations, migrates untouched rows and preserves a concurrent update", async () => {
  const db = new Db(":memory:");
  const user = db.liteUser();
  const old = config(previous);
  const next = config(active, previous);
  const app = { appId: "id", slug: "slug", clientId: "id", privateKey: "private", clientSecret: "client", webhookSecret: "webhook" };
  saveGithubApp(old, db, app);
  db.setGithubToken(user.id, seal(previous, "token"));
  db.setLinear(user.id, seal(previous, "linear"), "{}");
  db.createSession("session", user.id);
  await prepareSecretRotation(old, db)();

  assert.throws(() => prepareSecretRotation(config(active), db), /Restore.*SESSION_SECRET_PREVIOUS/);
  const rotate = prepareSecretRotation(next, db);
  assert.equal(openStoredSecret(next, db.githubToken(user.id) as string), "token");
  assert.deepEqual(githubApp(next, db), app);
  db.setLinear(user.id, seal(active, "concurrent update"), "{}");
  await rotate();

  assert.equal(open(active, db.githubToken(user.id) as string), "token");
  assert.equal(open(active, db.linear(user.id)?.linear_key as string), "concurrent update");
  assert.deepEqual(githubApp(config(active), db), app);
  assert.equal(db.sessionUser("session")?.id, user.id);
  assert.equal(await prepareSecretRotation(config(active), db)(), 0);
  db.sql.close();
});

test("browser session revocation runs once per ID and fresh sessions survive a restart", async () => {
  const db = new Db(":memory:");
  const user = db.liteUser();
  db.createSession("before", user.id);
  const revoke = config(active, undefined, "incident-1");
  await prepareSecretRotation(revoke, db)();
  assert.equal(db.sessionUser("before"), undefined);

  db.createSession("after", user.id);
  await prepareSecretRotation(revoke, db)();
  assert.equal(db.sessionUser("after")?.id, user.id);
  await prepareSecretRotation(config(active, undefined, "incident-2"), db)();
  assert.equal(db.sessionUser("after"), undefined);
  db.sql.close();
});
