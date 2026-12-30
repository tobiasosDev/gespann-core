// The top of the run page: the tester's words in the verdict (src/verify/verdict.ts), and the lines, moments and
// picture the page makes of them (web/src/story.ts).
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promptFor } from "../src/verify/prompt.ts";
import { judge, mergeSettled } from "../src/verify/verdict.ts";
import type { Check, RunDetail } from "../web/src/api.ts";
import { clock, closeUp, momentsOf, pictureOf, sourcesOf, storyOf } from "../web/src/story.ts";

const written = (extra: object, checks: object[] = [{ id: "a", expect: "A", observed: "ok", result: "pass", proof: ["a.png"] }], verdict = "PASS") => judge(JSON.stringify({ verdict, summary: "s", checks, proof: ["a.png"], ...extra }), () => true);

test("the verdict keeps the headline, the lead and the changes that name real checks", () => {
  const j = written({
    headline: "  A PDF now\n counts ", lead: "Before, it did not.",
    changes: [{ title: "Works", detail: "0 to 1", checks: ["a", "a", "gone", 7] }, { title: "Nobody looked", checks: [] }, "an older runner's line", { detail: "no title" }, 5, null],
  });
  assert.deepEqual(j.problems, []);
  assert.equal(j.verdict?.headline, "A PDF now counts");
  assert.equal(j.verdict?.lead, "Before, it did not.");
  assert.deepEqual(j.verdict?.changes, [{ title: "Works", detail: "0 to 1", checks: ["a"] }, { title: "Nobody looked", checks: [] }, { title: "an older runner's line" }], "an empty list says that no check shows it, a missing one says nothing");
  assert.deepEqual(written({ changes: [{ title: "T", checks: ["gone"] }] }).verdict?.changes, [{ title: "T" }]);
});

test("words for the page never make a verdict invalid, and long ones are cut at a word", () => {
  for (const extra of [{}, { headline: 5, lead: {}, changes: "x" }, { headline: "", changes: [{}] }]) {
    const j = written(extra);
    assert.equal(j.outcome, "PASS");
    assert.deepEqual([j.verdict?.headline, j.verdict?.lead, j.verdict?.changes], [undefined, undefined, undefined]);
  }
  const long = written({ headline: "word ".repeat(60), changes: Array.from({ length: 9 }, (_, i) => `line ${i}`) }).verdict;
  assert.ok((long?.headline?.length ?? 0) <= 120 && /word…$/.test(long?.headline ?? ""), long?.headline);
  assert.equal(long?.changes?.length, 6);
  const emoji = written({ headline: `${"漢".repeat(59)}😀${"字".repeat(80)}` }).verdict?.headline ?? "";
  assert.ok(!/[\uD800-\uDFFF]/u.test(emoji) && [...emoji].length <= 120, "half a character would make the result unreadable for the worker");
});

test("an area is four numbers with a size, anything else is left out", () => {
  const area = (x: unknown) => written({}, [{ id: "a", expect: "A", observed: "ok", result: "pass", proof: ["a.png"], area: x }]).verdict?.checks[0]?.area;
  assert.deepEqual(area([1.4, 2, 30, 40]), [1, 2, 30, 40]);
  for (const bad of [undefined, null, "1,2,3,4", [1, 2, 3], [1, 2, 0, 4], [-1, 2, 3, 4], [1, 2, "3", 4], [1, 2, 3, 1e9]]) assert.equal(area(bad), undefined, JSON.stringify(bad));
});

test("after a second test the changes name the checks that answered the blocked ones", () => {
  const settled = { summary: "s1", headline: "H", lead: "Not shown.", changes: [{ title: "T", checks: ["a", "b"] }], proof: ["a.png"], checks: [{ id: "a", expect: "A", observed: "ok", result: "pass" }, { id: "b", expect: "B", observed: "no mail", result: "blocked" }] };
  const second = { summary: "s2", headline: "Other", lead: "Before, no mail.", proof: ["b.png"], checks: [{ id: "retest-1", expect: "b", observed: "sent", result: "pass" }] };
  const m = mergeSettled(settled, second);
  assert.deepEqual([m.headline, m.lead, m.changes], ["H", "Before, no mail.", [{ title: "T", checks: ["a", "retest-1"] }]]);
  assert.deepEqual(mergeSettled(settled, m), m, "merging again changes nothing");
  // The second test numbers its checks on its own: its "a" is another check than the first test's.
  const clash = mergeSettled(settled, { summary: "", proof: [], checks: [{ id: "a", expect: "B", observed: "no", result: "fail" }, { id: "a-2", expect: "C", observed: "ok", result: "pass" }] });
  assert.deepEqual((clash.checks as { id: string; result: string }[]).map((c) => [c.id, c.result]), [["a", "pass"], ["a-2", "fail"], ["a-2-2", "pass"]]);
  assert.deepEqual(clash.changes, [{ title: "T", checks: ["a", "a-2"] }]);
  assert.deepEqual(mergeSettled(settled, clash), clash, "merging again changes nothing");
  const old = mergeSettled({ summary: "s", checks: settled.checks, proof: [] }, { summary: "", checks: [], proof: [] });
  assert.ok(!("headline" in old) && !("lead" in old) && !("changes" in old));
});

test("the tester is told what the top of the page is for, and a retest writes only what it can know", () => {
  const dir = mkdtempSync(join(tmpdir(), "story-"));
  const recipeFile = join(dir, "verify.yml");
  writeFileSync(recipeFile, 'version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://localhost:3000\n');
  const input = { repo: "o/r", pr: 7, head: "b".repeat(40), base: "a".repeat(40), url: "http://localhost:3000", out: join(dir, "out"), work: join(dir, "work"), criteria: "", recipeFile };
  const text = promptFor("tester", input);
  assert.match(text, /"checks": \[\] is for something the PR text promises its users that no check could show/);
  const again = promptFor("tester", { ...input, retest: { checks: [{ expect: "B", observed: "no mail", fix: "mail", flag: null, state: null }], settled: [], goals: [], references: [] } } as Parameters<typeof promptFor>[1]);
  assert.match(again, /leave out "changes" too/);
  assert.doesNotMatch(again, /"changes": 1 to 4 entries/);
});

const check = (id: string, result: Check["result"], extra: Partial<Check> = {}): Check => ({ id, expect: `Check ${id}`, observed: "o", result, proof: [`${id}.png`], ...extra });
const run = (checks: Check[], extra: object = {}, chapters?: { id?: string; expect: string; ms: number }[], files = ["change.mp4", ...checks.map((c) => `${c.id}.png`)]) =>
  ({ files, progress: chapters ? { chapters } : null, verdict: { verdict: { verdict: "PASS", summary: "s", checks, proof: [], ...extra }, problems: [] } }) as unknown as RunDetail;

test("how a change went is the worst of its checks, never the tester's word", () => {
  const checks = [check("a", "pass"), check("b", "fail"), check("c", "blocked"), check("d", "fail", { pre_existing: "same on main" }), check("e", "not_applicable")];
  const s = storyOf(run(checks, { headline: "H", changes: [["a"], ["a", "b", "c"], ["a", "c"], ["a", "d"], ["e"], []].map((ids, i) => ({ title: `T${i}`, checks: ids })) }));
  assert.deepEqual(s.rows.map((r) => r.state), ["works", "broken", "blocked", "base", "untested", "untested"]);
  assert.deepEqual(s.rows.map((r) => r.item), ["check-1", "check-2", "check-3", "check-4", "check-5", null], "a change that does not work leads to the check that says so");
});

test("a failure the tester put under no change still has its line, and so has a missed goal", () => {
  const s = storyOf(run([check("a", "pass"), check("b", "fail"), check("smoke", "pass")], { changes: [{ title: "T", checks: ["a"] }], goals: [{ issue: "#1", goal: "Mails go out", observed: "no", result: "missed" }, { issue: "#2", goal: "met", observed: "", result: "met" }] }));
  assert.deepEqual(s.rows.map((r) => [r.title, r.state, r.item]), [["T", "works", "check-1"], ["Check b", "broken", "check-2"], ["Mails go out", "broken", "goal-1"]]);
});

test("a line plays from its first moment, one that does not work from where it breaks", () => {
  const checks = [check("a", "pass"), check("b", "fail"), check("c", "pass")];
  const chapters = [{ id: "a", expect: "x", ms: 7000 }, { id: "b", expect: "x", ms: 62_800 }, { expect: "  check  C ", ms: 9500 }];
  const changes = [{ title: "one", checks: ["c", "a"] }, { title: "two", checks: ["a", "b"] }, { title: "three", checks: ["c"] }];
  const at = (r: RunDetail) => storyOf(r).rows.map((x) => x.at);
  assert.deepEqual(at(run(checks, { changes }, chapters)), [0, 55.8, 2.5], "a chapter without an ID goes by its text, and what comes before the first check does not count");
  assert.equal(storyOf(run(checks, { changes }, chapters)).start, 7);
  const start = (...live: object[]) => {
    const r = run(checks, { changes }, chapters);
    Object.assign(r.progress as object, { checks: live, attempt: 2 });
    return storyOf(r).start;
  };
  const first = { expect: "x", result: "pass", focus: true, started: "2026-12-30T06:00:10Z", at: "2026-12-30T06:00:12Z" };
  const fast = { expect: "Fast", result: "pass", focus: true };
  assert.equal(start({ ...fast, at: "2026-12-30T06:00:10Z" }, first), 0, "a check whose start nobody saw is on the screen before the first moment");
  assert.equal(start(first, { ...fast, at: "2026-12-30T06:00:14Z" }), 7, "one after it hides nothing");
  assert.equal(start(), 0, "a second test that never ran keeps the first one's clip");
  assert.equal(start({ ...first, result: null }), 0, "nor did one that stopped in the middle of the same check make a clip");
  assert.equal(start({ expect: "Another test's", result: "pass" }), 0, "the clip is the first test's, and what it left out is not known");
  assert.deepEqual(at(run(checks, { changes })), [null, null, null], "no chapters, no moments");
  assert.deepEqual(at(run(checks, { changes }, chapters, ["recording.mp4"])), [null, null, null], "the clip is gone, and its moments with it");
});

test("a run from before changes named their checks lists its focus checks", () => {
  const checks = [check("a", "pass"), check("b", "pass", { focus: true }), check("c", "fail", { focus: true })];
  const s = storyOf(run(checks, { changes: ["a plain line"] }));
  assert.deepEqual([s.headline, s.lead], [null, null]);
  assert.deepEqual(s.rows.map((r) => [r.title, r.state]), [["Check b", "works"], ["Check c", "broken"]]);
  const many = Array.from({ length: 7 }, (_, i) => check(`c${i}`, "pass", { focus: true }));
  assert.deepEqual(storyOf(run(many)).rows, [], "a long list is no overview");
  assert.deepEqual(storyOf(run([check("a", "pass")])).rows, []);
});

/** The picture the first video of the run opens with, or the one labelled `label`. */
const picture = (r: RunDetail, label?: string) => {
  const story = storyOf(r);
  const sources = sourcesOf(r.files, "main", story.sizes);
  const source = label ? sources.find((x) => x.label === label) : sources[0];
  assert.ok(source, `no video ${label ?? ""}`);
  return pictureOf(r, story.rows, source);
};

test("the picture is the change that does not work, else the first one, closed in on its area", () => {
  const changes = [{ title: "one", checks: ["a"] }, { title: "two", checks: ["b"] }];
  const area: [number, number, number, number] = [1, 2, 3, 4];
  assert.deepEqual(picture(run([check("a", "pass"), check("b", "fail", { area })], { changes })), { file: "b.png", area, alt: "Check b" });
  assert.equal(picture(run([check("a", "pass", { area }), check("b", "pass")], { changes }))?.file, "a.png");
  assert.equal(picture(run([check("a", "pass")], { changes }, undefined, ["change.mp4"])), null);
});

test("a video opens in its own size and flag state, and a failure puts the size it names first", () => {
  const area: [number, number, number, number] = [1, 2, 3, 4];
  const sizes = ["", ".size-phone-s", ".size-desktop"].flatMap((x) => [`a${x}.png`, `change${x}.mp4`]);
  const shot = picture(run([check("a", "pass", { area, focus: true })], {}, undefined, sizes));
  assert.deepEqual([shot?.file, shot?.area], ["a.size-desktop.png", null], "one size alone has other pixels than the whole screenshot");
  assert.equal(picture(run([check("a", "pass", { focus: true })], {}, undefined, sizes), "Small phone")?.file, "a.size-phone-s.png");
  const phone = run([check("a", "fail", { focus: true, expect: "[Small phone 375x667] The menu opens" })], {}, undefined, sizes);
  assert.deepEqual(sourcesOf(phone.files, "main", storyOf(phone).sizes).map((x) => x.label), ["Small phone", "Desktop", "All sizes"]);
  assert.equal(picture(phone)?.file, "a.size-phone-s.png");
  const flag = run([check("on", "pass", { focus: true, flag: "f", state: "on" }), check("off", "pass", { focus: true, flag: "f", state: "off" })], {}, undefined, ["on.png", "off.png", "change-flag-on.mp4", "change-flag-off.mp4"]);
  assert.equal(picture(flag, "Flag off, as on main")?.file, "off.png", "never the change on screen before a clip without it");
  assert.equal(picture(flag, "Flag on")?.file, "on.png");
});

test("a change no check shows keeps its line, and a list without a failure never stands beside one", () => {
  const states = (r: RunDetail) => storyOf(r).rows.map((x) => [x.title, x.state]);
  const bill = [{ title: "The bill falls", checks: [] }];
  assert.deepEqual(states(run([check("smoke", "pass")], { changes: bill })), [["The bill falls", "untested"]]);
  assert.deepEqual(states(run([check("a", "pass", { focus: true })], { changes: bill })), [["Check a", "works"], ["The bill falls", "untested"]]);
  assert.deepEqual(states(run([check("a", "pass", { focus: true }), check("smoke", "fail")])), [["Check a", "works"], ["Check smoke", "broken"]]);
  assert.deepEqual(states(run([check("a", "pass", { focus: true })], { changes: [{ title: "IDs of no check" }] })), [["Check a", "works"]]);
});

test("after a second test a moment belongs to the check with its text, not to another one with its ID", () => {
  const checks = [check("a", "pass"), { ...check("a-2", "pass"), expect: "The mail arrives" }];
  const changes = [{ title: "one", checks: ["a"] }, { title: "two", checks: ["a-2"] }];
  assert.deepEqual(storyOf(run(checks, { changes }, [{ id: "a", expect: "The mail arrives", ms: 5000 }])).rows.map((x) => x.at), [null, 0]);
  assert.deepEqual(storyOf(run(checks, { changes }, [{ id: "a", expect: "Reworded since", ms: 5000 }])).rows.map((x) => x.at), [0, null]);
});

test("two changes with one moment are one part of the bar, in the worse state", () => {
  const checks = [check("a", "pass"), check("b", "fail"), check("c", "pass")];
  const chapters = [{ id: "a", expect: "Check a", ms: 5000 }, { id: "b", expect: "Check b", ms: 5000 }, { id: "c", expect: "Check c", ms: 1000 }];
  const s = storyOf(run(checks, { changes: ["a", "b", "c"].map((id) => ({ title: id, checks: [id] })) }, chapters));
  assert.deepEqual(momentsOf(s.rows).map((m) => [m.at, m.rows.map((x) => x.title), m.state]), [[0, ["c"], "works"], [4, ["a", "b"], "broken"]]);
});

test("the close-up holds the area, stays inside the image and never magnifies a small area too far", () => {
  const image = { width: 1920, height: 1080 };
  assert.deepEqual(closeUp(image, [0, 0, 1920, 1080]), { width: "100%", left: "0%", top: "0%" });
  assert.deepEqual(closeUp(image, [900, 500, 40, 20]), { width: "200%", left: "-45.8%", top: "-44.4%" }, "half the screenshot's width at least");
  assert.deepEqual(closeUp(image, [1900, 1060, 20, 20]), { width: "200%", left: "-100%", top: "-100%" }, "a corner stays a corner");
  for (const off of [[1900, 0, 400, 20], [0, 1000, 20, 400]] as [number, number, number, number][]) assert.equal(closeUp(image, off), null, "an area beyond the image was meant for another one");
  assert.equal(closeUp(image, null), null);
  assert.equal(closeUp({ width: 200, height: 100 }, [0, 0, 10, 10]), null);
});

test("every video of the run is on the stage's list, the change first", () => {
  const labels = (files: string[]) => sourcesOf(files, "main").map((s) => [s.label, s.file, s.chapters]);
  assert.deepEqual(labels(["a.png", "recording.mp4"]), [["Whole test", "recording.mp4", false]]);
  assert.deepEqual(labels(["recording.mp4", "change.mp4"]), [["The change", "change.mp4", true], ["Whole test", "recording.mp4", false]]);
  assert.deepEqual(labels(["change-flag-off.mp4", "change-flag-on.mp4", "change.mp4"]).map((x) => x[0]), ["The change", "Flag on", "Flag off, as on main"]);
  assert.deepEqual(labels(["change.mp4", "change.size-phone-s.mp4", "change.size-desktop.mp4"]), [["Desktop", "change.size-desktop.mp4", true], ["Small phone", "change.size-phone-s.mp4", true], ["All sizes", "change.mp4", true]]);
  assert.deepEqual(labels(["recording.mp4", "recording.size-phone-s.mp4"]).map((x) => x[0]), ["Small phone", "All sizes"]);
  assert.deepEqual(labels(["a.png"]), []);
});

test("a moment reads as minutes and seconds, cut and not rounded", () => {
  assert.deepEqual([0, 7, 62.8, 599.9, -1].map(clock), ["0:00", "0:07", "1:02", "9:59", "0:00"]);
});
