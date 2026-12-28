import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

test("sessions are stored as hashes; plain sessions from before are rewritten at start and stay signed in", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-hash-"));
  const path = join(dir, "main.sqlite");
  try {
    const first = new Db(path);
    const user = first.liteUser();
    first.createSession("fresh", user.id);
    assert.deepEqual(first.sql.prepare("select id from sessions").all().map((r) => String(r.id)), [`sha256:${createHash("sha256").update("fresh").digest("hex")}`]);
    // Rows an older version wrote in plain text, before session_hashes existed.
    first.sql.prepare("delete from settings where key = 'session_hashes'").run();
    const expires = new Date(Date.now() + 86_400_000).toISOString();
    for (const id of ["older-a", "older-b"]) first.sql.prepare("insert into sessions (id, user_id, created, expires) values (?, ?, ?, ?)").run(id, user.id, expires, expires);
    first.sql.close();
    for (let start = 0; start < 2; start++) {
      const db = new Db(path);
      const ids = db.sql.prepare("select id from sessions order by id").all().map((r) => String(r.id));
      assert.equal(ids.length, 3, `start ${start + 1}`);
      for (const id of ids) assert.match(id, /^sha256:[0-9a-f]{64}$/);
      for (const cookie of ["fresh", "older-a", "older-b"]) assert.equal(db.sessionUser(cookie)?.id, user.id, `${cookie} still signs in`);
      assert.equal(db.sessionUser(ids[0]!), undefined, "the stored hash is no cookie");
      assert.equal(db.setting("session_hashes"), "1", "a server from before this change hashes new sessions too");
      db.deleteSession("older-a");
      assert.equal(db.sessionUser("older-a"), undefined);
      db.createSession("older-a", user.id);
      db.sql.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test("maintenance rotates sealed check IDs and leaves the observed plan readable", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rotate-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { ...next, dbPath: join(dir, "main.sqlite") };
  const writer = new Db(config.dbPath);
  writer.sql.exec("create table job_steps (job_id integer, key text, result text, primary key (job_id, key))");
  const plan = JSON.stringify([{ checks: [{ id: "check-1" }] }]);
  const ids = JSON.stringify([[0, 0, "original-id"]]);
  const insert = writer.sql.prepare("insert into job_steps values (1, ?, ?)");
  insert.run("a1.tester.plans", plan);
  insert.run("a1.tester.plans.ids", seal(old.sessionSecret, ids));
  writer.sql.close();
  assert.equal(rotation.migrateSecrets(config), 1);
  const db = new Db(config.dbPath);
  t.after(() => db.sql.close());
  const rows = db.sql.prepare("select result from job_steps order by key").all();
  assert.equal(rows[0]?.result, plan);
  assert.equal(open(config.sessionSecret, String(rows[1]?.result)), ids);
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
