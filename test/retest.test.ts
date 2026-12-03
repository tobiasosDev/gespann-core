import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PNG } from "pngjs";
import { capturedFor, recordCapture } from "../src/verify/captures.ts";
import { judge } from "../src/verify/verdict.ts";

// Decision table of PR #215: a retest replaces only the results of checks it repeated.
//
// | First test        | Retest                                                         | Result                        |
// |-------------------|----------------------------------------------------------------|-------------------------------|
// | passed or failed  | not repeated                                                   | first result                  |
// | failed            | same check (stable ID, may be reworded) passes with its own    | pass, "After repair"          |
// |                   | fresh capture, and its named gap passes with a fresh capture   |                               |
// | failed            | passes without fresh capture, renamed old file, other ID       | FAIL stays                    |
// | blocked           | answered (pass/fail/blocked)                                   | the retest's answer           |
// | blocked           | omitted or not applicable                                      | blocked ("not tested again")  |
// | any               | a required alongside check fails in the retest                 | FAIL, check named             |
// | any               | retest verdict rejected or missing                             | first stands, recipe held     |

const first = {
  verdict: "FAIL", summary: "inbox broken, mail missing", proof: ["first-error.png"],
  checks: [
    { id: "inbox", expect: "Open inbox", observed: "500", result: "fail", proof: ["first-error.png"] },
    { id: "mail", expect: "Send mail", observed: "no mail service", result: "blocked", fix: "start the mail fake" },
  ],
};

function attempt(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "gespann-retest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, "work"), out = join(dir, "out");
  mkdirSync(work);
  mkdirSync(out);
  writeFileSync(join(work, "context.json"), JSON.stringify({ run: "attempt2" }));
  const capture = (check: Record<string, unknown>, file: string) => {
    writeFileSync(join(work, "progress.json"), JSON.stringify({ checks: [{ ...check, result: "running" }] }));
    writeFileSync(join(out, file), PNG.sync.write(new PNG({ width: 2, height: 2 })));
    recordCapture(work, join(out, file));
  };
  const judged = (verdict: unknown) => judge(JSON.stringify(verdict), () => true, [], [], [], [], {
    capture: (check, file) => capturedFor(work, out, "attempt2", check, file), settled: first,
  });
  return { capture, judged };
}

const retest = (inbox: Record<string, unknown>) => ({
  verdict: "PASS", summary: "both work after the repair", proof: ["inbox.png", "sent.png"],
  checks: [
    { id: "inbox", observed: "the inbox opens", result: "pass", repairedGap: "mail", proof: ["inbox.png"], ...inbox },
    { id: "mail", expect: "Send mail", observed: "sent", result: "pass", proof: ["sent.png"] },
  ],
});

test("#215: a repaired failure clears when the retest rewords the check under its stable ID", (t) => {
  const a = attempt(t);
  a.capture({ id: "inbox", expect: "Open inbox" }, "inbox.png");
  a.capture({ id: "mail", expect: "Send mail" }, "sent.png");
  for (const expect of ["Open inbox", "Open the inbox"]) {
    const j = a.judged(retest({ expect }));
    assert.deepEqual(j.problems, [], expect);
    assert.equal(j.outcome, "PASS", expect);
    assert.deepEqual(j.verdict?.checks.map((c) => c.result), ["pass", "pass"], `${expect}: no stale failed inbox row`);
  }
});

test("#215: an old screenshot renamed for the retest never clears a failure", (t) => {
  const a = attempt(t);
  a.capture({ id: "mail", expect: "Send mail" }, "sent.png");
  // inbox.png is a copy of the first test's file, never captured in this attempt.
  const j = a.judged(retest({ expect: "Open the inbox" }));
  assert.equal(j.outcome, "FAIL");
  assert.ok(j.verdict?.checks.some((c) => c.result === "fail" && c.observed === "500"));
});
