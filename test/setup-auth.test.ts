import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";

const BASE = "https://gespann.example.com";
const ADMIN = "fixture-admin";
const fixture = (adminToken = ADMIN) => createApp({
  config: loadConfig({ BASE_URL: BASE, SESSION_SECRET: "fixture-session-secret".repeat(2), ADMIN_TOKEN: adminToken }),
  db: new Db(":memory:"),
  github: () => { throw new Error("no GitHub App"); },
  githubReady: () => false,
});

test("instance setup accepts the admin token in an Authorization header or in a sign-in form", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const app = fixture();
  const welcome = await app.request(`${BASE}/setup?org=fixture`);
  assert.equal(welcome.status, 200);
  assert.match(await welcome.text(), /type="password" name="token"/);
  const authorization = await app.request(`${BASE}/setup?org=fixture`, { headers: { Authorization: `Bearer ${ADMIN}` } });
  assert.match(await authorization.text(), /github\.com\/organizations\/fixture\/settings\/apps\/new/);

  const signIn = (token: string, origin: string) => app.request(`${BASE}/setup/sign-in?org=fixture`, { method: "POST", headers: { Origin: origin }, body: new URLSearchParams({ token }) });
  assert.equal((await signIn(ADMIN, "https://other.example.com")).status, 403);
  const wrong = await signIn("wrong", BASE);
  assert.equal(wrong.status, 401);
  // The error reads as one: in the error colour with its icon, announced, not grey like the help text.
  assert.match(await wrong.text(), /<p class="error" role="alert"><svg[^>]*aria-hidden="true">.*The administrator token was incorrect/);
  const response = await signIn(ADMIN, BASE);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/setup?org=fixture");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const cookie = response.headers.get("set-cookie") ?? "";
  assert.match(cookie, /^gs_setup=/);
  assert.match(cookie, /Max-Age=600; Path=\/setup; HttpOnly; Secure; SameSite=Lax/);
  assert.ok(!cookie.includes(ADMIN));
  const headers = { Cookie: cookie.split(";")[0]! };
  assert.match(await (await app.request(`${BASE}/setup?org=fixture`, { headers })).text(), /Create GitHub App/);
  assert.doesNotMatch(await (await fixture("changed").request(`${BASE}/setup`, { headers })).text(), /Create GitHub App/);
  assert.equal((await fixture("").request(`${BASE}/setup`)).status, 404);
  t.mock.timers.tick(600_000);
  assert.doesNotMatch(await (await app.request(`${BASE}/setup`, { headers })).text(), /Create GitHub App/);
});

test("a legacy setup link warns and redirects to a URL without the token", async (t) => {
  const warning = t.mock.method(console, "warn", () => {});
  const app = fixture();
  const response = await app.request(`${BASE}/setup?token=${ADMIN}&name=fixture`);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/setup?name=fixture");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(warning.mock.callCount(), 1);
  assert.doesNotMatch(String(warning.mock.calls[0]!.arguments[0]), /fixture-admin/);
});
