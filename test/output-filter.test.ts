import assert from "node:assert/strict";
import { test } from "node:test";
import { outputFilter } from "../src/verify/output.ts";

test("transported credentials are removed without changing adjacent evidence", () => {
  const secret = "synthetic opaque value";
  const filter = outputFilter([secret]);
  for (const transport of [Buffer.from(secret).toString("base64"), "synthetic\n opaque value", "synthetic\x1b[31m opaque value"]) {
    assert.equal(filter(`before\n${transport}\nafter`), `before\n${filter(secret)}\nafter`);
  }
});

import { filteredOutput } from "../src/verify/output-stream.ts";
import { filterEvidence } from "../src/verify/output.ts";

test("service logs preserve large lines, recover after unfinished PEM and match across writes", async () => {
  const large = "a".repeat(1050000);
  const text = ["start\nsynthetic\n", " opaque value\n", large, "\n-----BEGIN PRIVATE KEY-----\nYWJjZA==\n", "ordinary evidence continues!\n"];
  let output = "";
  for await (const part of filteredOutput((async function* () { yield* text; })(), ["synthetic opaque value"])) output += part;
  assert.ok(output.includes(large));
  assert.ok(output.includes("ordinary evidence continues!"));
  assert.ok(!output.includes("synthetic") && !output.includes("YWJjZA"));
});

test("typed fields survive when a short credential equals a verdict", () => {
  const result = filterEvidence({ outcome: "PASS", summary: "said PASS", id: "c1" }, outputFilter(["PASS"]));
  assert.equal(result.outcome, "PASS");
  assert.equal(result.id, "c1");
  assert.doesNotMatch(result.summary, /PASS/);
});
