import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { type Allow, type Hit, match, type Rule, scanSource, serialise, updated } from "../scripts/ui-lint.ts";

const baseline = (hits: Hit[]): Allow => updated({ allowed: hits.map((hit) => ({ hit, file: hit.file, entry: [hit.rule, hit.text, hit.source] })), fresh: [], unused: [] });
const countByRule = (allow: Allow, rule: Rule) => Object.values(allow).flat().filter(([r]) => r === rule).length;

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

test("raw images and videos are found, the media primitives are not", () => {
  assert.deepEqual(rules(`<img src={a} alt="" /><video src={b} controls />`), ["media <img", "media <video"]);
  assert.deepEqual(rules(`<MediaImage src={a} alt="" /><MediaVideo src={b} /><Artwork src={c} alt="" />`), []);
});

test("arbitrary properties are found, with or without a variant", () => {
  assert.deepEqual(rules(`<p className="min-w-0 [overflow-wrap:anywhere] sm:[mask-type:luminance] hover:[--gap:4px]" />`), [
    "arbitrary [overflow-wrap:anywhere]",
    "arbitrary [mask-type:luminance]",
    "arbitrary [--gap:4px]",
  ]);
});

test("tokens, layout grids, container queries, PR numbers, anchors, types and comments are not violations", () => {
  assert.deepEqual(
    rules(
      [
        `<div className="bg-card text-body text-muted-foreground border-bad/30 bg-ok/10 text-title" />`,
        `<div className="grid grid-cols-[1rem_minmax(0,1fr)] md:grid-cols-[auto_1fr] @min-[40rem]:table" />`,
        `<a href="#mail">PR #412 and #123</a>`,
        `// a comment that says bg-red-500 and <button> and [overflow-wrap:anywhere]`,
        `<Button variant="outline">Save</Button>`,
        `type Entry = [rule: Rule, text: string]; const x = list[i]; const u = "[see https://x.y]"; const m = rows[a ? 0 : 1];`,
      ].join("\n"),
    ),
    [],
  );
});

const page = (lines: string[]) => lines.join("\n");
const hitsOf = (files: Record<string, string>): Hit[] => Object.entries(files).flatMap(([f, src]) => scanSource(f, src));

// A page with three violations, as it is on main when the check comes in.
const BEFORE = {
  "src/pages/Settings.tsx": page([
    `export function Settings() {`,
    `  return (`,
    `    <div>`,
    `      <button onClick={save}>Save</button>`,
    `      <p className="pl-[1.625rem] text-muted-foreground">Agent</p>`,
    `      <p className="[overflow-wrap:anywhere]">{repo}</p>`,
    `    </div>`,
    `  );`,
    `}`,
  ]),
};

test("splitting a file keeps its allowance: moved lines are matched by content, even when re-indented or edited", () => {
  const allow = baseline(hitsOf(BEFORE));
  const after = {
    "src/pages/Settings.tsx": page([`import { Agent } from "./settings/Agent.tsx";`, `export function Settings() {`, `  return <div><Agent repo={repo} /><button onClick={save}>Save</button></div>;`, `}`]),
    "src/pages/settings/Agent.tsx": page([
      `export function Agent({ repo }: { repo: string }) {`,
      `  return (`,
      `    <>`,
      // moved verbatim, only re-indented
      `          <p className="pl-[1.625rem] text-muted-foreground">Agent</p>`,
      // moved and edited
      `      <p className="[overflow-wrap:anywhere] font-mono">{repo.name}</p>`,
      `    </>`,
      `  );`,
      `}`,
    ]),
  };
  const m = match(hitsOf(after), allow);
  assert.deepEqual(m.fresh, []);
  assert.deepEqual(m.unused, []);
  // --update records where the violations are now; the totals stay the same.
  const next = updated(m);
  assert.deepEqual(Object.keys(next).sort(), ["src/pages/Settings.tsx", "src/pages/settings/Agent.tsx"]);
  assert.deepEqual(
    (["control", "arbitrary"] as const).map((r) => countByRule(next, r)),
    (["control", "arbitrary"] as const).map((r) => countByRule(allow, r)),
  );
  assert.deepEqual(match(hitsOf(after), next).fresh, []);
});

test("a new violation fails, in a new file or an old one, and --update never takes it in", () => {
  const allow = baseline(hitsOf(BEFORE));
  const extra = { ...BEFORE, "src/pages/New.tsx": `export const New = () => <div className="rounded-[3px]"><button>Go</button></div>;` };
  const m = match(hitsOf(extra), allow);
  assert.deepEqual(
    m.fresh.map((h) => `${h.file} ${h.text}`),
    ["src/pages/New.tsx rounded-[3px]", "src/pages/New.tsx <button"],
    "Settings keeps its one listed <button>, so the one in New.tsx has no entry left; rounded-[3px] was never listed",
  );
  const twice = match(hitsOf({ "src/pages/Settings.tsx": `${BEFORE["src/pages/Settings.tsx"]}\n<button>Again</button>` }), allow);
  assert.deepEqual(
    twice.fresh.map((h) => h.text),
    ["<button"],
  );
  assert.equal(twice.fresh[0]?.line, 10, "the added line is the one reported, not the listed one");
  for (const t of [m, twice]) {
    const next = updated(t);
    for (const r of ["colour", "font-size", "arbitrary", "control", "media"] as const) assert.ok(countByRule(next, r) <= countByRule(allow, r));
  }
});

test("editing a line around a listed violation in its file still passes; changing the violation itself does not", () => {
  const allow = baseline(hitsOf(BEFORE));
  const edited = BEFORE["src/pages/Settings.tsx"].replace(`<button onClick={save}>Save</button>`, `<button onClick={() => save(true)} disabled={busy}>Save all</button>`);
  assert.deepEqual(match(hitsOf({ "src/pages/Settings.tsx": edited }), allow).fresh, []);
  const changed = BEFORE["src/pages/Settings.tsx"].replace("pl-[1.625rem]", "pl-[1.5rem]");
  assert.deepEqual(
    match(hitsOf({ "src/pages/Settings.tsx": changed }), allow).fresh.map((h) => h.text),
    ["pl-[1.5rem]"],
  );
});

test("fixed violations show as unused and --update drops them; the list only shrinks", () => {
  const allow = baseline(hitsOf(BEFORE));
  const fixed = { "src/pages/Settings.tsx": BEFORE["src/pages/Settings.tsx"].replace(`<button onClick={save}>Save</button>`, `<Button onClick={save}>Save</Button>`) };
  const m = match(hitsOf(fixed), allow);
  assert.deepEqual(m.fresh, []);
  assert.deepEqual(
    m.unused.map((u) => u.entry[1]),
    ["<button"],
  );
  assert.equal(countByRule(updated(m), "control"), 0);
  assert.equal(countByRule(updated(m), "arbitrary"), 2);
});

function lintFixture(t: TestContext, file: string, source: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gespann-ui-lint-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, "web/src/pages"), { recursive: true });
  const script = join(root, "scripts/ui-lint.ts");
  copyFileSync(new URL("../scripts/ui-lint.ts", import.meta.url), script);
  writeFileSync(join(root, "web/ui-lint-allow.json"), serialise(baseline(hitsOf(BEFORE))));
  writeFileSync(join(root, "web/src/pages", file), source);
  return (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
}

test("the check fails on unused allowances until the list is updated", (t) => {
  const source = BEFORE["src/pages/Settings.tsx"].replace("<button onClick={save}>Save</button>", "<Button onClick={save}>Save</Button>");
  const lint = lintFixture(t, "Settings.tsx", source);
  const stale = lint();
  assert.equal(stale.status, 1, stale.stdout + stale.stderr);
  assert.match(stale.stdout + stale.stderr, /1 listed violation\(s\) are gone and 0 moved.*npm run ui-lint -- --update/);
  assert.equal(lint("--update").status, 0);
  assert.equal(lint().status, 0);
});

test("moving a listed violation to another file requires recording the move", (t) => {
  const lint = lintFixture(t, "Moved.tsx", BEFORE["src/pages/Settings.tsx"]);
  const stale = lint();
  assert.equal(stale.status, 1, stale.stdout + stale.stderr);
  assert.match(stale.stdout + stale.stderr, /0 listed violation\(s\) are gone and 3 moved.*npm run ui-lint -- --update/);
  assert.equal(lint("--update").status, 0);
  assert.equal(lint().status, 0);
});

test("the list is written one violation per line, and reads back the same", () => {
  const allow = baseline(hitsOf(BEFORE));
  const text = serialise(allow);
  assert.deepEqual(JSON.parse(text), allow);
  assert.equal(text.split("\n").filter((l) => l.startsWith("    [")).length, 3);
});

test("a new violation on a common line is reported in its own file, not charged to another file's entry", () => {
  const a = page([`<div>`, `  <button`, `    onClick={go}`, `  />`, `</div>`]);
  const allow = baseline(hitsOf({ "src/pages/B.tsx": a }));
  // A.tsx sorts before B.tsx and adds the same `<button` line; B.tsx is unchanged.
  const m = match(hitsOf({ "src/pages/A.tsx": a, "src/pages/B.tsx": a }), allow);
  assert.deepEqual(
    m.fresh.map((h) => h.file),
    ["src/pages/A.tsx"],
  );
});
