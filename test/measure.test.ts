import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { measure, parseMeasureArgs, percentile, readMeasured, sample } from "../src/verify/measure.ts";
import { basePrompt, testerPrompt, type TesterInput } from "../src/verify/prompt.ts";
import { parseRecipe } from "../src/verify/recipe.ts";

test("percentiles are nearest rank", () => {
  const sorted = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(sorted, 50), 50);
  assert.equal(percentile(sorted, 99), 99);
  assert.equal(percentile([7], 99), 7);
  assert.equal(percentile([], 50), 0);
});

test("sample sends every request once, no more than the concurrency at a time", async () => {
  let open = 0;
  let most = 0;
  let sent = 0;
  const send = async () => {
    const n = ++sent;
    most = Math.max(most, ++open);
    await new Promise((r) => setTimeout(r, 2));
    open--;
    return { ok: n % 10 !== 0, status: n % 10 ? "200" : "500" };
  };
  const s = await sample(send, 50, 4);
  assert.equal(sent, 50);
  assert.equal(most, 4);
  assert.equal(s.durations.length, 50);
  assert.equal(s.ok, 45);
  assert.deepEqual(s.statuses, { "200": 45, "500": 5 });
});

test("arguments: repeated headers, bounds and the claim", () => {
  const m = parseMeasureArgs(["/out", "--url", "http://127.0.0.1:3000/api/s?x=1", "--what", "session list", "--expect", "faster", "-H", "Cookie: a=b; c=d", "-H", "X-Team: 1", "-n", "50", "-c", "2"]);
  assert.deepEqual(m.headers, [["Cookie", "a=b; c=d"], ["X-Team", "1"]]);
  assert.equal(m.method, "GET");
  assert.deepEqual([m.requests, m.concurrency], [50, 2]);
  assert.equal(parseMeasureArgs(["/out", "--url", "http://h/", "--what", "w", "--expect", "not_slower", "--data", "{}"]).method, "POST");
  assert.throws(() => parseMeasureArgs(["/out", "--url", "http://h/", "--what", "w", "--expect", "quicker"]), /--expect must be/);
  assert.throws(() => parseMeasureArgs(["/out", "--url", "http://h/", "--what", "w", "--expect", "faster", "-n", "5000"]), /from 10 to 300/);
  assert.throws(() => parseMeasureArgs(["/out", "--url", "file:///etc/passwd", "--what", "w", "--expect", "faster"]), /not an http/);
  assert.throws(() => parseMeasureArgs(["/out", "--url", "http://h/", "--expect", "faster"]), /usage/);
});

test("measure times a real endpoint and keeps header names only", async () => {
  let cookie = "";
  const server = createServer((req, res) => {
    cookie = String(req.headers.cookie ?? "");
    if (req.url === "/slow") setTimeout(() => res.end("ok"), 20);
    else if (req.url === "/private") res.writeHead(302, { Location: "/login" }).end();
    else res.writeHead(req.url === "/missing" ? 404 : 200).end("ok");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const out = mkdtempSync(join(tmpdir(), "measure-"));
  try {
    const fast = await measure(parseMeasureArgs([out, "--url", `http://127.0.0.1:${port}/fast`, "--what", "fast list", "--expect", "faster", "-H", "Cookie: session=secret", "-n", "20", "-c", "2"]));
    assert.equal(cookie, "session=secret");
    assert.deepEqual([fast.ok, fast.total, fast.path], [20, 20, "/fast"]);
    assert.deepEqual(fast.headers, ["Cookie"]);
    assert.ok(!readFileSync(join(out, "measure.json"), "utf8").includes("secret"));
    assert.deepEqual(readMeasured(out), fast);
    const slow = await measure(parseMeasureArgs([out, "--url", `http://127.0.0.1:${port}/slow`, "--what", "slow list", "--expect", "faster", "-n", "10", "-c", "1"]));
    assert.ok(slow.p50 >= 19 && slow.p50 > fast.p50, `${slow.p50} vs ${fast.p50}`);
    const missing = await measure(parseMeasureArgs([out, "--url", `http://127.0.0.1:${port}/missing`, "--what", "gone", "--expect", "faster", "-n", "10"]));
    assert.deepEqual([missing.ok, missing.statuses], [0, { "404": 10 }]);
    // Without the session cookie the app redirects to its sign-in page: fast, but no answer.
    const signedOut = await measure(parseMeasureArgs([out, "--url", `http://127.0.0.1:${port}/private`, "--what", "private list", "--expect", "faster", "-n", "10"]));
    assert.deepEqual([signedOut.ok, signedOut.statuses], [0, { "302": 10 }]);
  } finally {
    server.close();
  }
});

test("readMeasured refuses numbers that do not add up", () => {
  const out = mkdtempSync(join(tmpdir(), "measure-"));
  assert.equal(readMeasured(out), undefined);
  const file = { what: "w", expect: "faster", method: "GET", url: "http://h/", path: "/", headers: [], requests: 10, concurrency: 1, p50: 1, p99: 2, ok: 11, total: 10, statuses: {} };
  writeFileSync(join(out, "measure.json"), JSON.stringify(file));
  assert.equal(readMeasured(out), undefined);
  writeFileSync(join(out, "measure.json"), JSON.stringify({ ...file, ok: 10 }));
  assert.equal(readMeasured(out)?.ok, 10);
});

const input = (over: Partial<TesterInput> = {}): TesterInput => ({
  repo: "o/r", pr: 7, head: "h", base: "main", url: "http://127.0.0.1:4000/", out: "/run/out", work: "/run/work", criteria: "", recipe: parseRecipe("version: 1\ntrigger: { paths: [\"**\"] }\nenv:\n  up: \"true\"\n  down: \"true\"\n  url: http://127.0.0.1:4000/\n"), ...over,
});

test("the tester measures a speed claim and the base tester repeats the same call", () => {
  const tester = testerPrompt(input());
  assert.match(tester, /gespann measure \/run\/out --url/);
  assert.doesNotMatch(tester, /speed, cost, load/);
  const measured = { what: "session list", expect: "faster" as const, method: "POST", url: "http://127.0.0.1:4000/api/s?x=1", path: "/api/s?x=1", headers: ["Cookie"], data: "{\"a\":\"it's\"}", requests: 100, concurrency: 4, p50: 254, p99: 264, ok: 100, total: 100, statuses: { "200": 100 } };
  const only = basePrompt({ ...input({ url: "http://127.0.0.1:5000/" }), claims: [], measure: measured });
  assert.match(only, /gespann measure \/run\/out --url 'http:\/\/127.0.0.1:5000\/api\/s\?x=1' --what 'session list' --expect faster --method POST --data '\{"a":"it'\\''s"\}' -n 100 -c 4/);
  assert.match(only, /with this header as `-H "Name: value"`, their values taken from this copy after you signed in: Cookie\./);
  assert.match(only, /"verdict":"SKIP"/);
  assert.doesNotMatch(only, /The checks, as the PR's tester wrote them/);
  const both = basePrompt({ ...input(), claims: [{ expect: "e", observed: "o", pre_existing: "p" }], measure: measured });
  assert.match(both, /First, before the checks below/);
  assert.match(both, /The checks, as the PR's tester wrote them/);
});
