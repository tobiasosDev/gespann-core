import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/server/config.ts";

test("development and bare lite listen only on loopback by default", () => {
  for (const env of [{}, { LITE: "1" }]) {
    assert.equal(loadConfig(env).bindHost, "127.0.0.1");
    assert.ok(loadConfig(env).sessionSecret);
  }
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
