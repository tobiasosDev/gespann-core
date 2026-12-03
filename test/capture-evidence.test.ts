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

test("#215: a check reworded under its stable ID keeps its capture; size, state and other IDs do not", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-capture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, "work"), out = join(dir, "out");
  mkdirSync(work);
  mkdirSync(out);
  const running = { id: "inbox", expect: "[Small phone 375x667] Open inbox", result: "running" };
  writeFileSync(join(work, "context.json"), JSON.stringify({ run: "attempt2" }));
  writeFileSync(join(work, "progress.json"), JSON.stringify({ checks: [running] }));
  writeFileSync(join(out, "inbox.png"), PNG.sync.write(new PNG({ width: 2, height: 2 })));
  recordCapture(work, join(out, "inbox.png"));
  const matches = (check: Record<string, unknown>) => capturedFor(work, out, "attempt2", check, "inbox.png");
  assert.ok(matches({ id: "inbox", expect: "[Small phone 375x667] Open the inbox" }), "reworded, same ID");
  assert.equal(matches({ id: "mail", expect: "[Small phone 375x667] Open inbox" }), false, "same text, another ID");
  assert.equal(matches({ id: "inbox", expect: "[Large desktop 1920x1080] Open the inbox" }), false, "another screen size");
  assert.equal(matches({ id: "inbox", expect: "[Small phone 375x667] Open inbox", flag: "beta", state: "on" }), false, "another flag state");
  assert.equal(matches({ expect: "[Small phone 375x667] Open inbox" }), false, "an ID-less answer for a check that had one");
  writeFileSync(join(work, "progress.json"), JSON.stringify({ checks: [{ id: 7, expect: "Send mail", result: "running" }] }));
  recordCapture(work, join(out, "inbox.png"));
  assert.ok(matches({ id: "7", expect: "Send the mail" }), "numeric and string IDs are one ID");
  writeFileSync(join(work, "progress.json"), JSON.stringify({ checks: [{ expect: "Send  mail", result: "running" }] }));
  recordCapture(work, join(out, "inbox.png"));
  assert.ok(matches({ expect: "send mail" }), "legacy checks without IDs: text up to case and spaces");
  assert.equal(matches({ expect: "send the mail" }), false, "legacy checks without IDs cannot be reworded");
});
