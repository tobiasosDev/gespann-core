import { generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { expect } from "@playwright/test";
import axe from "axe-core";
import { createApp } from "../../dist/server/app.js";
import { loadConfig } from "../../dist/server/config.js";
import { Db } from "../../dist/server/db.js";
import { seal } from "../../dist/server/openrouter.js";
import { copyMedia, planRelease } from "../../dist/server/releases.js";

// The acceptance fixture normally imports these from its container's mount paths.
const fixtureDir = new URL("../../.gespann/", import.meta.url);
const mounts = new Map([
  ["/app/dist/", new URL("../../dist/", import.meta.url)],
  ["/opt/fixture/", fixtureDir],
]);
async function loadGithubFixture(dataDir) {
  const previous = process.env.ACCEPTANCE_STATE_DIR;
  process.env.ACCEPTANCE_STATE_DIR = dataDir;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(fixtureDir.href)) {
        for (const [mount, local] of mounts) {
          if (specifier.startsWith(mount)) return nextResolve(new URL(specifier.slice(mount.length), local).href, context);
        }
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    return await import("../../.gespann/github-fixture.mjs");
  } finally {
    hook.deregister();
    if (previous === undefined) delete process.env.ACCEPTANCE_STATE_DIR;
    else process.env.ACCEPTANCE_STATE_DIR = previous;
  }
}

export const releaseToken = "0".repeat(32);
export const mergedDay = "2026-11-20";
export const runTitle = "Show a welcome heading";
export const blockedTitle = "Greet signed-in users by name";
export const bugTitle = "Apply coupons to the cart total";
export const releaseTitle = "What's new in gespann-demo";

export function insertRun(db, fields) {
  const row = { base_ref: "main", status: "done", token: randomUUID().replaceAll("-", ""), files: "[]", ...fields };
  const keys = Object.keys(row);
  return Number(
    db.sql.prepare(`insert into runs (${keys.join(",")}) values (${keys.map(() => "?").join(",")})`).run(...keys.map((k) => row[k])).lastInsertRowid,
  );
}

export function demoFixture(options) {
  return [async ({}, use) => {
    const demo = await startDemoServer(options);
    try {
      await use(demo);
    } finally {
      await demo.close();
    }
  }, { scope: "worker" }];
}

export async function openRun(page, context, demo, run, width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
  await page.goto(`${demo.baseURL}${typeof run === "string" ? run : `/runs/${run}`}`);
  await expect(page.locator("section[data-form]")).toBeVisible();
}

export async function seriousAxe(page) {
  await page.evaluate(axe.source);
  return page.evaluate(async () => {
    const { violations } = await window.axe.run({ include: [["#main"]] });
    return violations.flatMap((v) => v.nodes.filter((n) => ["serious", "critical"].includes(n.impact ?? v.impact)).map((n) => `${v.id}: ${n.target.join(" ")}`));
  });
}

/**
 * `role`: the demo user's access to the repository. `extraProjects`: that many more repositories and projects for the same user (`acme/service-01` …, every
 * third one under `labs`), each with one run; every fourth failed. For the sidebar's switcher.
 * `seed` adds rows for one spec: it gets the database and the demo project, and what it returns comes back as `seeded`.
 */
export async function startDemoServer({ role = "manage", extraProjects = 0, seed } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "gespann-browser-"));
  const server = createServer();
  const config = loadConfig({ DATA_DIR: dataDir });
  const db = new Db(config.dbPath);
  async function close() {
    try {
      if (server.listening) {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
      }
    } finally {
      await db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const baseURL = config.baseUrl = `http://127.0.0.1:${server.address().port}`;
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    // The render suite only reads the demo. There are no worker jobs or Git operations.
    const { createGithubFixture, githubAppSettings, repoAccess, user } = await loadGithubFixture(dataDir);
    const fixture = createGithubFixture(baseURL, { base, head, quoteHeads: {}, scenarioHeads: {} }, join(dataDir, "github.json"), {});
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    const github = fixture.github({ ...githubAppSettings, privateKey });
    const owner = db.upsertUser({ github_id: user.id, login: user.login, name: user.name, avatar: user.avatar_url });
    db.setCodex(owner.id, { codex_state: "connected", codex_account: "Local Codex fixture" });
    db.setPendingEmail(owner.id, "acceptance-tester@example.test");
    db.confirmEmail(owner.id, "acceptance-tester@example.test");
    const session = randomUUID();
    db.createSession(session, owner.id);

    const extraRepos = Array.from({ length: extraProjects }, (_, i) => {
      const n = String(i + 1).padStart(2, "0");
      return { repo_id: 90_000 + i, installation_id: repoAccess[0].installation_id, account: i % 3 === 2 ? "labs" : "acme", full_name: `${i % 3 === 2 ? "labs" : "acme"}/service-${n}`, private: true, default_branch: "main" };
    });
    db.setRepos(owner.id, [...repoAccess, ...extraRepos].map((repo) => ({ ...repo, role })));
    for (const [i, r] of extraRepos.entries()) {
      const id = db.createProject({ owner_id: owner.id, installation_id: r.installation_id, repo: r.full_name, repo_id: r.repo_id, default_branch: "main" });
      db.updateProject(id, { active: 1, setup: "ready" });
      const when = `${mergedDay}T${String(10 + (i % 10)).padStart(2, "0")}:00:00.000Z`;
      insertRun(db, { project_id: id, pr: 100 + i, title: `Change ${i + 1}`, head, base, outcome: i % 4 === 0 ? "FAIL" : "PASS", created: when, started: when, finished: when });
    }

    const [repo] = repoAccess;
    // The GitHub fake detects branch support under /app in the acceptance container.
    github.branches = async () => [repo.default_branch, "release"];
    const projectId = db.createProject({
      owner_id: owner.id, installation_id: repo.installation_id, repo: repo.full_name,
      repo_id: repo.repo_id, default_branch: repo.default_branch,
    });
    // Outside services: a list carried over at the upgrade (a repair last wrote it), a stored key, and a
    // repair's proposal that adds a service, so the Setup page shows every part of the key policy.
    const fixtureRecipe = readFileSync(new URL("fixture-recipe.yml", fixtureDir), "utf8");
    const service = '  - { name: OPENAI_API_KEY, about: Answer drafts, paths: ["src/answers/**"], proxy: openai }\n';
    const extra = '  - { name: MAPS_API_KEY, about: Store locator map, paths: ["src/stores/**", "src/locator/**"] }\n';
    db.updateProject(projectId, {
      active: 1, gate: 0, setup: "ready",
      recipe: `${fixtureRecipe.trimEnd()}\naccess:\n${service}${extra}`,
      criteria: "Open the demo page and check its welcome heading.",
      notes: "This is the seeded demo project. Its recipe starts the local HTML page.",
    });
    db.sql.prepare("update projects set access_recipe = ?, access_origin = 'carried-repair', access_at = ? where id = ?")
      .run(`${fixtureRecipe.trimEnd()}\naccess:\n${service}`, `${mergedDay}T12:00:00.000Z`, projectId);
    // Sealed with the instance key, as the Setup page stores a key (app.ts); the server opens them to keep them out of run evidence.
    db.setAccessKey(projectId, "OPENAI_API_KEY", seal(config.sessionSecret, "sk-browser-fixture-openai-f1x7"), "…f1x7");
    db.setAccessKey(projectId, "MAPS_API_KEY", seal(config.sessionSecret, "browser-fixture-maps-key-m4p5"), "…m4p5");
    // A webhook with one delivery, so the Setup page's Webhook part shows its full state.
    db.setWebhook(projectId, { url: seal(config.sessionSecret, "https://hooks.example.com/in/browser-fixture"), url_hint: "https://hooks.example.com/…", secret: seal(config.sessionSecret, "whsec_browser_fixture"), outcomes: JSON.stringify(["FAIL", "BLOCKED"]) });
    db.noteWebhookDelivery(projectId, JSON.stringify({ at: new Date(Date.now() - 5 * 60_000).toISOString(), event: "run.finished", status: 204, ok: true, attempts: 1, error: null }));
    const at = `${mergedDay}T12:00:00.000Z`;
    const summary = "The demo page now shows a clear welcome heading.";
    const verdict = {
      verdict: {
        verdict: "PASS", summary,
        headline: "Visitors now see a welcome heading", lead: "Before, the demo page started without a title.",
        changes: [{ title: "The demo page greets its visitors", detail: "The heading reads Welcome.", checks: ["heading"] }, { title: "The heading is translated", detail: "The copy has one language." }],
        checks: [{ id: "heading", expect: "The demo page shows its welcome heading.", observed: summary, result: "pass", focus: true, proof: ["welcome.png"], area: [40, 40, 400, 120] }], proof: ["welcome.png"],
      },
      outcome: "PASS", problems: [],
      decision: { v: 2, row: "D-14", outcome: "PASS", headline: "Passed: 1 check", fix: null, lines: [], changed: [], proof: [],
        attempts: [{ n: 1, tester: "ok", finish: "acked", doc: "valid", counts: true, partial: [] }] },
    };
    const runId = insertRun(db, { project_id: projectId, pr: 41, title: runTitle, head, base, outcome: "PASS", verdict: JSON.stringify(verdict), files: JSON.stringify(["welcome.png", "recording.webm"]), created: at, started: at, finished: at });
    const finished = Date.parse(at);
    db.sql.prepare("insert into run_spans (run_id, attempt, phase, started, ended, outcome) values (?, 1, 'Test the change', ?, ?, 'ok')")
      .run(runId, finished - 60_000, finished);
    db.sql.prepare("insert into run_clocks (run_id, pushed, published) values (?, ?, ?)")
      .run(runId, finished - 90_000, finished);
    db.setPrClosed(projectId, 41, { at, merged: true, title: runTitle });
    // A newer, blocked run, so the warn tone (the "Blocked" badge in the lists) is checked for contrast too.
    const later = `${mergedDay}T13:00:00.000Z`;
    const blocked = {
      verdict: { verdict: "BLOCKED", summary: "The copy has no test user, so the tester could not sign in.", checks: [{ expect: "A signed-in user sees the welcome heading.", observed: "No test user exists in the copy.", result: "blocked", proof: [] }], proof: [] },
      outcome: "BLOCKED", problems: [],
    };
    insertRun(db, { project_id: projectId, pr: 42, title: blockedTitle, head, base, outcome: "BLOCKED", verdict: JSON.stringify(blocked), created: later, started: later, finished: later });
    // A real bug for the overview: a FAIL that the PR's next commit fixed. Dated from today, so the
    // overview's period (the last weeks up to now) always holds it.
    const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString();
    const failed = {
      verdict: { verdict: "FAIL", summary: "The total ignores the coupon.", checks: [{ expect: "The cart total includes the coupon.", observed: "The total stayed at 40.00 after the coupon.", result: "fail", proof: [] }], proof: [] },
      outcome: "FAIL", problems: [],
    };
    insertRun(db, { project_id: projectId, pr: 43, title: bugTitle, head: "c".repeat(40), base, outcome: "FAIL", verdict: JSON.stringify(failed), created: daysAgo(3), started: daysAgo(3), finished: daysAgo(3) });
    insertRun(db, { project_id: projectId, pr: 43, title: bugTitle, head: "d".repeat(40), base, outcome: "PASS", verdict: JSON.stringify({ ...verdict, decision: undefined }), created: daysAgo(2), started: daysAgo(2), finished: daysAgo(2) });
    const proofDir = join(dataDir, "runs", String(runId));
    mkdirSync(proofDir, { recursive: true });
    copyFileSync(new URL("reference-target.png", fixtureDir), join(proofDir, "welcome.png"));
    copyFileSync(new URL("recording.webm", import.meta.url), join(proofDir, "recording.webm"));
    const plan = planRelease(db, projectId, repo.full_name, mergedDay, mergedDay);
    const releaseId = db.createRelease({
      project_id: projectId, token: releaseToken, start_day: mergedDay, end_day: mergedDay,
      instructions: "", content: JSON.stringify(plan.content),
    });
    db.sql.prepare("update releases set created = ? where id = ?").run(at, releaseId);
    db.updateRelease(releaseId, { content: JSON.stringify(copyMedia(dataDir, releaseId, plan)), published: at });
    // A newcomer whose first repository is still being set up: the first-run checklist with a module's plan step
    // and the coding-agent step open.
    const newcomer = db.upsertUser({ github_id: 7_000_001, login: "newcomer", name: null, avatar: null });
    const firstRepo = { repo_id: 95_000, installation_id: repo.installation_id, account: "newcomer", full_name: "newcomer/first-app", private: true, default_branch: "main" };
    db.setRepos(newcomer.id, [{ ...firstRepo, role }]);
    db.setCodex(newcomer.id, { codex_state: "connected", codex_account: "Local Codex fixture" });
    db.setPendingEmail(newcomer.id, "newcomer@example.test");
    db.confirmEmail(newcomer.id, "newcomer@example.test");
    const firstProject = db.createProject({ owner_id: newcomer.id, installation_id: firstRepo.installation_id, repo: firstRepo.full_name, repo_id: firstRepo.repo_id, default_branch: "main" });
    db.updateProject(firstProject, { setup: "running" });
    const newcomerSession = randomUUID();
    db.createSession(newcomerSession, newcomer.id);
    const seeded = seed ? await seed({ db, projectId, dataDir, fixtureDir, proofDir: (id) => join(dataDir, "runs", String(id)) }) : undefined;
    const app = createApp({
      config, db, github: () => github, githubReady: () => true,
      mailer: { sends: true, send: async () => { throw new Error("Mail is unavailable in the browser fixture"); } },
      fetch: async () => { throw new Error("External requests are unavailable in the browser fixture"); },
      // What a hosted module adds: a plan step for users without one, and a support address.
      module: {
        name: "demo",
        support: "help@example.test",
        firstRun: (u) => u.login === "newcomer" ? [{ id: "plan", title: "Choose a plan", text: "Private repositories need a plan or its free trial. Public repositories are free.", done: false, action: { label: "Choose a plan", href: "/settings#plan" } }] : [],
      },
    });
    server.on("request", getRequestListener(app.fetch));
    return { baseURL, session, newcomerSession, projectId, runId, releaseId, seeded, close };
  } catch (error) {
    await close();
    throw error;
  }
}
