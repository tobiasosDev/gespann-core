import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Allow, compare, count, lowered, scan, scanSource } from "../scripts/ui-lint.ts";

const rules = (src: string) => scanSource("src/pages/X.tsx", src).map((h) => `${h.rule} ${h.text}`);

test("raw colours, off-scale sizes, arbitrary values and hand-built controls are found", () => {
  assert.deepEqual(rules(`<div className="bg-red-500 text-white border-zinc-800/50" style={{ color: "#0a0a0a" }} />`), ["colour #0a0a0a", "colour bg-red-500", "colour text-white", "colour border-zinc-800/50"]);
  assert.deepEqual(rules(`<p className="text-3xl sm:text-sm text-[13px]" />`), ["font-size text-3xl", "font-size text-sm", "font-size text-[13px]"]);
  assert.deepEqual(rules(`<div className="pl-[1.625rem] rounded-[3px] bg-foreground/[0.04] shadow-[0_0_0_1px_rgba(0,0,0,.1)]" />`), [
    "colour rgba(",
    "arbitrary pl-[1.625rem]",
    "arbitrary rounded-[3px]",
    "arbitrary shadow-[0_0_0_1px_rgba(0,0,0,.1)]",
    "arbitrary bg-foreground/[0.04]",
  ]);
  assert.deepEqual(rules(`<button onClick={go}>Go</button><input type="checkbox" /><div role="tablist"><span role="radio" /></div>`), ["control <button", "control <input", "control role=\"tablist\"", "control role=\"radio\""]);
});

test("tokens, layout grids, container queries, PR numbers, anchors and comments are not violations", () => {
  assert.deepEqual(
    rules(
      [
        `<div className="bg-card text-body text-muted-foreground border-bad/30 bg-ok/10 text-title" />`,
        `<div className="grid grid-cols-[1rem_minmax(0,1fr)] md:grid-cols-[auto_1fr] @min-[40rem]:table" />`,
        `<a href="#mail">PR #412 and #123</a>`,
        `// a comment that says bg-red-500 and <button>`,
        `<Button variant="outline">Save</Button>`,
      ].join("\n"),
    ),
    [],
  );
});

test("the allowance fails when a file gains a violation and can only be lowered", () => {
  const allow: Allow = { "src/pages/A.tsx": { control: 2, colour: 1 } };
  assert.deepEqual(compare({ "src/pages/A.tsx": { control: 3, colour: 1 } }, allow).over, [{ file: "src/pages/A.tsx", rule: "control", found: 3, allowed: 2 }]);
  assert.deepEqual(compare({ "src/pages/B.tsx": { arbitrary: 1 } }, allow).over[0], { file: "src/pages/B.tsx", rule: "arbitrary", found: 1, allowed: 0 });
  assert.equal(compare({ "src/pages/A.tsx": { control: 1 } }, allow).over.length, 0);
  // --update lowers to what is left, drops what is gone, and never adds a file or raises a number.
  assert.deepEqual(lowered({ "src/pages/A.tsx": { control: 1, arbitrary: 5 }, "src/pages/B.tsx": { colour: 2 } }, allow), { "src/pages/A.tsx": { control: 1 } });
});

test("the web app is within its allowance, and the primitives themselves are not scanned", () => {
  const hits = scan("web");
  const allow = JSON.parse(readFileSync("web/ui-lint-allow.json", "utf8")) as Allow;
  assert.deepEqual(compare(count(hits), allow).over, []);
  assert.ok(!hits.some((h) => h.file.startsWith("src/components/ui/")));
});
