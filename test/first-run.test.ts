import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { ProjectRow } from "../web/src/api.ts";
import { codingAgentStep, firstRunSteps, moduleStepState } from "../web/src/firstRun.ts";

let vite: ViteDevServer;
// Loaded through Vite at runtime; the root tsconfig does not compile JSX, so the modules stay untyped here.
let live: Record<string, any>;
let app: Record<string, any>;

before(async () => {
  vite = await createServer({ configFile: false, root: "web", logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] } });
  live = await vite.ssrLoadModule("/src/live.ts");
  app = await vite.ssrLoadModule("/src/App.tsx");
});
after(() => vite?.close());

const settle = () => new Promise<void>((r) => setImmediate(r));
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const ME = { user: { login: "sam" }, githubReady: true, installUrl: "https://github.com/apps/x/installations/new" };

/** A new user's Projects page, rendered once the store holds the answers that came (`null`: still on its way). */
async function newUserProjects(answers: Record<string, { status: number; body: unknown } | null>) {
  mock.method(globalThis, "fetch", (url: string) => {
    const a = answers[String(url).replace(/^\/api/, "")];
    return a ? Promise.resolve(new Response(JSON.stringify(a.body), { status: a.status })) : new Promise(() => {});
  });
  Object.defineProperty(globalThis, "location", { value: { pathname: "/projects", search: "", hash: "" }, configurable: true });
  const stops = Object.keys(answers).map((p) => live.watch(p, () => undefined));
  await settle();
  try {
    return renderToStaticMarkup(h(app.App));
  } finally {
    for (const stop of stops) stop();
    await settle();
    mock.restoreAll();
  }
}

const base = { "/me": { status: 200, body: ME }, "/projects": { status: 200, body: { projects: [] } } };

test("a new user never gets an empty Projects page: a failed request says so with Try again", async () => {
  for (const failing of ["/repos", "/settings"]) {
    const out = await newUserProjects({ ...base, "/settings": { status: 200, body: {} }, "/repos": { status: 200, body: { groups: [] } }, [failing]: { status: 500, body: { error: "database is locked" } } });
    assert.match(text(out), /did not load/, failing);
    assert.match(text(out), /Try again/, failing);
  }
});

test("a new user never gets an empty Projects page: a slow request shows the first steps' shape", async () => {
  const out = await newUserProjects({ ...base, "/settings": null, "/repos": null });
  assert.match(text(out), /Get your first verdict/);
  assert.match(out, /role="status" aria-label="Loading your first steps"/);
});

let id = 0;
const project = (setup: ProjectRow["setup"], active = 0): ProjectRow => ({ id: ++id, repo: `acme/app-${id}`, default_branch: "main", setup, active });

test("nothing connected: connect a tester is the one thing to do", () => {
  assert.deepEqual(firstRunSteps(false, false, []).states, ["now", "later", "later", "later", "later"]);
});

test("tester connected, no GitHub App: install it", () => {
  assert.deepEqual(firstRunSteps(true, false, []).states, ["done", "now", "later", "later", "later"]);
});

test("app installed, no project yet: add a repository", () => {
  assert.deepEqual(firstRunSteps(true, true, []).states, ["done", "done", "now", "later", "later"]);
});

test("a project added before the tester: its setup waits for the tester, nothing spins", () => {
  assert.deepEqual(firstRunSteps(false, true, [project("none")]).states, ["now", "done", "done", "later", "later"]);
});

test("the setup runs: that is gespann's turn, shown as working", () => {
  for (const setup of ["queued", "running"] as const) assert.deepEqual(firstRunSteps(true, true, [project(setup)]).states, ["done", "done", "done", "working", "later"]);
  // Added after the tester: the setup starts on its own.
  assert.deepEqual(firstRunSteps(true, true, [project("none")]).states[3], "working");
});

test("the setup failed: the user's turn again", () => {
  assert.deepEqual(firstRunSteps(true, true, [project("failed")]).states, ["done", "done", "done", "failed", "later"]);
});

test("ready and waiting for Start: step 5 is the user's turn with Start", () => {
  const s = firstRunSteps(true, true, [project("ready", 0)]);
  assert.deepEqual(s.states, ["done", "done", "done", "done", "now"]);
  assert.equal(s.needsStart, true);
});

test("ready and testing starts on its own: step 5 waits for the user to open a pull request, not a spinner", () => {
  const s = firstRunSteps(true, true, [project("ready", 1)]);
  assert.deepEqual(s.states, ["done", "done", "done", "done", "now"]);
  assert.equal(s.needsStart, false);
  assert.ok(!s.states.includes("working"));
});

test("the project furthest along leads: testing first, then paused, setting up, failed", () => {
  const failed = project("failed");
  const running = project("running");
  const paused = project("ready", 0);
  const testing = project("ready", 1);
  assert.equal(firstRunSteps(true, true, [failed, running, paused, testing]).lead, testing);
  assert.equal(firstRunSteps(true, true, [failed, running, paused]).lead, paused);
  assert.equal(firstRunSteps(true, true, [failed, running]).lead, running);
  assert.equal(firstRunSteps(true, true, [failed]).lead, failed);
});

test("the coding-agent step opens once a repository is added and is done once an agent is connected; it never holds up testing", () => {
  assert.equal(codingAgentStep(false, undefined), "later");
  assert.equal(codingAgentStep(false, project("running")), "now");
  assert.equal(codingAgentStep(true, undefined), "done");
  assert.deepEqual(firstRunSteps(true, true, [project("ready", 0)]).states[4], "now", "testing is open without a coding agent");
});

test("a module's step (e.g. a plan) opens once the GitHub App is installed", () => {
  assert.equal(moduleStepState(false, false), "later");
  assert.equal(moduleStepState(false, true), "now");
  assert.equal(moduleStepState(true, false), "done");
});

test("the checklist shows a module's step after the GitHub App and the coding-agent step before testing", async () => {
  const out = text(
    await newUserProjects({
      ...base,
      "/settings": { status: 200, body: { agent: "codex", codex: { state: "connected" }, keyAgents: [] } },
      "/repos": { status: 200, body: { groups: [{ account: "acme", repos: [] }] } },
      "/first-run": { status: 200, body: { steps: [{ id: "plan", title: "Choose a plan", text: "Private repositories need a plan.", done: false, action: { label: "Choose a plan", href: "/settings#plan" } }] } },
      "/tokens": { status: 200, body: { tokens: [], mcpUrl: "https://gespann.example/mcp" } },
    }),
  );
  const order = ["Install the GitHub App", "Choose a plan", "Add a repository", "set up a copy", "Connect your coding agent", "Test a pull request"].map((t) => out.indexOf(t));
  assert.ok(order.every((i) => i >= 0), out);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.match(out, /Private repositories need a plan/);
});

test("the coding-agent step is done only once a token or sign-in was used over MCP, not when one was merely made", async () => {
  const step = async (last_used: string | null) =>
    text(
      await newUserProjects({
        ...base,
        "/projects": { status: 200, body: { projects: [project("running")] } },
        "/settings": { status: 200, body: { agent: "codex", codex: { state: "connected" }, keyAgents: [] } },
        "/repos": { status: 200, body: { groups: [{ account: "acme", repos: [] }] } },
        "/tokens": { status: 200, body: { tokens: [{ id: 1, name: "agent", hint: "abcd", created: "2026-12-01", last_used, client: null }], mcpUrl: "https://gespann.example/mcp" } },
      }),
    );
  assert.match(await step(null), /Connect your coding agent \(your turn\)/);
  assert.match(await step("2026-12-02"), /Connect your coding agent \(done\)/);
});
