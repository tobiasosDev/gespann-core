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

test("file metadata and unknown nested fields receive ordinary filtering", () => {
  const filter = outputFilter(["fixture-value", "PASS"]);
  const value = { token: "fixture-value", id: "fixture-value", result: "PASS", nested: { status: "PASS" } };
  assert.equal(JSON.stringify(JSON.parse(filterArtifact("metadata.json", JSON.stringify(value), filter))).includes("fixture-value"), false);
  assert.doesNotMatch(filterArtifact("metadata.json", JSON.stringify(value), filter), /PASS/);
  assert.doesNotMatch(filterArtifact("verdict.json", JSON.stringify({ verdict: "PASS", metadata: value }), filter), /fixture-value/);
  const ghToken = `ghp_${"A".repeat(36)}`;
  const withSecretKey = { verdict: "PASS", [ghToken]: "top", metadata: { [ghToken]: "nested", "fixture-value": "v" } };
  for (const file of ["tester-verdict.json", "verdict.json", "metadata.json"]) {
    const out = filterArtifact(file, JSON.stringify(withSecretKey), filter);
    assert.ok(!out.includes(ghToken), `${file} leaked GitHub token key: ${out}`);
    assert.ok(!out.includes("fixture-value"), `${file} leaked credential key: ${out}`);
  }
  const untestedFilter = outputFilter(["untested"]);
  const judgedWithFlags = { outcome: "BLOCKED", verdict: { verdict: "BLOCKED", summary: "untested flag", untestedFlags: ["cart"], checks: [], proof: [], metadata: { untested: "x" } }, problems: [] };
  const kept = filterEvidence(judgedWithFlags, untestedFilter, "judged");
  assert.deepEqual(kept.verdict.untestedFlags, ["cart"]);
  assert.ok(!("untested" in kept.verdict.metadata));
  const keptFinish = filterEvidence({ judged: judgedWithFlags, outcome: "BLOCKED" }, untestedFilter, "finish");
  assert.deepEqual(keptFinish.judged.verdict.untestedFlags, ["cart"]);
  const keptArtifact = JSON.parse(filterArtifact("verdict.json", JSON.stringify(judgedWithFlags.verdict), untestedFilter)) as Record<string, unknown>;
  assert.deepEqual(keptArtifact.untestedFlags, ["cart"]);
});

test("ambiguous key continuations survive privately after the public truncation boundary", async () => {
  const digest = "0123456789abcdef".repeat(4) + "\n";
  const source = (async function* () { yield "-----BEGIN PRIVATE KEY-----\n"; for (let i=0; i<1200; i++) yield digest; yield "ready!\n"; })();
  let output = "", continuation = "";
  for await (const part of filteredOutput(source, [], undefined, text => { continuation += text; })) output += part;
  assert.ok(continuation.includes(digest));
  assert.ok(output.includes("ready!"));
  assert.ok(!output.includes(digest));
});

import { filterArtifact } from "../src/verify/output.ts";

test("the runner keeps proof basenames until collection sees the manifest", () => {
  const proof = ["cart.png", "PASS.png"];
  const judged = { verdict: { verdict: "PASS", proof, checks: [{ result: "pass", proof }] } };
  const result = filterEvidence({ judged, outcome: "PASS" }, outputFilter(["PASS"]), "finish");
  assert.deepEqual(result.judged.verdict.proof, proof);
  assert.deepEqual(result.judged.verdict.checks[0]?.proof, proof);
});

test("punctuation in run metadata cannot reset the schema of nested keys", () => {
  const secret = "synthetic marker";
  const filter = outputFilter([secret]);
  for (const key of ["meta.data", "checks[]", "checks[].id"]) {
    const check = { [key]: [{ [secret]: 1, result: secret }] };
    const run = { verdict: { verdict: { checks: [check] } }, progress: { checks: [check] } };
    const filtered = filterEvidence(run, filter);
    assert.ok(!JSON.stringify(filtered).includes(secret));
    assert.deepEqual(filtered.progress.checks[0]?.[key], [{ [filter(secret)]: 1, result: filter(secret) }]);
  }
});

test("a planned check keeps its identity in the worker protocol", () => {
  const check = { id: "c1", expect: "visible", result: "pass" };
  const filter = outputFilter(["c1", "pass"]);
  const result = filterEvidence({ judged: { verdict: { checks: [check] } } }, filter, "finish");
  assert.equal(result.judged.verdict.checks[0]?.id, check.id);
  const progress = filterEvidence({ checks: [check], metadata: { checks: [check] } }, filter, "progress");
  assert.equal(progress.checks[0]?.result, check.result);
  assert.notEqual(progress.metadata.checks[0]?.id, check.id);
});

test("JSON-escaped PEM private keys split across chunks never leak key material", async () => {
  const beginPem = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
  const endPem = ["-----END", "PRIVATE KEY-----"].join(" ");
  const partA = "MIIEfixtureSecretBodyPartOne0123456789abcdef";
  const partB = "MIIEfixtureSecretBodyPartTwofedcba9876543210";
  const cases: { name: string; chunks: string[]; expectAfter: string }[] = [
    {
      name: "split mid-body",
      chunks: [`{"key":"${beginPem}\\n${partA}`, `${partB}\\n${endPem}","after":"ok"}\n`],
      expectAfter: '","after":"ok"}\n',
    },
    {
      name: "split inside escape and END marker",
      chunks: [`{"key":"${beginPem}\\`, `n${partA}\\r\\n${partB}\\n-----END PRI`, `VATE KEY-----","after":"ok"}\n`],
      expectAfter: '","after":"ok"}\n',
    },
    {
      name: "double-escaped JSON string",
      chunks: [`{"nested":"\\"${beginPem}\\\\n${partA}`, `${partB}\\\\n${endPem}\\"","after":"ok"}\n`],
      expectAfter: '\\"","after":"ok"}\n',
    },
    {
      name: "truncated escaped PEM without END",
      chunks: [`{"key":"${beginPem}\\n${partA}`, `${partB}","after":"ok"}\n`],
      expectAfter: '","after":"ok"}\n',
    },
    {
      name: "multiline PEM with split END marker after short line",
      chunks: [`before\n${beginPem}\n${partA.slice(0, 12)}\n-----END PRI`, `VATE KEY-----\nafter\n`],
      expectAfter: "after\n",
    },
  ];
  for (const c of cases) {
    let output = "";
    for await (const part of filteredOutput((async function* () { yield* c.chunks; })(), [])) output += part;
    assert.ok(output.includes("[redacted private key]"), `${c.name}: missing redaction marker`);
    assert.ok(!output.includes(partA), `${c.name}: leaked partA in ${JSON.stringify(output)}`);
    assert.ok(!output.includes(partB), `${c.name}: leaked partB in ${JSON.stringify(output)}`);
    assert.ok(output.includes(c.expectAfter), `${c.name}: dropped trailing JSON in ${JSON.stringify(output)}`);
  }

  // JSON serializers may escape `/` as `\/`, `\\/` or `\u002f`, and nested JSON may repeat backslashes 32+ times: every split must stay redacted.
  let nested6 = `${beginPem}\nMIIE/secretA+part/One=\nMIIE/secretB+part/Two=\n${endPem}`;
  for (let depth = 0; depth < 6; depth++) nested6 = JSON.stringify(nested6);
  const slashPayloads = [
    `{"key":"${beginPem}\\nMIIE\\/secretA+part\\/One=\\nMIIE\\/secretB+part\\/Two=\\n${endPem}","after":"ok"}\n`,
    `{"nested":"\\"${beginPem}\\\\nMIIE\\\\/secretA+part\\\\/One=\\\\nMIIE\\\\/secretB+part\\\\/Two=\\\\n${endPem}\\"","after":"ok"}\n`,
    `{"key":"${beginPem}\\u000aMIIE\\u002fsecretA\\u002bpart\\u002fOne\\u003d\\u000aMIIE\\u002fsecretB\\u002bpart\\u002fTwo\\u003d\\u000a${endPem}","after":"ok"}\n`,
    `{"deep":${nested6},"after":"ok"}\n`,
  ];
  for (const payload of slashPayloads) {
    for (let i = 1; i < payload.length; i++) {
      let output = "";
      for await (const part of filteredOutput((async function* () { yield payload.slice(0, i); yield payload.slice(i); })(), [])) output += part;
      assert.ok(output.includes("[redacted private key]"), `split ${i}: missing marker in ${JSON.stringify(output)}`);
      assert.ok(!output.includes("secretA") && !output.includes("secretB"), `split ${i}: leaked PEM body in ${JSON.stringify(output)}`);
      assert.ok(output.includes(',"after":"ok"}\n'), `split ${i}: dropped trailing JSON in ${JSON.stringify(output)}`);
    }
  }
});
