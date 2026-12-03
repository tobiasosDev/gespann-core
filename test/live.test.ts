import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { peek, retryDelay, staleNow, watch } from "../web/src/live.ts";

type Answer = { status: number; body: unknown } | "offline";

/** Answers the web app's requests in order; the last answer repeats. */
function serve(answers: Answer[]): { calls: () => number } {
  let n = 0;
  mock.method(globalThis, "fetch", async () => {
    const a = answers[Math.min(n++, answers.length - 1)];
    if (a === "offline" || a === undefined) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(a.body), { status: a.status, statusText: a.status >= 500 ? "Internal Server Error" : "OK" });
  });
  return { calls: () => n };
}

const settle = () => new Promise<void>((r) => setImmediate(r));

test("retries wait 2, 4, 8, 16 and then 30 seconds", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 9].map(retryDelay), [2000, 4000, 8000, 16000, 30000, 30000]);
});

test("a server error keeps its status, is retried, and the page loads once the server answers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const s = serve([{ status: 500, body: { error: "database is locked" } }, { status: 200, body: { ok: 1 } }]);
  const stop = watch("/a", () => undefined);
  await settle();
  assert.equal(peek("/a").status, 500);
  assert.equal(peek("/a").error, "database is locked");
  assert.equal(peek("/a").data, null);
  t.mock.timers.tick(2000);
  await settle();
  assert.equal(s.calls(), 2);
  assert.deepEqual(peek("/a").data, { ok: 1 });
  assert.equal(peek("/a").error, null);
  assert.ok(peek("/a").okAt > 0);
  stop();
  mock.restoreAll();
});

test("offline is status 0, and a 404 is not retried", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  serve(["offline"]);
  const stopOffline = watch("/b", () => undefined);
  await settle();
  assert.equal(peek("/b").status, 0);
  stopOffline();
  mock.restoreAll();

  const s = serve([{ status: 404, body: { error: "run not found" } }]);
  const stop = watch("/c", () => undefined);
  await settle();
  assert.equal(peek("/c").status, 404);
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(s.calls(), 1);
  stop();
  mock.restoreAll();
});

test("live data a reload could not refresh is stale since it loaded, until a reload works", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  serve([{ status: 200, body: { ok: 1 } }, "offline", { status: 200, body: { ok: 2 } }]);
  const stop = watch("/d", () => undefined, () => true, 1000);
  await settle();
  const loaded = peek("/d").okAt;
  assert.equal(staleNow(), null);
  t.mock.timers.tick(1000);
  await settle();
  // The page keeps what it showed, and says since when.
  assert.deepEqual(peek("/d").data, { ok: 1 });
  assert.deepEqual(staleNow(), { since: loaded, offline: true });
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(peek("/d").data, { ok: 2 });
  assert.equal(staleNow(), null);
  stop();
  mock.restoreAll();
});
