import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { ModuleJob } from "../src/server/extension.ts";
import { hostSizeFor, type OrchestratorState, servesMacos } from "../src/server/internal.ts";
import { refusal } from "../src/server/jobs.ts";
import { repairPrompt, setupPrompt, testerPrompt } from "../src/verify/prompt.ts";
import { parseRecipe } from "../src/verify/recipe.ts";
import { isCopyUrl, screenshotTries } from "../src/verify/run.ts";
import { viewportsOf } from "../src/verify/viewports.ts";

const linux = { spec: "remote", kind: "cloud", parallel: 90, why: "", logins: [], default: true, platform: "linux" as const };
const mac = { spec: "remote", kind: "cloud mac", parallel: 4, why: "", logins: [], default: true, platform: "macos" as const };

function server() {
  const db = new Db(":memory:");
  const app = createApp({ config: loadConfig({ DATA_DIR: "/tmp/gespann-test-data" }), db, github: () => { throw new Error("no github"); }, githubReady: () => false });
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  const id = db.createProject({ owner_id: u.id, installation_id: 9, repo: "tobi/app", repo_id: 11, default_branch: "main" });
  db.setRepos(u.id, [{ role: "read", repo_id: 11, installation_id: 9, account: "tobi", full_name: "tobi/app", private: false, default_branch: "main" }]);
  db.createSession("s".repeat(64), u.id);
  const h = { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1", "Content-Type": "application/json" };
  const get = async () => (await app.request(`/api/projects/${id}`, { headers: h })).json();
  const set = (platform: unknown) => app.request(`/api/projects/${id}/platform`, { method: "POST", headers: h, body: JSON.stringify({ platform }) });
  return { db, id, get, set };
}

test("API: a project runs on Linux until it switches to macOS, which resets its environment", async () => {
  const { db, id, get, set } = server();
  const before = await get();
  assert.equal(before.platform, "linux");
  assert.equal(before.macos_available, false, "no orchestrator with macOS sandboxes");
  db.setSetting("orchestrator", JSON.stringify({ kind: "cloud", parallel: 90, why: "", providers: [linux, mac], instance: "i", beat: Date.now() }));
  assert.equal((await get()).macos_available, true);

  db.updateProject(id, { setup: "ready", bundle: 3, sandbox_id: "sbx-1", recipe: "version: 1" });
  assert.equal((await set("macos")).status, 200);
  const p = db.project(id);
  assert.deepEqual([p?.platform, p?.setup, p?.bundle, p?.sandbox_id, p?.recipe], ["macos", "none", 0, null, null], "a Linux recipe is no use on a Mac");
  assert.equal((await get()).platform, "macos");

  assert.equal((await set("windows")).status, 400);
  const old = db.enqueue(id, "setup");
  for (let n = 0; n < 25; n++) db.sql.prepare("update jobs set status = 'done' where id = ?").run(db.enqueue(id, "suggest"));
  assert.equal(db.jobs(id).some((j) => j.id === old), false, "the queued job is older than the 20 the page lists");
  assert.equal((await set("linux")).status, 409, "not while a job of the project waits or runs");
  assert.equal(db.project(id)?.platform, "macos");
  assert.equal((await set("macos")).status, 200, "the same platform again changes nothing");
});

test("Settings: macOS sandboxes add no room to a user's Linux number; servesMacos says whether projects may choose macOS", () => {
  const s: OrchestratorState = { kind: "cloud", parallel: 90, why: "", providers: [mac, linux], instance: "i", beat: 0 };
  assert.equal(hostSizeFor(s, "acme"), 90, "the Linux provider's number, even listed after the Mac one");
  assert.equal(hostSizeFor({ ...s, providers: [mac] }, "acme"), null, "a Mac alone serves no web project");
  assert.equal(servesMacos(s), true);
  assert.equal(servesMacos({ ...s, providers: [linux] }), false);
  assert.equal(servesMacos({ kind: "ssh", parallel: 3, why: "", instance: "i", beat: 0 }), false, "an orchestrator from before platforms");
  assert.equal(servesMacos(null), false);
});

test("server module: every job says which platform it runs on, so Mac minutes can cost more", async () => {
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  const id = db.createProject({ owner_id: u.id, installation_id: 9, repo: "tobi/app", repo_id: 11, default_branch: "main" });
  const seen: ModuleJob[] = [];
  const module = { name: "test", admit: (j: ModuleJob) => (seen.push(j), null) };
  const job = { id: db.enqueue(id, "setup"), kind: "setup" as const };
  await refusal({ db, module }, job, db.project(id)!);
  db.updateProject(id, { platform: "macos" });
  await refusal({ db, module }, job, db.project(id)!);
  assert.deepEqual(seen.map((j) => j.platform), ["linux", "macos"]);
});

test("prompts: an iOS app is built with Xcode and driven in the iOS Simulator, never in Chrome", () => {
  const recipe = parseRecipe('version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: ios-simulator://com.acme.shop\nlogin:\n  path: /login\n  user: a@b.test\n  password: pw\n');
  const base = { repo: "acme/shop", pr: 4, head: "h", base: "b", url: "ios-simulator://com.acme.shop", out: "/o", work: "/w", criteria: "", recipe };
  const ios = testerPrompt({ ...base, platform: "macos", viewports: viewportsOf("phone-s,desktop-l"), mirror: "http://127.0.0.1:9/" });
  assert.match(ios, /runs in the booted iOS Simulator on this Mac: ios-simulator:\/\/com\.acme\.shop \(the app's bundle id after ios-simulator:\/\/\)\./);
  assert.match(ios, /in the iOS Simulator with the simulator tools \(look at the screen, tap, type, swipe\)/);
  assert.doesNotMatch(ios, /Chrome|browser_resize|mirror|screen sizes/, "screen sizes and the mirror are for browsers");
  assert.match(ios, /sign in through the normal login page with a@b\.test/, "no URL built from a simulator description");
  assert.match(testerPrompt({ ...base, url: "http://localhost:1", recipe: parseRecipe('version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://localhost:1\n') }), /open http:\/\/localhost:1 in Chrome/);

  const setup = setupPrompt({ repo: "acme/shop", repoDir: "/r", projectDir: "/p", criteria: "", platform: "macos" });
  assert.match(setup, /xcodebuild/);
  assert.match(setup, /`env\.url` is `ios-simulator:\/\/<bundle id>`/);
  assert.match(setup, /xcrun simctl list devices available/);
  assert.match(setup, /DerivedData under \$HOME .*unless the notes on this sandbox below name another folder/, "a sandbox with a small home says where to build");
  assert.match(setup, /Xcode and the iOS Simulator are installed; Docker may not be\./);
  assert.doesNotMatch(setup, /Chrome/);
  assert.match(setupPrompt({ repo: "acme/shop", repoDir: "/r", projectDir: "/p", criteria: "" }), /Docker is installed\./);

  const repair = repairPrompt({ repo: "acme/shop", repoDir: "/r", projectDir: "/p", gaps: [], platform: "macos" });
  assert.match(repair, /Look at the app in the iOS Simulator/);
  assert.doesNotMatch(repair, /Chrome/);
});

test("gespann shot: a Mac captures the booted iOS Simulator first, then the desktop", () => {
  assert.deepEqual(screenshotTries("/o/a.png", "darwin"), ['xcrun simctl io booted screenshot --type=png "/o/a.png"', 'screencapture -x -t png "/o/a.png"']);
  assert.match(screenshotTries("/o/a.png", "linux", ":7")[0] ?? "", /^import -display :7 /);
});

test("prepare: the copy is a web address or an iOS app on the booted simulator", () => {
  assert.equal(isCopyUrl("http://127.0.0.1:3000/x"), true);
  assert.equal(isCopyUrl("ios-simulator://com.acme.shop"), true);
  assert.equal(isCopyUrl("com.acme.shop on the booted iPhone"), false);
  assert.equal(isCopyUrl("ios-simulator://"), false);
  assert.equal(isCopyUrl("ios-simulator://com.acme.shop; rm -rf /"), false, "goes into a shell command in the setup check");
});

test("API: an iOS app is added as one, so its first setup already runs on a Mac", async () => {
  const db = new Db(":memory:");
  const app = createApp({ config: loadConfig({ DATA_DIR: "/tmp/gespann-test-data" }), db, github: () => { throw new Error("no github"); }, githubReady: () => false });
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  db.setRepos(u.id, [11, 12].map((repo_id) => ({ role: "manage" as const, repo_id, installation_id: 9, account: "tobi", full_name: `tobi/app${repo_id}`, private: false, default_branch: "main" })));
  db.setCodex(u.id, { codex_state: "connected" });
  db.createSession("s".repeat(64), u.id);
  const add = (repo: number, platform?: unknown) =>
    app.request("/api/projects", { method: "POST", headers: { Cookie: `gs=${"s".repeat(64)}`, "x-gespann": "1", "Content-Type": "application/json" }, body: JSON.stringify({ installation: 9, repo, platform }) });

  assert.equal((await add(11, "windows")).status, 400);
  const refused = await add(11, "macos");
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /no Macs right now/);
  const canChoose = async () => ((await (await app.request("/api/repos", { headers: { Cookie: `gs=${"s".repeat(64)}` } })).json()) as { macos_available: boolean }).macos_available;
  assert.equal(await canChoose(), false);
  assert.equal(db.projects(u.id).length, 0, "a refused project is not added as a web app instead");

  db.setSetting("orchestrator", JSON.stringify({ kind: "cloud", parallel: 90, why: "", providers: [linux, mac], instance: "i", beat: Date.now() }));
  assert.equal(await canChoose(), true, "the page asks only where a Mac can take the job");
  const { id } = (await (await add(11, "macos")).json()) as { id: number };
  assert.deepEqual([db.project(id)?.platform, db.project(id)?.setup, db.jobs(id).length], ["macos", "queued", 1]);
  const web = (await (await add(12)).json()) as { id: number };
  assert.equal(db.project(web.id)?.platform, "linux", "without a choice it is a web app, as before");
  assert.equal(((await (await add(11, "linux")).json()) as { id: number }).id, id);
  assert.equal(db.project(id)?.platform, "macos", "adding a project again never switches it");
});
