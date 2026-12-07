import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { loadServerModule, type ModuleJobEnd, type ServerModule } from "../src/server/extension.ts";
import type { Github } from "../src/server/github.ts";

test("SERVER_MODULE loads a module file that gets the environment; none without the variable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-module-"));
  const file = join(dir, "mod.mjs");
  writeFileSync(file, "export default (env) => ({ name: `m-${env.WHO}`, links: [{ label: 'Plan', href: '/plan' }] });\n");
  const m = await loadServerModule(file, { WHO: "x" });
  assert.equal(m?.name, "m-x");
  assert.equal(await loadServerModule("", {}), null);
  writeFileSync(join(dir, "bad.mjs"), "export const x = 1;\n");
  await assert.rejects(loadServerModule(join(dir, "bad.mjs"), {}), /no default export function/);
  assert.equal(loadConfig({ SESSION_SECRET: "test-session-secret", SERVER_MODULE: ` ${file} ` }).serverModule, file);
});

test("the module's routes see the signed-in user and come before the web app; its links show in /api/me", async () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-module-")) });
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  db.createSession("s".repeat(64), u.id);
  const module: ServerModule = {
    name: "test",
    links: [{ label: "Plan", href: "/plan" }],
    routes: (app, h) => {
      app.get("/plan", (c) => c.text(`plan for ${h.user(c)?.login ?? "nobody"}`));
    },
  };
  const server = createApp({ config, db, github: () => { throw new Error("no github"); }, githubReady: () => false, module });
  const cookie = { Cookie: `gs=${"s".repeat(64)}` };
  assert.equal(await (await server.request("/plan", { headers: cookie })).text(), "plan for tobi");
  assert.equal(await (await server.request("/plan")).text(), "plan for nobody");
  assert.deepEqual((await (await server.request("/api/me", { headers: cookie })).json()).links, [{ label: "Plan", href: "/plan" }]);
  assert.deepEqual((await (await server.request("/api/me")).json()).links, [], "signed out: no links");
  const plain = createApp({ config, db, github: () => { throw new Error("no github"); }, githubReady: () => false });
  assert.deepEqual((await (await plain.request("/api/me", { headers: cookie })).json()).links, []);
});

test("the module's Settings cards come from /api/settings/sections for the signed-in user; a failing module costs only its cards", async () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-module-")) });
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  db.createSession("s".repeat(64), u.id);
  const cookie = { Cookie: `gs=${"s".repeat(64)}` };
  const github = () => {
    throw new Error("no github");
  };
  const module: ServerModule = {
    name: "billing",
    settings: async (user) => [{ id: "plan", title: "Plan and usage", rows: [{ kind: "text", text: `plan of ${user.login}` }] }],
  };
  const server = createApp({ config, db, github, githubReady: () => false, module });
  const res = await server.request("/api/settings/sections", { headers: cookie });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), { sections: [{ id: "plan", title: "Plan and usage", rows: [{ kind: "text", text: "plan of tobi" }] }] });
  assert.equal((await server.request("/api/settings/sections")).status, 401, "signed out: no cards");

  const plain = createApp({ config, db, github, githubReady: () => false });
  assert.deepEqual(await (await plain.request("/api/settings/sections", { headers: cookie })).json(), { sections: [] });

  const broken = createApp({ config, db, github, githubReady: () => false, module: { name: "plans", settings: () => Promise.reject(new Error("store is down")) } });
  const r = await broken.request("/api/settings/sections", { headers: cookie });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { sections: [], error: "plans could not load: store is down" });
});

test("the module hears of unexpected server errors (500) with the route pattern, not the URL, and the user; other errors and its own failure change nothing", async () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-module-")) });
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  db.createSession("s".repeat(64), u.id);
  const cookie = { Cookie: `gs=${"s".repeat(64)}` };
  const github = () => {
    throw new Error("no github");
  };
  const heard: { message: string; route: string; user: string | null }[] = [];
  const module: ServerModule = {
    name: "tracker",
    routes: (app) => {
      app.get("/boom/:secret", () => {
        throw new Error("store is down");
      });
    },
    serverError: (err, at) => void heard.push({ message: err.message, route: at.route, user: at.user?.login ?? null }),
  };
  const server = createApp({ config, db, github, githubReady: () => false, module });
  assert.equal((await server.request("/boom/tok1", { headers: cookie })).status, 500);
  assert.equal((await server.request("/boom/tok2")).status, 500);
  assert.equal((await server.request("/api/settings/sections")).status, 401, "a 401 is no server error");
  assert.deepEqual(heard, [
    { message: "store is down", route: "/boom/:secret", user: "tobi" },
    { message: "store is down", route: "/boom/:secret", user: null },
  ]);

  const failing = createApp({ config, db, github, githubReady: () => false, module: { ...module, serverError: () => { throw new Error("tracker down"); } } });
  const r = await failing.request("/boom/tok3");
  assert.equal(r.status, 500);
  assert.deepEqual(await r.json(), { error: "store is down" });
});

test("the module's first-run steps come from /api/first-run without malformed ones; its support address shows in /api/me", async () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-module-")) });
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  db.createSession("s".repeat(64), u.id);
  const cookie = { Cookie: `gs=${"s".repeat(64)}` };
  const github = () => {
    throw new Error("no github");
  };
  const module: ServerModule = {
    name: "billing",
    support: "help@example.com",
    firstRun: (user) => [
      { id: "plan", title: "Choose a plan", text: `for ${user.login}`, done: false, action: { label: "Choose a plan", href: "/settings#plan" } },
      { id: "Bad Id", title: "x", text: "y", done: true },
      { id: "evil", title: "Evil", text: "z", done: false, action: { label: "Go", href: "javascript:alert(1)" } },
      { id: "slash", title: "Slash", text: "z", done: true, action: { label: "Go", href: "//evil.example" } },
    ],
  };
  const server = createApp({ config, db, github, githubReady: () => false, module });
  const res = await server.request("/api/first-run", { headers: cookie });
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), {
    steps: [
      { id: "plan", title: "Choose a plan", text: "for tobi", done: false, action: { label: "Choose a plan", href: "/settings#plan" } },
      { id: "evil", title: "Evil", text: "z", done: false },
      { id: "slash", title: "Slash", text: "z", done: true },
    ],
  });
  assert.equal((await server.request("/api/first-run")).status, 401);
  assert.equal((await (await server.request("/api/me", { headers: cookie })).json()).support, "help@example.com");

  const plain = createApp({ config, db, github, githubReady: () => false });
  assert.deepEqual(await (await plain.request("/api/first-run", { headers: cookie })).json(), { steps: [] });
  assert.equal((await (await plain.request("/api/me", { headers: cookie })).json()).support, undefined, "self-hosted: no support address unless configured");

  const broken = createApp({ config, db, github, githubReady: () => false, module: { name: "plans", firstRun: () => Promise.reject(new Error("down")) } });
  assert.deepEqual(await (await broken.request("/api/first-run", { headers: cookie })).json(), { steps: [] });

  const own = createApp({ config: { ...config, supportEmail: "ops@example.org" }, db, github, githubReady: () => false, module });
  assert.equal((await (await own.request("/api/me", { headers: cookie })).json()).support, "ops@example.org", "SUPPORT_EMAIL wins over the module");
});

test("SUPPORT_EMAIL is unset by default and must be an email address", () => {
  const base = { SESSION_SECRET: "test-session-secret" };
  assert.equal(loadConfig(base).supportEmail, null);
  assert.equal(loadConfig({ ...base, SUPPORT_EMAIL: " help@example.com " }).supportEmail, "help@example.com");
  assert.throws(() => loadConfig({ ...base, SUPPORT_EMAIL: "javascript:alert(1)" }), /not an email address/);
});
