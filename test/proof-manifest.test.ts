import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { writeProofManifest } from "../src/verify/proof-files.ts";
import { manifestFile, type ProofEntry } from "../src/verify/proof.ts";
import { judgeProof } from "../src/server/judge-proof.ts";
import type { Judged, Verdict } from "../src/verify/verdict.ts";

const fixture = JSON.parse(await readFile(new URL("fixtures/proof-manifest.json", import.meta.url), "utf8")) as {
  accepted: string[]; rejected: string[]; many: number; oversize: number; lied: string; disappear: string[];
};
const png = await readFile(new URL("fixtures/screenshot.png", import.meta.url));
const verdict = (proof: string[]): Verdict => ({ verdict: "PASS", checks: [{ result: "pass", expect: "cart", observed: "visible", proof }], summary: "passed", proof });

test("finish records exact paths, matching bytes, controls, late clips and both attempts' logs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "manifest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const out = join(root, "out");
  await mkdir(out);
  for (const path of fixture.accepted) {
    await mkdir(dirname(join(out, path)), { recursive: true });
    await writeFile(join(out, path), png);
  }
  await writeFile(join(out, "empty.txt"), "");
  await writeFile(join(out, "partial.png"), png.subarray(0, 12));
  await symlink(out, join(out, "linked"));
  const missing = [...fixture.rejected, "partial.png", "linked/cart.png", "gone.png"];
  const v = verdict([...fixture.accepted, "empty.txt", ...missing]);
  const original = await writeProofManifest(out, v);
  const reasons = original.entries.filter((e) => e.reason);
  assert.deepEqual(reasons.map((e) => e.path), missing);
  assert.deepEqual(reasons.slice(-3).map((e) => e.reason), ["image could not be decoded", "not a regular output file", "file is missing"]);
  const digest = createHash("sha256").update(png).digest("hex");
  for (const path of fixture.accepted) {
    const e = original.entries.find((e) => e.path === path)!;
    assert.deepEqual([e.role, e.size, e.sha256], [path === "verdict.json" ? "control" : "proof", png.length, digest], path);
  }
  await writeFile(join(root, "proxy-events.jsonl"), "first run");
  await writeFile(join(out, "change.size-phone.mp4"), "late clip");
  await writeFile(join(out, "cart.png"), "different bytes");
  const final = await writeProofManifest(out, v, original, root);
  assert.equal(final.entries.find((e) => e.path === "cart.png")?.sha256, digest);
  assert.ok(final.entries.some((e) => e.path === "proxy-events.jsonl" && e.first && e.role === "artifact"));
  assert.ok(final.entries.some((e) => e.path === "change.size-phone.mp4"));
  assert.deepEqual(JSON.parse(await readFile(join(out, manifestFile), "utf8")), final);
});

test("the server resolves exact citations once and names every uncollected proof", () => {
  const paths = [...fixture.accepted, fixture.lied, ...fixture.disappear, ...Array.from({length: fixture.many}, (_, i) => `proof ${i}.png`)];
  const v = verdict(paths);
  v.goals = [{ issue: "#1", goal: "open", observed: "opened", result: "met", proof: paths }];
  v.references = [{ image: "reference-1.png", target: true, why: "", observed: "", proof: paths }];
  const j: Judged = { verdict: v, outcome: "PASS", problems: [] };
  const entries: ProofEntry[] = paths.map((path, i) => ({ path, role: path === "verdict.json" ? "control" : "proof", published: `file-${i}.png` }));
  entries.find((e) => e.path === "verdict.json")!.published = undefined;
  assert.equal(judgeProof(j, { version: 1, entries }).outcome, "PASS");
  for (const path of ["file-0.png", fixture.lied, fixture.disappear[1]!]) {
    const e = entries.find((e) => e.path === path)!;
    delete e.published;
    e.reason = "transfer failed";
  }
  const answer = judgeProof(j, { version: 1, entries });
  assert.equal(answer.outcome, "PASS");
  assert.equal(answer.verdict?.verdict, "PASS");
  assert.deepEqual(answer.problems, []);
  assert.equal(answer.verdict?.references?.[0]?.proof?.length, paths.length - 4);
  assert.equal(answer.verdict?.goals?.[0]?.proof?.filter((p) => p === "file-0.png").length, 1);
  assert.equal(answer.verdict?.summary, "passed");
  assert.match(answer.proofWarnings?.join(" ") ?? "", /Missing proof "file-0.png": transfer failed/);
  assert.equal(answer.proofWarnings?.length, 3);
});

test("published attachments and per-size media resolve to the original citation's bytes", () => {
  const j: Judged = { verdict: verdict(["nested/checkout total.png", "trace.html"]), outcome: "PASS", problems: [] };
  const answer = judgeProof(j, { version: 1, entries: [
    { path: "nested/checkout total.png", role: "proof", published: "file-0.png" },
    { path: "trace.html", role: "proof", published: "file-1.bin" },
    { path: "nested/checkout total.size-tablet.png", role: "artifact", published: "file-2.png" },
  ] });
  assert.deepEqual(answer.cuts, [{ from: "file-0.png", id: "tablet", file: "file-2.png" }]);
  assert.deepEqual(answer.attachments, [{ path: "trace.html", file: "file-1.bin" }]);
});

test("missing output and unavailable decoder still produce a manifest", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "manifest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const out = join(root, "out");
  const missing = await writeProofManifest(out, verdict(["screen.png"]));
  assert.equal(missing.entries[0]?.reason, "file is missing");
  await writeFile(join(out, "screen.png"), png);
  await writeFile(join(out, "invalid.png"), "");
  const fallback = await writeProofManifest(out, verdict(["screen.png", "invalid.png"]), undefined, undefined, async () => { throw new Error("unavailable"); });
  assert.ok(fallback.signatureOnly);
  assert.equal(fallback.entries[0]?.reason, undefined);
  assert.match(fallback.entries[1]?.reason ?? "", /signature/);
});
