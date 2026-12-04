import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { githubApp, saveGithubApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { open, seal } from "../src/server/openrouter.ts";
import * as rotation from "../src/server/rotate-secrets.ts";

const old = loadConfig({ SESSION_SECRET: "previous-synthetic-instance-secret" });
const next = { ...old, sessionSecret: "replacement-synthetic-instance-secret", previousSessionSecret: old.sessionSecret };

test("normal startup leaves working overrides, credentials and sessions alone", () => {
  const db = new Db(":memory:");
  const app = { appId: "id", slug: "slug", clientId: "id", privateKey: "private", clientSecret: "client", webhookSecret: "webhook" };
  saveGithubApp(old, db, app);
  const stored = db.setting("github_app");
  const config = { ...next, previousSessionSecret: undefined, github: app, browserSessionRevocationId: "incident" };
  db.createSession("session", db.liteUser().id);
  rotation.validateStoredSecrets(config, db);
  assert.deepEqual(githubApp(config, db), app);
  assert.equal(db.setting("github_app"), stored);
  assert.ok(db.sessionUser("session"));
  db.sql.close();
});

test("maintenance excludes other connections and verifies every batch with the active key", () => {
  const dir = mkdtempSync(join(tmpdir(), "rotate-test-"));
  const config = { ...next, dbPath: join(dir, "main.sqlite") };
  try {
    const oldWriter = new Db(config.dbPath);
    const user = oldWriter.liteUser();
    oldWriter.setGithubToken(user.id, seal(old.sessionSecret, "token"));
    assert.throws(() => rotation.migrateSecrets(config), /locked|busy/i);
    oldWriter.setGithubToken(user.id, seal(old.sessionSecret, "latest"));
    oldWriter.createSession("before", user.id);
    oldWriter.sql.close();
    assert.equal(rotation.migrateSecrets(config), 1);
    assert.equal(rotation.migrateSecrets(config), 0);
    const db = new Db(config.dbPath);
    assert.equal(open(config.sessionSecret, db.githubToken(user.id)!), "latest");
    assert.ok(db.sessionUser("before"));
    db.createSession("after", user.id);
    for (const { id } of db.sql.prepare("select id from sessions").all()) {
      assert.match(String(id), /^sha256:/);
      assert.equal(db.sessionUser(String(id)), undefined);
    }
    db.deleteSession("after");
    assert.equal(db.sessionUser("after"), undefined);
    db.sql.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("incident revocation removes browser and OAuth credentials once and keeps personal tokens", () => {
  const dir = mkdtempSync(join(tmpdir(), "rotate-test-"));
  const config = { ...old, dbPath: join(dir, "main.sqlite"), browserSessionRevocationId: "incident-1" };
  try {
    const db = new Db(config.dbPath);
    const user = db.liteUser();
    db.createSession("before", user.id);
    db.createToken(user.id, "personal");
    for (const code of ["redeem", "issued"]) db.saveOAuthGrant(code, user.id, "client", "agent", "callback", "challenge", Date.now() + 60000, "read");
    assert.equal(typeof db.exchangeOAuthGrant("redeem", "client", "callback", "challenge", undefined, user.id), "object");
    db.sql.close();
    rotation.migrateSecrets(config);
    const restarted = new Db(config.dbPath);
    assert.equal(restarted.sessionUser("before"), undefined);
    assert.equal(restarted.tokens(user.id).length, 1);
    assert.equal(restarted.personalTokens(user.id), 1);
    assert.equal(restarted.exchangeOAuthGrant("issued", "client", "callback", "challenge", undefined, user.id), "unknown");
    restarted.createSession("after", user.id);
    restarted.sql.close();
    rotation.migrateSecrets(config);
    const again = new Db(config.dbPath);
    assert.ok(again.sessionUser("after"));
    again.sql.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a working override repairs a dormant field with the old server still connected", () => {
  const dir = mkdtempSync(join(tmpdir(), "rotate-test-"));
  const config = { ...old, dbPath: join(dir, "db"), github: { ...old.github, privateKey: "working" } };
  const db = new Db(config.dbPath);
  try {
    db.setSetting("github_app", JSON.stringify({ sealed: true, privateKey: "unreadable", slug: "kept" }));
    rotation.repairGithubSecret(config, "privateKey");
    const row = JSON.parse(db.setting("github_app")!);
    assert.equal(open(old.sessionSecret, row.privateKey), "working");
    assert.equal(row.slug, "kept");
    assert.throws(() => rotation.repairGithubSecret(config, "clientSecret"), /overridden/);
  } finally { db.sql.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("maintenance rewraps the model relay grants of steps that were running", () => {
  const dir = mkdtempSync(join(tmpdir(), "rotate-test-"));
  const config = { ...next, dbPath: join(dir, "main.sqlite") };
  try {
    const oldWriter = new Db(config.dbPath);
    // The orchestrator's table in the shared database (orchestrator/src/db.rs), reduced to the sealed columns.
    oldWriter.sql.exec("create table model_grants (job integer not null, step text not null, credential text not null, sealed_token text not null, primary key (job, step))");
    oldWriter.sql.prepare("insert into model_grants values (1, 'test', ?, ?)").run(seal(old.sessionSecret, "provider-key"), seal(old.sessionSecret, "step-token"));
    oldWriter.sql.prepare("insert into model_grants values (2, 'test', '', '')").run();
    oldWriter.sql.close();
    assert.equal(rotation.migrateSecrets(config), 2);
    const db = new Db(config.dbPath);
    const rows = db.sql.prepare("select credential, sealed_token from model_grants order by job").all() as { credential: string; sealed_token: string }[];
    const [live, revoked] = rows;
    assert.ok(live && revoked);
    assert.equal(open(config.sessionSecret, live.credential), "provider-key");
    assert.equal(open(config.sessionSecret, live.sealed_token), "step-token");
    assert.deepEqual({ ...revoked }, { credential: "", sealed_token: "" });
    db.sql.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
