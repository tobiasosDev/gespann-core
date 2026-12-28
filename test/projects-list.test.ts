import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunRow } from "../web/src/api.ts";
import { blocks, type Sort, standing } from "../web/src/projects.ts";

const run = (outcome: RunRow["outcome"], minAgo: number) => ({ status: "done", outcome, created: new Date(Date.now() - minAgo * 60_000).toISOString(), started: null }) as RunRow;
const project = (repo: string, outcome: RunRow["outcome"], minAgo: number) => ({ repo, active: 1, setup: "ready" as const, last: run(outcome, minAgo) });

// 80 green projects under two owners, one failing project under a third owner whose name sorts last.
const projects = [
  ...Array.from({ length: 60 }, (_, i) => project(`acme/service-${i}`, "PASS", i)),
  ...Array.from({ length: 20 }, (_, i) => project(`beta/app-${i}`, "PASS", i)),
  project("zeta/checkout", "FAIL", 500),
];
const owners = ["acme", "beta", "zeta"];
const rows = (s: Sort) => blocks(projects, s, owners).flatMap((b) => b.projects.map((p) => p.repo));

test("needs a look first: a failing project is the first row, whatever owner it sits under", () => {
  assert.equal(rows("attention")[0], "zeta/checkout");
  const [top, ...rest] = blocks(projects, "attention", owners);
  assert.deepEqual([top?.title, top?.owner, top?.projects.length], ["Needs a look", null, 1], "its own block on top, with the full owner/repo name");
  assert.deepEqual(
    rest.map((b) => b.owner),
    ["acme", "beta"],
    "the third owner's block is gone: it had nothing else",
  );
  assert.equal(rows("attention").length, 81, "every project once");
});

test("the other orders keep owner blocks and do not lift anything", () => {
  assert.deepEqual(
    blocks(projects, "name", owners).map((b) => b.owner),
    owners,
  );
  assert.equal(rows("name").at(-1), "zeta/checkout");
  assert.deepEqual(
    blocks([project("acme/old", "PASS", 50), project("acme/mid", "PASS", 10), project("acme/new", "PASS", 1)], "recent", ["acme"])[0]?.projects.map((p) => p.repo),
    ["acme/new", "acme/mid", "acme/old"],
  );
});

test("one owner: one flat block, needs a look first", () => {
  const one = [project("acme/a", "PASS", 1), project("acme/b", "BLOCKED", 90), project("acme/c", "PASS", 2)];
  const b = blocks(one, "attention", ["acme"]);
  assert.equal(b.length, 1);
  assert.deepEqual(
    b[0]?.projects.map((p) => p.repo),
    ["acme/b", "acme/a", "acme/c"],
  );
  assert.equal(standing(one[1]!), "attention");
});
