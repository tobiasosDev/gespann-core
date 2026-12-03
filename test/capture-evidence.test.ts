import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { capturedFor, recordCapture } from "../src/verify/captures.ts";

test("a decoded capture belongs to its attempt, check, state and citation", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-capture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, "work"), out = join(dir, "out");
  mkdirSync(work);
  mkdirSync(out);
  const check = { id: "cart", expect: "cart opens", flag: "cart", state: "on", result: "running" };
  writeFileSync(join(work, "context.json"), JSON.stringify({ run: "attempt2" }));
  writeFileSync(join(work, "progress.json"), JSON.stringify({ checks: [check] }));
  writeFileSync(join(work, "capture-flags.jsonl"), JSON.stringify({ key: "cart", state: "on" }));
  const image = PNG.sync.write(new PNG({ width: 2, height: 2 }));
  const file = "first-cart.png";
  writeFileSync(join(out, file), image);
  recordCapture(work, join(out, file));
  const matches = (name: string) => capturedFor(work, out, "attempt2", check, name);
  assert.ok(matches(file));
  assert.equal(capturedFor(work, out, "attempt1", check, file), false);
  assert.equal(capturedFor(work, out, "attempt2", { ...check, state: "off" }, file), false);
  for (const alias of ["refund.png", "notes.txt"]) {
    copyFileSync(join(out, file), join(out, alias));
    assert.equal(matches(alias), false);
  }
  recordCapture(work, join(out, "refund.png"));
  assert.ok(matches("refund.png"), "new capture with identical pixels");
  writeFileSync(join(out, file), image.subarray(0, 33));
  recordCapture(work, join(out, file));
  assert.equal(matches(file), false);
});
