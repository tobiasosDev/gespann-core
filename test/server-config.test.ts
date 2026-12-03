import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/server/config.ts";

test("development and bare lite share a private secret beside the database on restart", (t) => {
  const root = mkdtempSync(join(tmpdir(), "gespann-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { DATA_DIR: join(root, "data"), DATABASE_PATH: join(root, "db", "gespann.sqlite") };
  const dev = loadConfig(env);
  const lite = loadConfig({ ...env, LITE: "1" });
  assert.equal(dev.bindHost, "127.0.0.1");
  assert.equal(lite.bindHost, "127.0.0.1");
  assert.ok(/^[a-f0-9]{64}$/.test(dev.sessionSecret), "generate a 32-byte secret");
  const secretPath = join(root, "db", ".session-secret");
  assert.equal(statSync(secretPath).mode & 0o777, 0o600);
  assert.ok(readFileSync(secretPath, "utf8") === dev.sessionSecret);
  assert.ok(dev.sessionSecret === lite.sessionSecret);
  assert.ok(loadConfig({ DATA_DIR: env.DATA_DIR }).sessionSecret !== dev.sessionSecret, "each installation has its own secret");
});

test("a non-loopback listener or public URL requires an explicit strong secret", () => {
  for (const env of [{ BIND_HOST: "0.0.0.0" }, { BIND_HOST: "::" }, { BASE_URL: "https://gespann.example.com" }]) {
    assert.throws(() => loadConfig(env), /SESSION_SECRET/);
    assert.throws(() => loadConfig({ ...env, SESSION_SECRET: "dev-only-session-secret".padEnd(40) }), /SESSION_SECRET/);
    assert.doesNotThrow(() => loadConfig({ ...env, SESSION_SECRET: "x".repeat(40) }));
  }
});

test("production retains the container bind and lite can publish through Docker with its generated secret", () => {
  const SESSION_SECRET = "x".repeat(40);
  assert.equal(loadConfig({ NODE_ENV: "production", BASE_URL: "https://gespann.example.com", SESSION_SECRET }).bindHost, "0.0.0.0");
  assert.equal(loadConfig({ LITE: "1", BIND_HOST: "0.0.0.0", SESSION_SECRET }).bindHost, "0.0.0.0");
});
