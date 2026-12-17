import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db, type Run } from "../src/server/db.ts";
import type { Github } from "../src/server/github.ts";
import type { Mail, Mailer } from "../src/server/mail.ts";
import { overview, overviewWeeks } from "../src/server/overview.ts";
import { CAUSES, reportMail, sendWeeklyReports, validWeek, weeklyReport, weekOf } from "../src/server/report.ts";

const BASE = "https://gespann.example.com";
/** Monday 2026-11-23 to Sunday 2026-11-29 (UTC). */
const WEEK = "2026-11-23";
const IN = (dayOfWeek: number, hour = 12) => new Date(Date.parse(`${WEEK}T00:00:00Z`) + dayOfWeek * 86_400_000 + hour * 3_600_000).toISOString();

function fakeMailer(fail = false): Mailer & { sent: Mail[] } {
  const sent: Mail[] = [];
  return {
    sends: true,
    sent,
    send: async (m) => {
      if (fail) throw new Error("smtp down");
      sent.push(m);
    },
  };
}

const pass = { verdict: { verdict: "PASS", summary: "", checks: [{ expect: "a", observed: "ok", result: "pass" }], proof: ["a.png"] }, outcome: "PASS", problems: [] };
const fail = { verdict: { verdict: "FAIL", summary: "", checks: [{ expect: "total", observed: "wrong total", result: "fail" }], proof: [] }, outcome: "FAIL", problems: [] };
const blocked = { verdict: { verdict: "BLOCKED", summary: "", checks: [{ expect: "invoice", observed: "no SMTP", result: "blocked", fix: "a fake mail provider" }], proof: [] }, outcome: "BLOCKED", problems: [] };
const broken = { verdict: null, outcome: "FAIL", problems: ["the tester wrote no verdict.json"] };
const preExisting = { verdict: { verdict: "FAIL", summary: "", checks: [{ expect: "x", observed: "y", result: "fail", pre_existing: "main too" }, { expect: "z", observed: "z", result: "blocked", fix: "seed data" }], proof: [] }, outcome: "BLOCKED", problems: [] };

function world(path = ":memory:") {
  const db = new Db(path);
  // The orchestrator's journal table, as orchestrator/src/db.rs creates it.
  db.sql.exec("create table if not exists job_steps (job_id integer not null, key text not null, result text not null, primary key (job_id, key))");
  const u = db.upsertUser({ github_id: 1, login: "tobi", name: "Tobi", avatar: null });
  const p = db.createProject({ owner_id: u.id, installation_id: 1, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  const run = (pr: number, head: string, finished: string, fields: Partial<Run> & { judged?: unknown; steps?: string[] } = {}) => {
    const { judged, steps, ...rest } = fields;
    const id = db.createRun({ project_id: p, pr, title: `Change ${pr}`, head, base: "b", base_ref: "main", token: "t".repeat(32) });
    db.updateRun(id, { status: "done", finished, ...(judged ? { outcome: (judged as { outcome: Run["outcome"] }).outcome, verdict: JSON.stringify(judged) } : {}), ...rest });
    const job = db.enqueue(p, "run", id);
    for (const k of steps ?? []) db.sql.prepare("insert into job_steps (job_id, key, result) values (?, ?, 'null')").run(job, k);
    return id;
  };
  return { db, u, p, run };
}

/** One of every kind of run, so each count is known. */
function seed(w: ReturnType<typeof world>) {
  const { run } = w;
  run(1, "a1", IN(0), { judged: pass });
  run(2, "b1", IN(0), { judged: { ...pass, outcome: "SKIP", verdict: { ...pass.verdict, verdict: "SKIP" } } });
  // A real bug: the next commit of the PR passed, after the week.
  const bug = run(3, "c1", IN(1), { judged: fail });
  run(3, "c2", IN(8), { judged: pass });
  // An environment gap; the repair fixed it and the second attempt passed.
  run(4, "d1", IN(1), { judged: blocked });
  run(5, "e1", IN(2), { judged: pass, steps: ["repair.stage", "a2.reset"] });
  // A repair that tried and failed: the first result (BLOCKED) stands.
  run(6, "f1", IN(2), { judged: blocked, steps: ["repair.stage"] });
  // A false alarm: the same head passed on a rerun.
  run(7, "g1", IN(3), { judged: fail });
  run(7, "g1", IN(3, 14), { judged: pass });
  // The run broke: no verdict.
  run(8, "h1", IN(4), { judged: broken });
  // No evidence yet: a later SKIP shows nothing about the failed flow.
  run(9, "i1", IN(5), { judged: fail });
  run(9, "i2", IN(8), { judged: { ...pass, outcome: "SKIP", verdict: { ...pass.verdict, verdict: "SKIP" } } });
  // A failure only on the base branch does not count; the blocked check makes it a gap.
  run(10, "j1", IN(5), { judged: preExisting, steps: ["repair.stage", "a2.reset"] });
  // Not verdicts: could not test, a merge conflict, a cancelled run, and runs outside the week.
  run(11, "k1", IN(6), { status: "failed", outcome: "FAIL", error: "sandbox did not start" });
  run(12, "l1", IN(6), { conflict: '["a.ts"]' });
  run(13, "m1", IN(6), { status: "cancelled" });
  run(14, "n1", IN(-1), { judged: fail });
  run(14, "n2", IN(7), { judged: pass });
  w.db.setPrClosed(w.p, 1, { at: IN(2), merged: true });
  w.db.setPrClosed(w.p, 3, { at: IN(9), merged: true });
  return { bug };
}

test("weeks start on Monday (UTC), and a week parameter must be a real date", () => {
  assert.equal(weekOf(Date.parse("2026-11-29T23:59:59Z")), "2026-11-23", "Sunday belongs to the week before");
  assert.equal(weekOf(Date.parse("2026-11-30T00:00:00Z")), "2026-11-30");
  assert.equal(weekOf(Date.parse("2026-12-03T10:00:00Z")), "2026-11-30");
  assert.ok(validWeek("2026-11-23"));
  assert.ok(!validWeek("2026-02-30"));
  assert.ok(!validWeek("23.11.2026"));
  assert.ok(!validWeek(undefined));
});

test("the weekly report counts every run that ended in the week once, and every FAIL and BLOCKED gets one cause", () => {
  const w = world();
  const { bug } = seed(w);
  const r = weeklyReport(w.db, { id: w.p, repo: "acme/shop" }, "2026-11-25", Date.parse("2026-12-01T00:00:00Z"));
  assert.deepEqual([r.week, r.end, r.partial], ["2026-11-23", "2026-11-29", false]);
  assert.deepEqual(r.verdicts, { PASS: 3, FAIL: 4, BLOCKED: 3, SKIP: 1, total: 11 });
  assert.equal(r.errors, 1);
  assert.equal(r.conflicts, 1);
  assert.equal(r.runs, r.verdicts.total + r.errors + r.conflicts, "runs = verdicts + could not test + conflicts");
  assert.equal(r.prs, 10, "PRs 1 to 10 have a verdict; 11 and 12 were not tested");
  assert.deepEqual(r.causes, { real_bug: 1, environment_gap: 3, false_alarm: 1, other: 1, unclear: 1 });
  assert.equal(Object.values(r.causes).reduce((a, b) => a + b, 0), r.verdicts.FAIL + r.verdicts.BLOCKED, "causes sum to FAIL + BLOCKED");
  assert.deepEqual(r.healed, { tried: 3, fixed: 2, data: 0, after: { PASS: 1, FAIL: 0, BLOCKED: 1, SKIP: 0, error: 0 } });
  assert.equal(r.merged, 1, "PR 1 merged in the week, PR 3 after it");
  const real = r.items.find((i) => i.run === bug);
  assert.equal(real?.cause, "real_bug");
  assert.match(real?.evidence ?? "", /c2 passed in run #\d+/);
  assert.match(r.items.find((i) => i.pr === 7)?.evidence ?? "", /same head passed on a rerun/);
  assert.match(r.items.find((i) => i.pr === 4)?.evidence ?? "", /a fake mail provider/);
  assert.equal(r.items.find((i) => i.pr === 8)?.cause, "other");
  assert.equal(r.items.find((i) => i.pr === 9)?.cause, "unclear", "a later SKIP is no fix");
});

test("a week that is still running says so; an empty week has zeros", () => {
  const w = world();
  seed(w);
  assert.equal(weeklyReport(w.db, { id: w.p, repo: "acme/shop" }, WEEK, Date.parse("2026-11-27T00:00:00Z")).partial, true);
  const empty = weeklyReport(w.db, { id: w.p, repo: "acme/shop" }, "2026-11-02", Date.parse("2026-12-01T00:00:00Z"));
  assert.deepEqual([empty.runs, empty.prs, empty.verdicts.total, empty.items.length], [0, 0, 0, 0]);
});

test("without the orchestrator's journal table, no repair is counted", () => {
  const db = new Db(":memory:");
  assert.equal(db.repairSteps([1, 2]).size, 0);
});

test("the mail lists the same numbers as the page, each share with its total", () => {
  const w = world();
  seed(w);
  const r = weeklyReport(w.db, { id: w.p, repo: "acme/shop" }, WEEK, Date.parse("2026-12-01T00:00:00Z"));
  const m = reportMail(BASE, r, { ...(w.db.user(w.u.id) as NonNullable<ReturnType<Db["user"]>>), email: "tobi@example.com" });
  assert.equal(m.subject, "gespann weekly report for acme/shop: 10 PRs tested, 2026-11-23 to 2026-11-29");
  assert.match(m.text, /Verdicts: 11 \(PASS 3, FAIL 4, BLOCKED 3, SKIP 1\)/);
  assert.match(m.text, /Not tested: 1 could not test, 1 merge conflict/);
  assert.match(m.text, /Why the 7 FAIL and BLOCKED verdicts happened:/);
  assert.match(m.text, /- Real bugs: 1 \/ 7\n- Environment gaps: 3 \/ 7\n- False alarms: 1 \/ 7\n- Run broke: 1 \/ 7\n- Not clear yet: 1 \/ 7/);
  assert.match(m.text, /Gaps gespann fixed itself: 2 of 3 tries\./);
  assert.match(m.text, /After the fix: PASS 1, FAIL 0, BLOCKED 1, SKIP 0, could not test 0\./);
  assert.match(m.text, /Details: https:\/\/gespann\.example\.com\/projects\/1\/report\?week=2026-11-23/);
});

test("the weekly mail goes out once per project and week, for the week that ended last, to an owner who wants it", async () => {
  const w = world();
  seed(w);
  const mailer = fakeMailer();
  const at = (iso: string) => () => Date.parse(iso);
  const d = { db: w.db, baseUrl: BASE, mailer };
  assert.deepEqual(await sendWeeklyReports({ ...d, now: at("2026-11-30T01:00:00Z") }), [], "no address, no mail");
  w.db.offerEmail(w.u.id, "tobi@example.com", "github");
  assert.deepEqual(await sendWeeklyReports({ ...d, now: at("2026-11-30T02:00:00Z") }), [w.p]);
  assert.deepEqual(await sendWeeklyReports({ ...d, now: at("2026-12-01T09:00:00Z") }), [], "once per week");
  assert.equal(mailer.sent.length, 1);
  assert.match(mailer.sent[0]?.subject ?? "", /2026-11-23 to 2026-11-29/);
  // The next week had runs only on Monday 2026-11-30 (PR 3's second commit, PR 14's): its mail comes on 2026-12-07.
  assert.deepEqual(await sendWeeklyReports({ ...d, now: at("2026-12-07T01:00:00Z") }), [w.p]);
  assert.match(mailer.sent[1]?.text ?? "", /Verdicts: 3 \(PASS 2, FAIL 0, BLOCKED 0, SKIP 1\)/);
  // A week with merges and no test: the mail says so.
  w.db.setPrClosed(w.p, 30, { at: "2026-12-09T10:00:00.000Z", merged: true });
  assert.deepEqual(await sendWeeklyReports({ ...d, now: at("2026-12-14T01:00:00Z") }), [w.p]);
  assert.match(mailer.sent[2]?.text ?? "", /PRs tested: 0\nVerdicts: 0 \(PASS 0, FAIL 0, BLOCKED 0, SKIP 0\)/);
  assert.match(mailer.sent[2]?.text ?? "", /Merged PRs: 1/);
  // Turned off in Settings → Mail.
  w.db.setAlertRule(w.u.id, { category: "weekly", on: 0, after: 1 });
  w.run(20, "z1", "2026-12-15T10:00:00.000Z", { judged: pass });
  assert.deepEqual(await sendWeeklyReports({ ...d, now: at("2026-12-21T01:00:00Z") }), []);
});

test("without a mail server nothing is marked, so the mail goes out once one is set up", async () => {
  const w = world();
  seed(w);
  w.db.offerEmail(w.u.id, "tobi@example.com", "github");
  const now = () => Date.parse("2026-11-30T02:00:00Z");
  const off: Mailer & { sent: Mail[] } = { ...fakeMailer(), sends: false };
  assert.deepEqual(await sendWeeklyReports({ db: w.db, baseUrl: BASE, mailer: off, now }), []);
  assert.deepEqual(await sendWeeklyReports({ db: w.db, baseUrl: BASE, mailer: fakeMailer(), now }), [w.p]);
});

test("a failed send is tried again on the next call", async () => {
  const w = world();
  seed(w);
  w.db.offerEmail(w.u.id, "tobi@example.com", "github");
  const now = () => Date.parse("2026-11-30T02:00:00Z");
  assert.deepEqual(await sendWeeklyReports({ db: w.db, baseUrl: BASE, mailer: fakeMailer(true), now }), []);
  const ok = fakeMailer();
  assert.deepEqual(await sendWeeklyReports({ db: w.db, baseUrl: BASE, mailer: ok, now }), [w.p]);
  assert.equal(ok.sent.length, 1);
});

test("GET /api/projects/:id/report: the project's report for a week, only for those who see the project", async () => {
  const w = world();
  seed(w);
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-report-")), SESSION_SECRET: "report-test-secret-report-test-secret", BASE_URL: BASE });
  w.db.setRepos(w.u.id, [{ role: "read", repo_id: 1, installation_id: 1, account: "acme", full_name: "acme/shop", private: 1, default_branch: "main" }]);
  w.db.createSession("s".repeat(64), w.u.id);
  const other = w.db.upsertUser({ github_id: 2, login: "eve", name: null, avatar: null });
  w.db.setRepos(other.id, []);
  w.db.createSession("e".repeat(64), other.id);
  const server = createApp({ config, db: w.db, github: () => ({}) as Github, githubReady: () => false, mailer: fakeMailer() });
  const get = (path: string, sid = "s") => server.request(path, { headers: { Cookie: `gs=${sid.repeat(64)}` } });
  const res = await get(`/api/projects/${w.p}/report?week=2026-11-26`);
  assert.equal(res.status, 200);
  const r = (await res.json()) as { week: string; verdicts: { total: number } };
  assert.deepEqual([r.week, r.verdicts.total], ["2026-11-23", 11]);
  assert.equal((await get(`/api/projects/${w.p}/report?week=nope`)).status, 400);
  assert.equal((await get(`/api/projects/${w.p}/report`, "e")).status, 404, "another user's project");
  assert.equal((await server.request(`/api/projects/${w.p}/report`)).status, 401);
});

test("push latency counts the first published verdict across retries; incomplete phases do not rank", () => {
  const { db, p, run } = world();
  const push = Date.parse(IN(1));
  const clock = (pr: number, sha: string, published: number | null, pushed: number | null = push) => {
    const id = run(pr, sha, IN(1, 14), { judged: pass });
    db.sql.prepare("insert into run_clocks(run_id,pushed,published) values(?,?,?)").run(id, pushed, published);
    return id;
  };
  const measured = clock(1, "a", push + 600_000);
  clock(1, "a", push + 900_000);
  clock(2, "b", push + 200_000);
  clock(3, "c", null);
  clock(4, "d", push + 50, null);
  const phase = db.sql.prepare("insert into run_spans(run_id,attempt,phase,started,ended) values(?,2,?,?,?)");
  phase.run(measured, "Repair", push, push + 50_000);
  phase.run(measured, "Repair", push, push + 10_000);
  phase.run(measured, "Upload", push, push + 20_000);
  phase.run(measured, "Check", push, null);
  const t = weeklyReport(db, { id: p, repo: "acme/shop" }, WEEK).timing;
  assert.deepEqual([t.samples,t.median_ms,t.p90_ms], [2,400_000,600_000]);
  assert.deepEqual(t.slowest.slice(0,2).map(s => ({...s})), [{phase:"Repair",ms:60_000},{phase:"Upload",ms:20_000}]);
  assert.ok(!t.slowest.some(s => s.phase === "Check"));
});

test("a failed publication stays visible and does not end push-to-verdict time", async () => {
  const { publishPhase, runSpans, recordPush } = await import("../src/server/timings.ts");
  const w = world();
  const id = w.run(3, "abc", IN(1), { judged: pass });
  const at = Date.parse(w.db.run_(id)!.created);
  const gh = {asInstallation: async () => [
    {ref:"refs/heads/unrelated",after:"abc",activity_type:"push",timestamp:new Date(at-10).toISOString()},
    {ref:"refs/heads/topic",after:"abc",activity_type:"push",timestamp:new Date(at-1000).toISOString()},
  ]} as unknown as Github;
  await recordPush(w.db, gh, 1, {head:{ref:"topic",sha:"abc",repo:{full_name:"example/shop"}}} as import("../src/server/github.ts").PullRequest,id);
  await assert.rejects(publishPhase(w.db,id,"Publish check",async () => { throw new Error("offline"); }, true), /offline/);
  assert.equal(runSpans(w.db,id).at(-1)?.outcome,"error");
  const clock = () => w.db.sql.prepare("select pushed,published from run_clocks where run_id=?").get(id);
  assert.equal(clock()?.pushed,at-1000);
  assert.equal(clock()?.published,null);
  await publishPhase(w.db,id,"Publish check",async () => {},true);
  const published = clock()?.published;
  assert.ok(published);
  await publishPhase(w.db,id,"Publish check",async () => {},true);
  assert.equal(clock()?.published,published);
});

test("publishing a verdict never waits for an unavailable SQLite writer", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { publishPhase, runSpans } = await import("../src/server/timings.ts");
  const dir = mkdtempSync(join(tmpdir(), "gespann-timing-"));
  const path = join(dir, "db.sqlite");
  const w = world(path);
  const run = w.run(1, "head", IN(1));
  const lock = new DatabaseSync(path);
  try {
    lock.exec("begin immediate");
    const start = performance.now();
    assert.equal(await publishPhase(w.db,run,"Publish check",async () => "published",true), "published");
    assert.ok(performance.now() - start < 1000, "the 5 s database busy timeout must stay off the verdict path");
    for (const until = Date.now()+3000; !runSpans(w.db,run).some(s => s.phase === "Timing incomplete"); ) {
      assert.ok(Date.now()<until,"a dropped timing write is visible");
      await new Promise(resolve => setTimeout(resolve,10));
    }
    lock.exec("rollback");
    await publishPhase(w.db,run,"Publish comment",async () => {});
    for (const until = Date.now()+3000; !runSpans(w.db,run).some(s => s.phase === "Publish comment" && s.outcome === "ok"); ) {
      assert.ok(Date.now()<until,"the real writer resumes after contention");
      await new Promise(resolve => setTimeout(resolve,10));
    }
  } finally {
    lock.close();
    await w.db.close();
    rmSync(dir,{recursive:true,force:true});
  }
});

test("closing a database waits for its timing writer to release the SQLite files", async (t) => {
  const { publishPhase, runSpans } = await import("../src/server/timings.ts");
  const dir = mkdtempSync(join(tmpdir(), "gespann-timing-close-"));
  const path = join(dir, "db.sqlite");
  const { db, run: createRun } = world(path);
  t.after(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const run = createRun(1, "head", IN(1));
  await publishPhase(db, run, "Publish check", async () => {});
  const deadline = performance.now() + 5000;
  while (!runSpans(db, run).some((span) => span.phase === "Publish check" && span.outcome === "ok")) {
    assert.ok(performance.now() < deadline, "timing writer committed its update");
    await delay(10);
  }
  assert.ok(existsSync(path + "-wal"));
  assert.ok(existsSync(path + "-shm"));

  await Promise.all([db.close(), db.close()]);
  assert.equal(db.sql.isOpen, false);
  assert.equal(existsSync(path + "-wal"), false, "the last SQLite writer closed the WAL");
  assert.equal(existsSync(path + "-shm"), false, "the last SQLite writer closed shared memory");
});

test("the timing writer preserves queue transitions through a brief SQLite write lock", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { waitPhase, runSpans } = await import("../src/server/timings.ts");
  const dir = mkdtempSync(join(tmpdir(), "gespann-timing-burst-"));
  const path = join(dir, "db.sqlite");
  const w = world(path);
  const id = w.run(1, "head", IN(1));
  const lock = new DatabaseSync(path);
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const expectPhase = async (phase: string) => {
    for (const deadline = Date.now() + 3_000; !runSpans(w.db, id).some(span => span.phase === phase); ) {
      assert.ok(Date.now() < deadline, `missing ${phase} timing`);
      await pause(10);
    }
  };
  try {
    waitPhase(w.db, id, "Upstream CI");
    await expectPhase("Upstream CI");
    lock.exec("begin immediate");
    waitPhase(w.db, id, "Queue wait");
    await pause(40);
    lock.exec("rollback");
    for (const deadline = Date.now() + 3_000; ; ) {
      const spans = runSpans(w.db, id);
      assert.ok(!spans.some(span => span.phase === "Timing incomplete"), "the queue transition was dropped");
      if (spans.some(span => span.phase === "Upstream CI" && span.ended !== null)) break;
      assert.ok(Date.now() < deadline, "upstream CI should close when sandbox queue wait starts");
      await pause(10);
    }
  } finally {
    lock.close();
    w.db.sql.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("the overview adds up the weekly reports, counts FAILs not fixed yet apart and lists the real bugs found", () => {
  const w = world();
  const { bug } = seed(w);
  const now = Date.parse("2026-12-01T00:00:00Z");
  // Two Codex steps of the bug's run (tester and repair), in two jobs of it.
  for (const [step, input, cached, output] of [["tester", 1000, 900, 20], ["repair", 500, 100, 5]] as const) {
    const job = Number(w.db.sql.prepare("insert into jobs (project_id, kind, status, run_id, created) values (?, 'repair', 'done', ?, ?)").run(w.p, bug, "2026-11-30T00:00:00Z").lastInsertRowid);
    w.db.sql.prepare("insert into agent_usage (job_id, step, provider, input, cached, output, created) values (?, ?, 'codex', ?, ?, ?, ?)").run(job, step, input, cached, output, "2026-11-30T00:00:00Z");
  }
  const o = overview(w.db, [{ id: w.p, repo: "acme/shop" }], 3, now);
  const tokens = { runs: 1, input: 1500, cached: 1000, output: 25 };
  assert.deepEqual([o.totals.tokens, o.by_project[0]?.tokens], [tokens, tokens], "every step of the run, once");
  assert.equal(o.by_week.reduce((a, x) => a + x.tokens.input, 0), 1500);
  assert.deepEqual([o.from, o.to, o.weeks], ["2026-11-16", "2026-12-06", 3]);
  assert.deepEqual(o.by_week.map((x) => x.week), ["2026-11-16", "2026-11-23", "2026-11-30"]);
  for (const week of o.by_week) {
    const r = weeklyReport(w.db, { id: w.p, repo: "acme/shop" }, week.week, now);
    assert.deepEqual([week.verdicts, week.causes, week.prs], [r.verdicts, r.causes, r.prs], `week ${week.week} matches its weekly report`);
  }
  for (const c of CAUSES) assert.equal(o.totals.causes[c], o.by_week.reduce((a, x) => a + x.causes[c], 0), c);
  assert.equal(o.totals.causes.real_bug, 2, "PR 3 in the week, PR 14 the week before");
  assert.equal(o.totals.prs, 11, "PRs 1 to 10 and 14 have a verdict; PR 3 and 14, tested in two weeks, count once");
  assert.deepEqual(o.totals.still_failing, { verdicts: 2, prs: 2 }, "PR 9: a later SKIP is no fix; PR 8 failed without a verdict file and no run passed since");
  assert.deepEqual(o.by_project.map((p) => [p.repo, p.verdicts.total]), [["acme/shop", o.totals.verdicts.total]]);
  assert.deepEqual(o.latest_bugs.map((b) => [b.pr, b.expected, b.url]), [[3, "total", `/runs/${bug}`], [14, "total", o.latest_bugs[1]?.url]]);
  assert.equal(o.latest_bugs[0]?.title, "Change 3");
  assert.ok(o.latest_bugs[0]?.fixed_by);
});

test("the overview of a new user has empty weeks; the weeks are capped", () => {
  const db = new Db(":memory:");
  const o = overview(db, [], 12, Date.parse("2026-12-01T00:00:00Z"));
  assert.equal(o.by_week.length, 12);
  assert.deepEqual([o.runs, o.totals.verdicts.total, o.by_project.length, o.latest_bugs.length, o.projects_counted], [0, 0, 0, 0, 0]);
  assert.deepEqual([overviewWeeks(undefined), overviewWeeks("4"), overviewWeeks("999"), overviewWeeks("0"), overviewWeeks("x")], [12, 4, 52, 1, 12]);
});

test("GET /api/overview counts only the projects the user can see", async () => {
  const w = world();
  seed(w);
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-overview-")), SESSION_SECRET: "report-test-secret-report-test-secret", BASE_URL: BASE });
  w.db.setRepos(w.u.id, [{ role: "read", repo_id: 1, installation_id: 1, account: "acme", full_name: "acme/shop", private: 1, default_branch: "main" }]);
  w.db.createSession("s".repeat(64), w.u.id);
  const other = w.db.upsertUser({ github_id: 2, login: "eve", name: null, avatar: null });
  w.db.setRepos(other.id, []);
  w.db.createSession("e".repeat(64), other.id);
  const server = createApp({ config, db: w.db, github: () => ({}) as Github, githubReady: () => false, mailer: fakeMailer() });
  const get = (path: string, sid = "s") => server.request(path, { headers: { Cookie: `gs=${sid.repeat(64)}` } });
  const mine = (await (await get("/api/overview?weeks=520")).json()) as { weeks: number; projects_counted: number; runs: number };
  assert.deepEqual([mine.weeks, mine.projects_counted], [52, 1]);
  assert.ok(mine.runs > 0);
  const theirs = (await (await get("/api/overview", "e")).json()) as { weeks: number; projects_counted: number; runs: number };
  assert.deepEqual([theirs.weeks, theirs.projects_counted, theirs.runs], [12, 0, 0], "another user's project is not counted");
  assert.equal((await server.request("/api/overview")).status, 401);
});

test("GET /api/overview checks repository access first, like the project list", async () => {
  const w = world();
  seed(w);
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "gespann-overview-")), SESSION_SECRET: "report-test-secret-report-test-secret", BASE_URL: BASE });
  w.db.setRepos(w.u.id, [{ role: "read", repo_id: 1, installation_id: 1, account: "acme", full_name: "acme/shop", private: 1, default_branch: "main" }]);
  w.db.createSession("s".repeat(64), w.u.id);
  // A returning user: the repository list from the last sign-in is too old to read projects from.
  w.db.sql.prepare("update users set repos_synced = ? where id = ?").run(new Date(Date.now() - 8 * 86_400_000).toISOString(), w.u.id);
  const server = createApp({ config, db: w.db, github: () => ({}) as Github, githubReady: () => false, mailer: fakeMailer() });
  const get = (path: string) => server.request(path, { headers: { Cookie: `gs=${"s".repeat(64)}` } });
  const projects = await get("/api/projects");
  const res = await get("/api/overview");
  assert.notEqual(res.status, 200, "not an empty overview that says there is no project");
  assert.equal(res.status, projects.status);
});

test("a FAIL counts as still failing until a later run of the PR passed, also without a verdict file", () => {
  const w = world();
  w.run(1, "a1", IN(1), { judged: broken });
  const o = overview(w.db, [{ id: w.p, repo: "acme/shop" }], 2, Date.parse("2026-12-01T00:00:00Z"));
  assert.deepEqual(o.totals.still_failing, { verdicts: 1, prs: 1 });
});

test("a FAIL on a head that passed before is no real bug, also when a later commit passed", () => {
  const w = world();
  w.run(1, "a1", IN(0), { judged: pass });
  w.run(1, "a1", IN(1), { judged: fail });
  w.run(1, "a2", IN(2), { judged: pass });
  const now = Date.parse("2026-12-01T00:00:00Z");
  const r = weeklyReport(w.db, { id: w.p, repo: "acme/shop" }, WEEK, now);
  assert.equal(r.items[0]?.cause, "unclear", "the same head passed, so it is no real bug; no rerun passed, so it is no false alarm either");
  const o = overview(w.db, [{ id: w.p, repo: "acme/shop" }], 2, now);
  assert.deepEqual([o.totals.causes.real_bug, o.totals.causes.false_alarm, o.latest_bugs.length], [0, 0, 0]);
  w.run(1, "a1", IN(3), { judged: pass });
  assert.equal(weeklyReport(w.db, { id: w.p, repo: "acme/shop" }, WEEK, now).items[0]?.cause, "false_alarm", "a rerun of the same head passed afterwards");
});

test("the overview lists every project counted, also one without a test in the period", () => {
  const w = world();
  w.run(1, "a1", IN(0), { judged: pass });
  const idle = w.db.createProject({ owner_id: w.u.id, installation_id: 1, repo: "acme/idle", repo_id: 2, default_branch: "main" });
  const o = overview(w.db, [{ id: w.p, repo: "acme/shop" }, { id: idle, repo: "acme/idle" }], 2, Date.parse("2026-12-01T00:00:00Z"));
  assert.deepEqual(o.by_project.map((p) => [p.repo, p.verdicts.total, p.prs]), [["acme/shop", 1, 1], ["acme/idle", 0, 0]]);
});
