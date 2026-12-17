import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import type { ModuleRunEnd } from "../src/server/extension.ts";
import { drainRunNotices, MAX_QUEUED_NOTICES, NOTICES_IN_FLIGHT } from "../src/server/jobs.ts";
import { internalToken } from "../src/server/internal.ts";
import type { Lookup } from "../src/server/jira.ts";
import { open } from "../src/server/openrouter.ts";
import { deliver, MAX_ATTEMPTS, MAX_TESTS, runSummary, runWebhook, saveWebhook, signature, testWebhook, WebhookBusy, webhookOutcomes, webhookUrl, type RunSummary } from "../src/server/webhooks.ts";
import { endJob, startJob } from "./jobs.ts";

const SECRET = "webhook-test-session-secret-0123456789abcdef";
const HOOK = "https://hooks.example.com/in/GESPANN_FIXTURE_path_token";
const PUBLIC: Lookup = async () => ["203.0.113.7"];
const noSleep = async () => {};

interface Sent {
  url: string;
  init: RequestInit;
}

/** A receiver that answers each request with the next status (the last one repeats); an Error throws as a network failure. */
function receiver(...answers: (number | Error)[]) {
  const sent: Sent[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    const a = answers[Math.min(sent.length - 1, answers.length - 1)]!;
    if (a instanceof Error) throw a;
    return new Response(a === 204 || (a >= 300 && a < 400) ? null : "ok", { status: a, headers: a >= 300 && a < 400 ? { location: "http://127.0.0.1/" } : {} });
  }) as typeof fetch;
  return { sent, fetchImpl };
}

const SUMMARY: RunSummary = {
  outcome: "FAIL",
  repo: "acme/shop",
  pr: { number: 4, title: "Add checkout", url: "https://github.com/acme/shop/pull/4" },
  head: "a".repeat(40),
  base_ref: "main",
  checks: { passed: 1, failed: 1, blocked: 0, not_applicable: 0 },
  issues: [{ kind: "check_failed", text: "Pay button charges the card" }],
  run_url: "https://gespann.example/runs/1",
};

const verdict = (outcome: "PASS" | "FAIL" | "BLOCKED" | "SKIP") =>
  JSON.stringify({
    outcome,
    problems: [],
    verdict: {
      verdict: outcome,
      summary: "s",
      proof: [],
      checks: [
        { expect: "Cart shows the item", observed: "it does", result: "pass" },
        { expect: "Pay button charges the card", observed: "a 500 error", result: outcome === "FAIL" ? "fail" : "pass" },
        { expect: "Old banner still shows", observed: "fails on main too", result: "fail", pre_existing: "fails on main" },
      ],
    },
  });

test("a delivery is signed over timestamp and raw body, with a versioned payload", async () => {
  const r = receiver(200);
  const result = await deliver(HOOK, "whsec_fixture", "run.finished", SUMMARY, { fetchImpl: r.fetchImpl, lookup: PUBLIC, now: () => 1_765_000_000_000 });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 1);
  const [{ url, init }] = r.sent as [Sent];
  assert.equal(url, HOOK);
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual", "redirects are never followed");
  const h = new Headers(init.headers);
  const body = String(init.body);
  assert.equal(h.get("x-gespann-event"), "run.finished");
  assert.equal(h.get("x-gespann-timestamp"), "1765000000");
  const expected = `v1=${createHmac("sha256", "whsec_fixture").update(`1765000000.${body}`).digest("hex")}`;
  assert.equal(h.get("x-gespann-signature"), expected);
  assert.equal(signature("whsec_fixture", 1765000000, body), expected);
  const json = JSON.parse(body) as Record<string, unknown>;
  assert.equal(json.version, 1);
  assert.equal(json.event, "run.finished");
  assert.equal(json.delivery, h.get("x-gespann-delivery"));
  assert.equal(json.outcome, "FAIL");
  assert.deepEqual(json.pr, SUMMARY.pr);
  assert.equal(json.run_url, SUMMARY.run_url);
  assert.equal("test" in json, false);
});

test("only https to public addresses: private, loopback and metadata addresses are refused before any request", async () => {
  assert.throws(() => webhookUrl("http://hooks.example.com/x"), /https/);
  assert.throws(() => webhookUrl("https://user:pw@hooks.example.com/x"), /user name/);
  assert.throws(() => webhookUrl("not a url"), /full address/);
  assert.equal(webhookUrl("http://intranet/x", true), "http://intranet/x", "a self-hosted instance may allow its own network");
  // Literal addresses are refused before any request; a host name is checked by the guarded transport as it connects (next test).
  for (const [url, lookup] of [
    ["https://127.0.0.1/x", PUBLIC],
    ["https://169.254.169.254/x", PUBLIC],
    ["https://[::1]/x", PUBLIC],
    ["https://[::ffff:192.168.1.1]/x", PUBLIC],
  ] as const) {
    const r = receiver(200);
    const result = await deliver(url, "s", "run.finished", SUMMARY, { fetchImpl: r.fetchImpl, lookup, sleep: noSleep });
    assert.equal(result.ok, false, url);
    assert.match(result.error ?? "", /private network/);
    assert.equal(r.sent.length, 0, `${url}: nothing sent`);
  }
  // The guarded transport's own refusal at connect time (a name that changed its address) is not retried.
  const rebind = receiver(Object.assign(new Error("hooks.example.com resolves to a private address"), { code: "EPRIVATE" }));
  const result = await deliver(HOOK, "s", "run.finished", SUMMARY, { fetchImpl: rebind.fetchImpl, lookup: PUBLIC, sleep: noSleep });
  assert.equal(rebind.sent.length, 1);
  assert.match(result.error ?? "", /private network/);
});

test("the guarded transport POSTs with the guard intact: a name that resolves to loopback is refused at connect", async () => {
  // publicFetch resolves for the connection itself and refuses; no lookup happens before the attempt.
  const result = await deliver("https://localhost:1/x", "s", "run.finished", SUMMARY, { lookup: () => Promise.reject(new Error("no lookup before the attempt")), sleep: noSleep });
  assert.deepEqual([result.ok, result.attempts], [false, 1]);
  assert.match(result.error ?? "", /private network/);
  // A lookup that fails (DNS down for a moment) no longer ends the delivery before its first try.
  const r = receiver(new TypeError("getaddrinfo EAI_AGAIN"), 200);
  const later = await deliver(HOOK, "s", "run.finished", SUMMARY, { fetchImpl: r.fetchImpl, lookup: () => Promise.reject(new Error("EAI_AGAIN")), sleep: noSleep });
  assert.deepEqual([later.ok, later.attempts], [true, 2]);
});

test("retries are bounded, back off, and only for a receiver that is down", async () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  const down = receiver(503);
  const r1 = await deliver(HOOK, "s", "run.finished", SUMMARY, { fetchImpl: down.fetchImpl, lookup: PUBLIC, sleep });
  assert.equal(down.sent.length, MAX_ATTEMPTS);
  assert.deepEqual(waits, [2000, 8000]);
  assert.deepEqual([r1.ok, r1.status, r1.attempts], [false, 503, 3]);

  const recovers = receiver(new TypeError("fetch failed"), 200);
  const r2 = await deliver(HOOK, "s", "run.finished", SUMMARY, { fetchImpl: recovers.fetchImpl, lookup: PUBLIC, sleep: noSleep });
  assert.deepEqual([r2.ok, r2.attempts], [true, 2]);

  for (const status of [400, 401, 404, 301]) {
    const refuses = receiver(status);
    const r = await deliver(HOOK, "s", "run.finished", SUMMARY, { fetchImpl: refuses.fetchImpl, lookup: PUBLIC, sleep: noSleep });
    assert.equal(refuses.sent.length, 1, `${status} is not retried`);
    assert.equal(r.status, status);
  }

  const once = receiver(503);
  await deliver(HOOK, "s", "webhook.test", SUMMARY, { fetchImpl: once.fetchImpl, lookup: PUBLIC, sleep: noSleep, attempts: 1 });
  assert.equal(once.sent.length, 1, "Send test tries once");
});

/** A project with a webhook for FAIL, and runs that end with FAIL (each queues a notice). */
function noticeFixture(file = ":memory:") {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-webhook-")), SESSION_SECRET: SECRET, BASE_URL: "https://gespann.example" });
  const db = new Db(file);
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  saveWebhook(db, config, p, HOOK, ["FAIL"], false);
  const fail = (pr: number) => {
    const run = db.createRun({ project_id: p, pr, title: "t", head: "a".repeat(40), base: "b".repeat(40), base_ref: "main", token: String(pr).padStart(32, "0") });
    db.updateRun(run, { status: "done", outcome: "FAIL", verdict: verdict("FAIL") });
    return run;
  };
  return { config, db, p, fail };
}

const queued = (db: Db) => db.sql.prepare("select count(*) as n from run_notices").get() as { n: number };

test("a notice survives a restart between take and send, and is delivered afterwards", async (t) => {
  t.mock.method(console, "error", () => {});
  const file = join(mkdtempSync(join(tmpdir(), "gespann-notice-")), "db.sqlite");
  const first = noticeFixture(file);
  const run = first.fail(4);
  // The first process takes the notice; the receiver never answers before the process dies (a deploy).
  const hung = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
  void drainRunNotices({ db: first.db, config: first.config, fetch: hung, lookup: PUBLIC, sleep: noSleep });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(queued(first.db).n, 1, "taken, not yet deleted");
  // The next process opens the same database, knowing nothing of the first one's deliveries, and sends it.
  const db = new Db(file);
  const r = receiver(204);
  await drainRunNotices({ db, config: first.config, fetch: r.fetchImpl, lookup: PUBLIC, sleep: noSleep });
  assert.equal(r.sent.length, 1, "delivered after the restart");
  assert.equal(JSON.parse(String(r.sent[0]!.init.body)).run_url, `https://gespann.example/runs/${run}`);
  assert.equal(queued(db).n, 0, "done: it leaves the queue");
});

test("a failed read or delete keeps the notice and frees its slot for the next tick", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = noticeFixture();
  f.fail(4);
  const r = receiver(204);
  const deps = { db: f.db, config: f.config, fetch: r.fetchImpl, lookup: PUBLIC, sleep: noSleep };
  const read = t.mock.method(f.db, "run_", () => {
    throw new Error("database is locked");
  });
  await drainRunNotices(deps);
  assert.deepEqual([r.sent.length, queued(f.db).n], [0, 1], "not read: nothing sent, still queued");
  read.mock.restore();
  const done = t.mock.method(f.db, "doneRunNotice", () => {
    throw new Error("database is locked");
  });
  await drainRunNotices(deps);
  assert.deepEqual([r.sent.length, queued(f.db).n], [1, 1], "sent, not acknowledged");
  done.mock.restore();
  await drainRunNotices(deps);
  assert.deepEqual([r.sent.length, queued(f.db).n], [2, 0], "the slot was free: sent again and acknowledged");
});

test("a burst larger than the bound delivers every verdict, at most NOTICES_IN_FLIGHT at once", async () => {
  const { config, db, fail } = noticeFixture();
  const runs = Array.from({ length: NOTICES_IN_FLIGHT * 2 + 7 }, (_, i) => fail(100 + i));
  const sent: string[] = [];
  let open = 0;
  let peak = 0;
  let release!: () => void;
  let held = new Promise<void>((r) => (release = r));
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    open++;
    peak = Math.max(peak, open);
    await held;
    open--;
    sent.push(JSON.parse(String(init.body)).run_url);
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  const deps = { db, config, fetch: fetchImpl, lookup: PUBLIC, sleep: noSleep };
  for (let round = 0; queued(db).n; round++) {
    assert.ok(round < 10, "the queue drains");
    const tick = drainRunNotices(deps);
    await new Promise((r) => setTimeout(r, 10));
    // The next tick while all slots are busy takes nothing and drops nothing.
    await drainRunNotices(deps);
    release();
    await tick;
    held = new Promise<void>((r) => (release = r));
  }
  assert.equal(peak, NOTICES_IN_FLIGHT);
  assert.deepEqual(sent.sort(), runs.map((id) => `https://gespann.example/runs/${id}`).sort(), "every verdict once");
});

test("the drain waits for the module's runEnded, up to its time limit, before the notice leaves the queue", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { config, db, fail } = noticeFixture();
  fail(4);
  let finish!: () => void;
  const module = { name: "chat", runEnded: () => new Promise<void>((r) => (finish = r)) };
  const r = receiver(204);
  let done = false;
  const tick = drainRunNotices({ db, config, fetch: r.fetchImpl, lookup: PUBLIC, sleep: noSleep, module }).then(() => (done = true));
  await new Promise((res) => setTimeout(res, 20));
  assert.deepEqual([done, queued(db).n], [false, 1], "the module is still posting: the notice stays");
  finish();
  await tick;
  assert.equal(queued(db).n, 0);

  fail(5);
  await drainRunNotices({ db, config, fetch: r.fetchImpl, lookup: PUBLIC, sleep: noSleep, module: { name: "chat", runEnded: () => new Promise<void>(() => {}) }, runEndedMs: 30 });
  assert.equal(queued(db).n, 0, "a module that never answers is given up on after its limit");
  assert.ok(logged.mock.calls.some((c) => /chat runEnded.*did not finish within/.test(String(c.arguments[0]))));
});

test("a test message over its cap is refused while verdicts still go out", async () => {
  const { config, db, p, fail } = noticeFixture();
  const sent: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const event = new Headers(init.headers).get("x-gespann-event")!;
    if (event === "webhook.test") await held;
    sent.push(event);
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  const deps = { db, config, fetch: fetchImpl, lookup: PUBLIC, sleep: noSleep };
  const project = db.project(p)!;
  const tests = Array.from({ length: MAX_TESTS }, () => testWebhook(deps, project));
  await assert.rejects(testWebhook(deps, project), (err: Error) => err instanceof WebhookBusy && /too many test messages/.test(err.message));
  fail(4);
  await drainRunNotices(deps);
  assert.deepEqual(sent, ["run.finished"], "the verdict went out while the tests hang");
  release();
  await Promise.all(tests);
  assert.equal((await testWebhook(deps, project))?.ok, true, "the slots come back");
});

test("at most MAX_QUEUED_NOTICES wait: the oldest are dropped with one log line", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const { config, db, fail } = noticeFixture();
  const first = fail(1);
  // Notices of runs that no longer exist stand in for a receiver that was down for days.
  db.sql.exec(`pragma foreign_keys = off;
    insert into run_notices (run_id) with recursive n(i) as (select ${first + 1} union all select i + 1 from n where i < ${first + MAX_QUEUED_NOTICES}) select i from n;
    pragma foreign_keys = on;`);
  const r = receiver(204);
  await drainRunNotices({ db, config, fetch: r.fetchImpl, lookup: PUBLIC, sleep: noSleep });
  assert.equal(r.sent.length, 0, "the oldest, the only real run, was dropped");
  assert.equal(logged.mock.calls.filter((c) => /dropped the 1 oldest run notices/.test(String(c.arguments[0]))).length, 1);
  assert.equal(queued(db).n, MAX_QUEUED_NOTICES - NOTICES_IN_FLIGHT, "the rest stay queued");
});

test("outcomes: default FAIL and BLOCKED, a run fires only for a chosen one", async () => {
  assert.deepEqual(webhookOutcomes(["SKIP", "FAIL"]), ["FAIL", "SKIP"]);
  assert.throws(() => webhookOutcomes([]), /at least one/);
  assert.throws(() => webhookOutcomes(["MAYBE"]), /only/);

  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-webhook-")), SESSION_SECRET: SECRET, BASE_URL: "https://gespann.example" });
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  const secret = saveWebhook(db, config, p, HOOK, ["FAIL", "BLOCKED"], false);
  assert.match(secret ?? "", /^whsec_/);
  const stored = db.webhook(p)!;
  assert.equal(stored.url.includes("hooks.example.com"), false, "the URL is sealed");
  assert.equal(open(SECRET, stored.secret), secret);
  assert.equal(stored.url_hint, "https://hooks.example.com/…");
  assert.equal(saveWebhook(db, config, p, HOOK, ["FAIL"], false), null, "editing keeps the secret and does not show it");

  const r = receiver(200);
  const deps = { db, config, fetch: r.fetchImpl, lookup: PUBLIC, sleep: noSleep };
  const project = db.project(p)!;
  for (const outcome of ["PASS", "FAIL", "BLOCKED", "SKIP"] as const) {
    const run = db.createRun({ project_id: p, pr: 4, title: "Add checkout", head: "a".repeat(40), base: "b".repeat(40), base_ref: "main", token: "0".repeat(32) });
    db.updateRun(run, { status: "done", outcome, verdict: verdict(outcome) });
    await runWebhook(deps, project, db.run_(run)!);
  }
  assert.equal(r.sent.length, 1, "only FAIL is chosen now");
  const body = JSON.parse(String(r.sent[0]!.init.body)) as RunSummary;
  assert.equal(body.outcome, "FAIL");
  assert.deepEqual(body.checks, { passed: 1, failed: 2, blocked: 0, not_applicable: 0 });
  assert.deepEqual(body.issues.map((i) => i.kind), ["check_failed"], "a failure that happens on main too is left out");
  assert.equal(JSON.parse(db.webhook(p)!.last!).ok, true, "the last delivery is recorded");

  // A run BLOCKED because its change could not be shown keeps the failure on main: it is the only thing to act on.
  const unshown = db.createRun({ project_id: p, pr: 6, title: "t", head: "d".repeat(40), base: "b".repeat(40), base_ref: "main", token: "2".repeat(32) });
  const blocked = JSON.parse(verdict("BLOCKED"));
  blocked.verdict.checks[2].focus = true;
  db.updateRun(unshown, { status: "done", outcome: "BLOCKED", verdict: JSON.stringify(blocked) });
  assert.deepEqual(runSummary(db.run_(unshown)!, project, config.baseUrl)?.issues.map((i) => i.kind), ["pre_existing"]);

  const conflict = db.createRun({ project_id: p, pr: 5, title: "t", head: "c".repeat(40), base: "b".repeat(40), base_ref: "main", token: "1".repeat(32) });
  db.updateRun(conflict, { status: "done", outcome: "FAIL", conflict: '["a.ts"]' });
  assert.equal(runSummary(db.run_(conflict)!, project, config.baseUrl), null, "a merge conflict has no verdict");
});

test("every run that ends with an outcome is announced once, also a CI skip or block that started no job", async (t) => {
  t.mock.method(console, "error", () => {});
  const ends: ModuleRunEnd[] = [];
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-webhook-")), SESSION_SECRET: SECRET, BASE_URL: "https://gespann.example" });
  const db = new Db(":memory:");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  saveWebhook(db, config, p, HOOK, ["FAIL", "BLOCKED", "SKIP"], false);
  const sent: string[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).outcome);
    return new Response("gone", { status: 410 });
  }) as unknown as typeof fetch;
  const module = { name: "fixture", runEnded: (e: ModuleRunEnd) => void ends.push(e) };
  const deps = { db, config, fetch: fetchImpl, lookup: PUBLIC, sleep: noSleep, module };
  const server = createApp({ config, db, github: () => { throw new Error("no github"); }, githubReady: () => false, module });
  const newRun = (pr: number) => db.createRun({ project_id: p, pr, title: "Add checkout", head: "a".repeat(40), base: "b".repeat(40), base_ref: "main", token: String(pr).repeat(32) });
  const settle = async (n: number) => {
    for (let i = 0; i < 50 && (sent.length < n || ends.length < n); i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 30));
  };

  // A tested run: its job ran and ended; the orchestrator may report that end twice.
  const tested = newRun(4);
  const job = db.enqueue(p, "run", tested);
  startJob(db, job);
  db.updateRun(tested, { status: "done", outcome: "FAIL", verdict: verdict("FAIL"), finished: new Date().toISOString() });
  endJob(db, job, "done");
  for (let i = 0; i < 2; i++) assert.equal((await server.request(`/internal/jobs/${job}/ended`, { method: "POST", headers: { Host: "localhost:3000", Authorization: `Bearer ${internalToken(SECRET)}` } })).status, 200);
  // CI ended these before any job started (the worker's skip_ci writes status and outcome in one update).
  const skipped = newRun(5);
  db.sql.prepare("update runs set status = 'done', outcome = 'SKIP', error = 'the PR''s other checks failed first (lint)' where id = ?").run(skipped);
  const blocked = newRun(6);
  db.sql.prepare("update runs set status = 'done', outcome = 'BLOCKED', error = 'too many CI results' where id = ?").run(blocked);
  // No outcome, no announcement.
  db.updateRun(newRun(7), { status: "cancelled" });

  await Promise.all([drainRunNotices(deps), drainRunNotices(deps)]);
  await settle(3);
  assert.deepEqual(ends.map((e) => [e.runId, e.outcome]), [[tested, "FAIL"], [skipped, "SKIP"], [blocked, "BLOCKED"]], "each run once, in order");
  assert.deepEqual(sent, ["FAIL", "SKIP", "BLOCKED"], "the webhook gets each once too");
  const { issues, ...rest } = ends[0]!;
  assert.deepEqual({ ...rest, issues: issues.length }, {
    projectId: p,
    repo: "acme/shop",
    runId: tested,
    outcome: "FAIL",
    pr: { number: 4, title: "Add checkout", url: "https://github.com/acme/shop/pull/4" },
    head: "a".repeat(40),
    baseRef: "main",
    checks: { passed: 1, failed: 2, blocked: 0, notApplicable: 0 },
    issues: 1,
    runUrl: `https://gespann.example/runs/${tested}`,
  });
  const last = JSON.parse(db.webhook(p)!.last!) as { ok: boolean; status: number };
  assert.deepEqual([last.ok, last.status], [false, 410], "a receiver that refuses is recorded, never retried for a 410");
});

test("API: a manager adds the webhook, sees no secret again, sends a test and removes it; a reader cannot", async () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-webhook-")), SESSION_SECRET: SECRET });
  const db = new Db(":memory:");
  const r = receiver(204);
  const server = createApp({ config, db, github: () => { throw new Error("no github in this test"); }, githubReady: () => false, fetch: r.fetchImpl, lookup: PUBLIC });
  const owner = db.upsertUser({ github_id: 1, login: "tobi", name: "T", avatar: null });
  const mate = db.upsertUser({ github_id: 2, login: "mate", name: "M", avatar: null });
  for (const u of [owner, mate]) db.setRepos(u.id, [{ role: "read", repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  db.createSession("o".repeat(64), owner.id);
  db.createSession("m".repeat(64), mate.id);
  const p = db.createProject({ owner_id: owner.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  const as = (s: string) => ({ Cookie: `gs=${s.repeat(64)}`, "x-gespann": "1" });
  const post = (path: string, body: unknown, who = "o") => server.request(`/api/projects/${p}${path}`, { method: "POST", headers: { ...as(who), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const detail = async (who = "o") => (await (await server.request(`/api/projects/${p}`, { headers: as(who) })).json()) as { webhook: Record<string, unknown> | null };

  assert.equal((await detail()).webhook, null);
  assert.equal((await post("/webhook", { url: HOOK }, "m")).status, 403, "a reader may not change the setup");
  assert.equal((await post("/webhook", { url: "http://hooks.example.com/x" })).status, 400);
  const added = (await (await post("/webhook", { url: HOOK })).json()) as { secret?: string };
  assert.match(added.secret ?? "", /^whsec_/);
  const shown = JSON.stringify(await detail());
  assert.equal(shown.includes(added.secret!), false, "the secret is never returned again");
  assert.equal(shown.includes("GESPANN_FIXTURE_path_token"), false, "nor the URL's path");
  assert.deepEqual((await detail("m")).webhook?.outcomes, ["FAIL", "BLOCKED"]);

  assert.equal(((await (await post("/webhook", { outcomes: ["PASS"] })).json()) as { secret?: string }).secret, undefined);
  assert.deepEqual((await detail()).webhook?.outcomes, ["PASS"]);
  const rotated = (await (await post("/webhook", { newSecret: true })).json()) as { secret?: string };
  assert.notEqual(rotated.secret, added.secret);

  assert.equal((await post("/webhook/test", {}, "m")).status, 403);
  const sent = (await (await post("/webhook/test", {})).json()) as { result: { ok: boolean; status: number; event: string } };
  assert.deepEqual([sent.result.ok, sent.result.status, sent.result.event], [true, 204, "webhook.test"]);
  const body = JSON.parse(String(r.sent.at(-1)!.init.body)) as Record<string, unknown>;
  assert.equal(body.test, true);
  const h = new Headers(r.sent.at(-1)!.init.headers);
  assert.equal(h.get("x-gespann-signature"), signature(rotated.secret!, Number(h.get("x-gespann-timestamp")), String(r.sent.at(-1)!.init.body)));
  assert.equal(((await detail()).webhook?.last as { ok: boolean }).ok, true);

  assert.equal((await post("/webhook/remove", {}, "m")).status, 403);
  assert.equal((await post("/webhook/remove", {})).status, 200);
  assert.equal((await detail()).webhook, null);
});
