import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Db } from "../src/server/db.ts";
import { judge } from "../src/verify/verdict.ts";

function setup() {
  const db = new Db(":memory:");
  const server = createApp({ config: loadConfig({ DATA_DIR: "/tmp/gespann-test-data" }), db, github: () => { throw new Error("no github in this test"); }, githubReady: () => false });
  const tobi = db.upsertUser({ github_id: 1, login: "tobi", name: null, avatar: null });
  const eve = db.upsertUser({ github_id: 2, login: "eve", name: null, avatar: null });
  db.setRepos(tobi.id, [{ role: "read", repo_id: 1, installation_id: 9, account: "acme", full_name: "acme/shop", private: true, default_branch: "main" }]);
  const shop = db.createProject({ owner_id: tobi.id, installation_id: 9, repo: "acme/shop", repo_id: 1, default_branch: "main" });
  const mk = (pr: number, checks: number, status: "done" | "running" = "done") => {
    const id = db.createRun({ project_id: shop, pr, title: `PR ${pr}`, head: String(pr).padEnd(40, "a"), base: "b".repeat(40), base_ref: "main", token: String(pr).padEnd(32, "0") });
    const verdict = {
      verdict: "PASS",
      summary: "ok",
      changes: ["Checkout shows the total with tax"],
      checks: Array.from({ length: checks }, (_, i) => ({ expect: `check ${i + 1}`, observed: "seen", result: "pass", proof: [`c${i + 1}.png`] })),
      proof: ["c1.png"],
    };
    db.updateRun(id, { status, outcome: "PASS", verdict: JSON.stringify({ verdict, outcome: "PASS", problems: [] }) });
    return id;
  };
  db.createSession("t".repeat(64), tobi.id);
  db.createSession("e".repeat(64), eve.id);
  const as = (who: "t" | "e") => ({ Cookie: `gs=${who.repeat(64)}`, "x-gespann": "1", "Content-Type": "application/json" });
  return { db, server, mk, as };
}

test("the tester writes what the diff changes into the verdict", () => {
  const raw = JSON.stringify({ verdict: "PASS", summary: "s", changes: [" Total shows tax ", ""], checks: [{ expect: "e", observed: "o", result: "pass", proof: ["a.png"] }], proof: ["a.png"] });
  assert.deepEqual(judge(raw, () => true).verdict?.changes, ["Total shows tax"]);
});

test("Rate: newest unrated run first, its unrated checks in order, then the missing note; a skipped run is gone", async () => {
  const { server, mk, as } = setup();
  const older = mk(4, 2);
  const newer = mk(5, 3);
  mk(6, 2, "running");
  const next = async () => (await (await server.request("/api/rate", { headers: as("t") })).json()) as { run: { run_id: number; changes: string[]; cards: { item: string }[]; missing: boolean } | null; left: number };
  const rate = (body: unknown, who: "t" | "e" = "t") => server.request("/api/rate", { method: "POST", headers: as(who), body: JSON.stringify(body) });

  let n = await next();
  assert.equal(n.left, 2, "a running run is not rated");
  assert.equal(n.run?.run_id, newer);
  assert.deepEqual(n.run?.changes, ["Checkout shows the total with tax"]);
  assert.deepEqual(n.run?.cards.map((c) => c.item), ["check:1", "check:2", "check:3"]);
  const opened = (await (await server.request(`/api/rate?run=${older}`, { headers: as("t") })).json()) as { run: { run_id: number } | null; left: number };
  assert.deepEqual([opened.run?.run_id, opened.left], [older, 2], "the run page's link opens its own run first");

  assert.equal((await rate({ run: newer, item: "check:1", rating: "good" })).status, 200);
  assert.equal((await rate({ run: newer, item: "check:2", rating: "meh" })).status, 400);
  assert.equal((await rate({ run: newer, item: "check:9", rating: "bad" })).status, 400);
  assert.equal((await rate({ run: newer, item: "missing", rating: "good" })).status, 400, "the missing card takes a note only");
  assert.equal((await rate({ run: newer, item: "check:2", rating: "bad" }, "e")).status, 404, "eve cannot see the project");
  n = await next();
  assert.deepEqual(n.run?.cards.map((c) => c.item), ["check:2", "check:3"]);

  await rate({ run: newer, item: "check:2", rating: "bad" });
  await rate({ run: newer, item: "check:3", rating: "neutral" });
  await rate({ run: newer, item: "missing", note: "the tax for a Swiss address" });
  n = await next();
  assert.deepEqual([n.run?.run_id, n.left], [older, 1]);

  await rate({ run: older, item: "run", rating: "skip" });
  assert.deepEqual(await next(), { run: null, left: 0 });

  // A second rating of the same check replaces the first.
  await rate({ run: newer, item: "check:1", rating: "neutral" });
  const { ratings } = (await (await server.request("/api/ratings", { headers: as("t") })).json()) as { ratings: Record<string, unknown>[] };
  const byItem = Object.fromEntries(ratings.filter((r) => r.run_id === newer).map((r) => [r.item, r]));
  assert.equal(byItem["check:1"]?.rating, "neutral");
  assert.deepEqual(
    { ...byItem["check:2"], at: undefined },
    { at: undefined, rater: "tobi", repo: "acme/shop", pr: 5, run_id: newer, head: "5".padEnd(40, "a"), outcome: "PASS", changes: ["Checkout shows the total with tax"], item: "check:2", expect: "check 2", observed: "seen", result: "pass", rating: "bad", note: null },
  );
  assert.equal(byItem.missing?.note, "the tax for a Swiss address");
  assert.equal(((await (await server.request("/api/ratings", { headers: as("e") })).json()) as { ratings: unknown[] }).ratings.length, 0, "each person sees their own");
});

test("Rate omits proof screenshots when media was cleared or the file is missing", async () => {
  const { db, server, mk, as } = setup();
  const kept = mk(7, 2);
  db.updateRun(kept, { files: JSON.stringify(["c1.png"]) });
  const cleared = mk(8, 1);
  db.updateRun(cleared, { files: JSON.stringify(["c1.png"]), media_cleared: "2026-12-01T00:00:00Z" });

  const fetchRun = async (id: number) => (await (await server.request(`/api/rate?run=${id}`, { headers: as("t") })).json()) as { run: { cards: { item: string; proof: string | null }[] } | null };

  assert.deepEqual(
    (await fetchRun(kept)).run?.cards.map((c) => [c.item, c.proof]),
    [["check:1", "c1.png"], ["check:2", null]],
  );
  assert.deepEqual(
    (await fetchRun(cleared)).run?.cards.map((c) => [c.item, c.proof]),
    [["check:1", null]],
  );
});
