import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderComment } from "../src/server/comment.ts";
import { flagChanges } from "../src/verify/flags.ts";
import { promptFor, testerPrompt } from "../src/verify/prompt.ts";
import { parseRecipe } from "../src/verify/recipe.ts";
import { judge } from "../src/verify/verdict.ts";

// Cut from a real PR that put attach uploads behind a flag: the registry, the env example and a route.
const ADDS_A_FLAG = `diff --git a/apps/web/.env.example b/apps/web/.env.example
--- a/apps/web/.env.example
+++ b/apps/web/.env.example
@@ -40,0 +41 @@
+# ASYNC_SOURCE_UPLOAD_ENABLED=false
diff --git a/apps/web/lib/feature-flags/registry.ts b/apps/web/lib/feature-flags/registry.ts
--- a/apps/web/lib/feature-flags/registry.ts
+++ b/apps/web/lib/feature-flags/registry.ts
@@ -88,0 +89,5 @@
+  "async-source-upload": {
+    env: { name: "ASYNC_SOURCE_UPLOAD_ENABLED" },
+    default: false,
+  },
diff --git a/apps/web/app/api/analysis-runs/[id]/sources/route.ts b/apps/web/app/api/analysis-runs/[id]/sources/route.ts
--- a/apps/web/app/api/analysis-runs/[id]/sources/route.ts
+++ b/apps/web/app/api/analysis-runs/[id]/sources/route.ts
@@ -12,0 +13 @@
+  if (await isFeatureEnabled("async-source-upload")) return accepted(run);
diff --git a/apps/web/tests/sources.test.ts b/apps/web/tests/sources.test.ts
--- a/apps/web/tests/sources.test.ts
+++ b/apps/web/tests/sources.test.ts
@@ -1,0 +2 @@
+  vi.mocked(isFeatureEnabled).mockImplementation((k) => k === "test-only-flag");
`;

test("a flag the PR adds is found once, with its environment variable folded in, and tests do not count", () => {
  assert.deepEqual(flagChanges(ADDS_A_FLAG), [
    {
      key: "async-source-upload",
      aliases: ["ASYNC_SOURCE_UPLOAD_ENABLED"],
      kind: "added",
      files: ["apps/web/.env.example", "apps/web/app/api/analysis-runs/[id]/sources/route.ts", "apps/web/lib/feature-flags/registry.ts"],
    },
  ]);
});

test("the usual flag SDKs are read, a removed flag is marked removed, and a deleted SQL comment is no file header", () => {
  const diff = `diff --git a/app/checkout.tsx b/app/checkout.tsx
--- a/app/checkout.tsx
+++ b/app/checkout.tsx
@@ -1,2 +1,4 @@
-  const on = posthog.isFeatureEnabled('old-cart')
+  const v = useFeatureFlagEnabled("new-cart")
+  if (ldClient.variation("pricing-v2", ctx, false)) show()
+  const g = gb.isOn('wide-header'); const s = checkGate("beta-banner")
diff --git a/app/models/order.rb b/app/models/order.rb
--- a/app/models/order.rb
+++ b/app/models/order.rb
@@ -3,0 +4,2 @@
+    return legacy unless Flipper.enabled?(:split_payments, user)
+    Flipper[:split_payments].enabled?
diff --git a/db/schema.sql b/db/schema.sql
--- a/db/schema.sql
+++ b/db/schema.sql
@@ -1 +1 @@
--- isFeatureEnabled("not-from-sql")
+-- nothing
diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -1,0 +2 @@
+Set FEATURE_DOCS_ONLY=1 to try it.
diff --git a/src/config.ts b/src/config.ts
--- a/src/config.ts
+++ b/src/config.ts
@@ -1,0 +2,2 @@
+const refresh = process.env.FEATURE_FLAG_REFRESH_MS; const all = process.env.FEATURE_FLAGS;
+const isEnabled = (x: boolean) => x;
`;
  const found = flagChanges(diff);
  assert.deepEqual(
    found.map((f) => [f.key, f.kind]),
    [
      ["old-cart", "removed"],
      ["new-cart", "added"],
      ["pricing-v2", "added"],
      ["wide-header", "added"],
      ["beta-banner", "added"],
      ["split_payments", "added"],
      ["not-from-sql", "removed"],
    ],
  );
  // The deleted SQL comment reads "--- isFeatureEnabled(...)" in the diff: content of db/schema.sql, not a file header.
  assert.deepEqual(found.find((f) => f.key === "not-from-sql")?.files, ["db/schema.sql"]);
  assert.deepEqual(found.find((f) => f.key === "split_payments")?.files, ["app/models/order.rb"]);
  assert.deepEqual(flagChanges(""), []);
});

test("a flag only in a flag folder's registry is found, and a renamed key stays two flags", () => {
  const registryOnly = `diff --git a/apps/web/lib/feature-flags/registry.ts b/apps/web/lib/feature-flags/registry.ts
--- a/apps/web/lib/feature-flags/registry.ts
+++ b/apps/web/lib/feature-flags/registry.ts
@@ -88,0 +89 @@
+  "quiet-mode": { default: false },
`;
  assert.deepEqual(flagChanges(registryOnly), [{ key: "quiet-mode", kind: "added", files: ["apps/web/lib/feature-flags/registry.ts"] }]);
  const renamed = `diff --git a/app/cart.ts b/app/cart.ts
--- a/app/cart.ts
+++ b/app/cart.ts
@@ -1 +1 @@
-if (isFeatureEnabled("new_checkout")) go();
+if (isFeatureEnabled("new-checkout") && process.env.NEW_CHECKOUT_ENABLED) go();
`;
  assert.deepEqual(
    flagChanges(renamed).map((f) => [f.key, f.kind, f.aliases ?? []]),
    [
      ["new_checkout", "removed", []],
      ["new-checkout", "added", ["NEW_CHECKOUT_ENABLED"]],
    ],
  );
  const upper = `diff --git a/app/cart.ts b/app/cart.ts
--- a/app/cart.ts
+++ b/app/cart.ts
@@ -1 +1 @@
-if (isFeatureEnabled("NEW_CART")) go();
+if (isFeatureEnabled("new-cart")) go();
`;
  assert.deepEqual(flagChanges(upper).map((f) => [f.key, f.kind]), [["NEW_CART", "removed"], ["new-cart", "added"]], "an upper-case key the code asks for is a key, not an environment variable");
  const registryRename = `diff --git a/lib/flags/registry.ts b/lib/flags/registry.ts
--- a/lib/flags/registry.ts
+++ b/lib/flags/registry.ts
@@ -1 +1 @@
-  { key: "NEW_CART", default: false },
+  { key: "new-cart", default: false },
`;
  assert.deepEqual(flagChanges(registryRename).map((f) => [f.key, f.kind]), [["NEW_CART", "removed"], ["new-cart", "added"]], "an explicit registry key is a key in any case");
  // No cap: a tenth flag reaches the tester like the first.
  const many = Array.from({ length: 10 }, (_, i) => `+isFeatureEnabled("flag-${i}")`).join("\n");
  assert.equal(flagChanges(`diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1,10 @@\n${many}\n`).length, 10);
});

const recipe = parseRecipe('version: 1\ntrigger: { paths: ["**"] }\nflags:\n  run: node flags.js\n  admin: /admin/flags\n  switch: ./flag.sh\nenv:\n  up: "true"\n  down: "true"\n  url: http://localhost:1\n');
const input = { repo: "acme/shop", pr: 4, head: "h", base: "b", url: "http://localhost:1", out: "/o", work: "/w", criteria: "", recipe };

test("the tester tests a found flag off first, against the base, then on, and names how to switch it", () => {
  assert.equal(recipe.flags?.switch, "./flag.sh");
  const p = testerPrompt({ ...input, flags: flagChanges(ADDS_A_FLAG) });
  assert.match(p, /- async-source-upload: on new lines, in apps\/web\/\.env\.example/);
  assert.match(p, /twice, off first/);
  assert.match(p, /Off, before you switch it on for the first time.*behave exactly as on b\./);
  assert.match(p, /with the flag off the PR must not affect any user/);
  assert.match(p, /Switch the flag with `gespann verify flag <key> off --work \/w` \(`on` to switch it on\), which returns once the copy runs in that state, or on the page http:\/\/localhost:1\/admin\/flags\./);
  assert.match(p, /"flags" has exactly one entry per key: each feature flag the PR touches and each flag gespann listed above \(async-source-upload\)/);
  // Each state gets a video and a screenshot of its own, shown side by side.
  assert.match(p, /mark them "state" in \/w\/progress\.json too: each state gets a short video of its own/);
  assert.match(p, /at least one screenshot in the proof of its checks, at best of the same screen in both states/);
  assert.match(p, /"state":"only for checks of a feature flag: off or on"/);
  assert.match(p, /With several flags, test all of them off first, then switch them on and test all of them on/);
  assert.match(p, /off and on are always two files, even when they look alike/);
  assert.match(p, /a feature flag's off and on checks never share a file/);
  const none = testerPrompt({ ...input, recipe: parseRecipe('version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://localhost:1\n') });
  assert.match(none, /gespann found none in the diff/);
  assert.match(none, /the way the app does it/);
});

test("the prompt tool reads the flags from the merged checkout and leaves them for the verdict", () => {
  const repo = mkdtempSync(join(tmpdir(), "gespann-flags-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(repo, "app.ts"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "app.ts"), 'export const a = isFeatureEnabled("new-cart") ? 2 : 1;\n');
  git("commit", "-qam", "flag");
  const head = git("rev-parse", "HEAD");
  const work = join(repo, ".work");
  const recipeFile = join(repo, "verify.yml");
  writeFileSync(recipeFile, 'version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://localhost:1\n');
  const p = promptFor("tester", { ...input, recipe: undefined, recipeFile, repoDir: repo, base, head, work });
  assert.match(p, /- new-cart: on new lines, in app\.ts/);
  assert.deepEqual(JSON.parse(readFileSync(join(work, "flag-changes.json"), "utf8")), [{ key: "new-cart", kind: "added", files: ["app.ts"] }]);
  const unavailable = promptFor("tester", { ...input, recipeFile, repoDir: repo, base: "missing-base", head, work });
  assert.match(unavailable, /could not scan the PR diff for feature flags/i);
  assert.doesNotMatch(unavailable, /found none in the diff/);
});

const offCheck = { expect: "[new-cart off] the cart looks as on main", observed: "same cart", result: "pass", proof: ["off.png"], flag: "new-cart", state: "off" };
const onCheck = { expect: "[new-cart on] the new cart opens", observed: "it opens", result: "pass", proof: ["on.png"], flag: "new-cart", state: "on" };
const verdict = (kind: string, checks: object[], flags?: object[]) => JSON.stringify({ verdict: kind, summary: "s", checks, ...(flags ? { flags } : {}), proof: ["off.png", "on.png"] });
const judged = (kind: string, checks: object[], flags?: object[], found = ["new-cart"]) => judge(verdict(kind, checks, flags), () => true, [], found);

test("a found flag passes only when it was tested off and on, or the tester says why not", () => {
  const tested = [{ flag: "new-cart", tested: true, how: "admin page" }];
  const ok = judged("PASS", [offCheck, onCheck], tested);
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.outcome, "PASS");
  assert.deepEqual(ok.verdict?.flags, tested);
  assert.equal(ok.verdict?.checks[0]?.state, "off");

  assert.match(judged("PASS", [offCheck, onCheck]).problems.join(), /no entry for the feature flag new-cart found in the diff/);
  assert.match(judged("PASS", [onCheck], tested).problems.join(), /flag new-cart tested without a check with it off/);
  assert.match(judged("PASS", [{ ...onCheck, flag: undefined, state: undefined }], [{ flag: "new-cart", tested: false }]).problems.join(), /not tested without saying why/);
  assert.equal(judged("PASS", [{ ...onCheck, flag: undefined, state: undefined }], [{ flag: "new-cart", tested: false, exception: "removed", why: "the PR removes it" }]).outcome, "PASS");
  assert.match(judged("PASS", [offCheck, { ...onCheck, state: "half" }], tested).problems.join(), /check state "half" is not off or on/);
  assert.match(judged("PASS", [offCheck, onCheck], [], []).problems.join(), /checks for the flag new-cart, which the verdict does not list as tested/);
  // A flag the tester found on its own is judged the same way.
  assert.equal(judged("PASS", [offCheck, onCheck], tested, []).outcome, "PASS");
});

test("a difference with the flag off fails the PR, and the comment shows both states", () => {
  const tested = [{ flag: "new-cart", tested: true, how: "admin page" }];
  const off = { ...offCheck, observed: "the old cart button is gone", result: "fail" };
  const j = judged("FAIL", [off, onCheck], tested);
  assert.equal(j.outcome, "FAIL");
  const body = renderComment({ outcome: j.outcome, judged: j, files: ["off.png", "on.png"], fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: "abcdef123", baseRef: "main" });
  assert.match(body, /- Feature flag `new-cart`: off <img [^>]*alt="Failed"> behaves as before the PR · on <img [^>]*alt="Passed"> the change works/);
  const unverified = judged("PASS", [{ ...onCheck, flag: undefined, state: undefined }], [{ flag: "new-cart", tested: false, why: "no time" }]);
  assert.equal(unverified.outcome, "BLOCKED");
  const blockedBody = renderComment({ outcome: unverified.outcome, judged: unverified, files: [], fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: "abcdef123", baseRef: "main" });
  assert.match(blockedBody, /Feature flag `new-cart`: <img [^>]*alt="Blocked"> blocked, never switched on in the test copy: no time/);
  assert.match(blockedBody, /\*\*Missing in the test copy:\*\* add a flags\.switch command to the recipe that switches new-cart on the copy/);
  const skipped = judged("PASS", [{ ...onCheck, flag: undefined, state: undefined }], [{ flag: "new-cart", tested: false, exception: "removed", why: "the PR removes it" }]);
  assert.match(renderComment({ outcome: skipped.outcome, judged: skipped, files: [], fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: "abcdef123", baseRef: "main" }), /Feature flag `new-cart`: not tested, the PR removes it/);
});

test("a tested flag needs a screenshot in each state the copy reached", () => {
  const tested = [{ flag: "new-cart", tested: true, how: "admin page" }];
  assert.match(judged("PASS", [{ ...offCheck, proof: [] }, onCheck], tested).problems.join(), /flag new-cart tested off without a screenshot/);
  assert.match(judged("PASS", [offCheck, { ...onCheck, proof: ["on.mp4"] }], tested).problems.join(), /flag new-cart tested on without a screenshot/);
  // A state the copy could not reach has nothing to show.
  const unreachable = { ...onCheck, result: "blocked", proof: [], fix: "a flags.switch command in the recipe" };
  assert.doesNotMatch(judged("BLOCKED", [offCheck, unreachable], tested).problems.join(), /screenshot/);
});

test("the comment puts the screenshots and videos of both flag states side by side", () => {
  const tested = [{ flag: "new-cart", tested: true, how: "admin page" }];
  const smoke = { expect: "Sign in", observed: "fine", result: "pass", proof: ["signin.png"] };
  const j = judged("PASS", [smoke, offCheck, onCheck], tested);
  const files = ["recording.mp4", "change.mp4", "change-flag-off.mp4", "change-flag-on.mp4", "signin.png", "off.png", "on.png"];
  const body = renderComment({ outcome: j.outcome, judged: j, files, fileUrl: (f) => `https://x/${f}`, runUrl: "u", baseUrl: "https://x", head: "abcdef123", baseRef: "main" });
  assert.match(body, /<tr><th>new-cart off: as on main<\/th><th>new-cart on: with the change<\/th><\/tr>/);
  assert.match(body, /<tr><td width="50%" valign="top"><a href="https:\/\/x\/off.png">.*<\/td><td width="50%" valign="top"><a href="https:\/\/x\/on.png">/);
  assert.match(body, /<a href="https:\/\/x\/change.mp4"><picture>.*alt="Watch the change"/, "the change leads, as the button in the title");
  assert.match(body, /\*\*More videos:\*\* flag \[off\]\(https:\/\/x\/change-flag-off.mp4\) and \[on\]\(https:\/\/x\/change-flag-on.mp4\) · \[whole test\]\(https:\/\/x\/recording.mp4\)/);
  // The folded screenshots keep only what is not side by side already.
  assert.match(body, /<summary>1 screenshot<\/summary>/);
  // Without the clip of the change, the two flag clips lead; a flag clip is never taken for the whole test.
  const noClip = renderComment({ outcome: j.outcome, judged: j, files: files.filter((f) => f !== "change.mp4"), fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: "abcdef123", baseRef: "main" });
  assert.match(noClip, /<a href="change-flag-on.mp4"><picture>.*alt="Watch the change"/, "without a clip, the flag on shows the change");
  assert.match(noClip, /\*\*More videos:\*\* flag \[off\]\(change-flag-off.mp4\) · \[whole test\]\(recording.mp4\)/);
});

// Cut from a PR that refuses forks on a shared sandbox host unless the operator opts in: no feature flag.
const ADDS_AN_OPERATOR_SETTING = `diff --git a/src/config.rs b/src/config.rs
--- a/src/config.rs
+++ b/src/config.rs
@@ -10,0 +11 @@
+            ssh_allow_forks: matches!(get("SSH_ALLOW_FORKS").trim(), "1" | "true"),
diff --git a/src/server/app.ts b/src/server/app.ts
--- a/src/server/app.ts
+++ b/src/server/app.ts
@@ -20,0 +21 @@
+  if (!process.env.ALLOW_SIGNUPS) return refuse("this instance does not take sign-ups");
`;

test("an operator setting is no flag candidate, and the tester tests its default as the change, not as before the PR", () => {
  assert.deepEqual(flagChanges(ADDS_AN_OPERATOR_SETTING), []);
  const p = testerPrompt({ ...input, flags: [] });
  assert.match(p, /gespann found none in the diff\. If you find a feature flag in the diff anyway/);
  assert.doesNotMatch(p, /an environment flag\), it counts/);
  assert.match(p, /An operator setting is no feature flag, even when it is an environment variable/);
  assert.match(p, /with it unset the app may well differ from the base: that difference is the change under test, never a failed check/);
  assert.match(p, /When you cannot reach the opted-in state, it gets no check; say so in the summary\. When the copy cannot show the default, that check is blocked like any other\. Its checks carry no "flag" and no "state"\./);
  assert.match(p, /Tell the two apart by who sets it, not by its name/);
  assert.match(p, /An operator setting gespann did not list gets no entry in "flags"\./);
  // A candidate gespann listed may still turn out to be one.
  assert.match(testerPrompt({ ...input, flags: flagChanges(ADDS_A_FLAG) }), /is it a feature flag that switches behaviour a user can see, or an operator setting \(below\)\?/);
  // A listed candidate needs its entry even when the tester judges it no feature flag: the verdict is checked against the list.
  assert.match(testerPrompt({ ...input, flags: flagChanges(ADDS_A_FLAG) }), /and each flag gespann listed above \(async-source-upload\), also when you judged it no feature flag; leave it out only when there is none\./);
});

test("a PR with an operator setting passes when its default works as intended, without flag checks", () => {
  const changed = { expect: "A fork PR on the shared host ends neutral with the reason", observed: "neutral check names the reason", result: "pass", proof: ["fork.png"] };
  const unlisted = judge(JSON.stringify({ verdict: "PASS", summary: "The opt-in could not be set on the copy.", checks: [changed], proof: ["fork.png"] }), () => true, [], []);
  assert.deepEqual(unlisted.problems, []);
  assert.equal(unlisted.outcome, "PASS");
  // Listed by gespann but judged an operator setting: the exception says so.
  const listed = judged("PASS", [changed], [{ flag: "new-cart", tested: false, exception: "operator_setting", why: "an operator setting, not a feature flag" }]);
  assert.deepEqual(listed.problems, []);
  assert.equal(listed.outcome, "PASS");
});

test("a change to the literal inside a multiline SDK call is detected without taking unrelated context", () => {
  const diff = `diff --git a/app.ts b/app.ts
--- a/app.ts
+++ b/app.ts
@@ -1,5 +1,5 @@
 const unrelated = useFlag("other-feature");
 const checkout = posthog.isFeatureEnabled(
-  "old-checkout"
+  "new-checkout"
 );
 init();
`;
  assert.deepEqual(flagChanges(diff).map(({ key, kind }) => [key, kind]), [
    ["old-checkout", "removed"], ["new-checkout", "added"],
  ]);
});

test("a flag that was never switched on and has no valid exception is BLOCKED, never PASS", () => {
  const other = { ...onCheck, flag: undefined, state: undefined };
  const untested = judged("PASS", [other], [{ flag: "new-cart", tested: false, why: "the recipe has no flags.switch, so I could not turn it on" }]);
  assert.deepEqual(untested.problems, []);
  assert.equal(untested.outcome, "BLOCKED");
  assert.deepEqual(untested.verdict?.checks.at(-1), {
    id: "gespann:untested-flag:new-cart",
    expect: "[new-cart on] the change behind the feature flag new-cart works with the flag on",
    observed: "Not tested: the recipe has no flags.switch, so I could not turn it on. The flag was never switched on in the test copy, and no exception applies, so the change behind it was not exercised.",
    result: "blocked",
    fix: "add a flags.switch command to the recipe that switches new-cart on the copy",
    gap: "setup",
    flag: "new-cart",
    state: "on",
  });
  // A repair that switched the flag on in the second test passes: the blocked check is derived, never carried.
  const settled = { summary: "s", checks: [other, untested.verdict?.checks.at(-1)], proof: ["on.png"], flags: [{ flag: "new-cart", tested: false, why: "no switch" }] };
  const second = JSON.stringify({ verdict: "PASS", summary: "s2", checks: [offCheck, onCheck], flags: [{ flag: "new-cart", tested: true, how: "flags.switch" }], proof: ["off.png", "on.png"] });
  const merged = judge(second, () => true, [], ["new-cart"], [], [], { settled });
  assert.deepEqual(merged.problems, []);
  assert.equal(merged.outcome, "PASS");
  assert.deepEqual(merged.verdict?.checks.filter((c) => c.id?.startsWith("gespann:untested-flag:")).map((c) => c.result), ["pass"], "only the answer to the first test's blocked check");
});

test("a real failure stays failed beside an untested flag", () => {
  const other = { ...onCheck, flag: undefined, state: undefined };
  assert.equal(judged("FAIL", [{ ...other, result: "fail" }], [{ flag: "new-cart", tested: false, why: "no time" }]).outcome, "FAIL");
});

test("an untested flag with an applicable exception keeps its PASS", () => {
  const other = { ...onCheck, flag: undefined, state: undefined };
  for (const exception of ["operator_setting", "removed", "no_user_impact"]) {
    assert.equal(judged("PASS", [other], [{ flag: "new-cart", tested: false, exception, why: "the PR text calls it an admin setting" }]).outcome, "PASS", exception);
  }
  // The scanner's false candidates: ordinary code passes when the reason cites it, and only then.
  const notAFlag = (why: string) => judged("PASS", [other], [{ flag: "new-cart", tested: false, exception: "not_a_flag", why }]);
  assert.equal(notAFlag("`cache.get(\"new-cart\")` in src/cart.ts:14 reads a cache entry, not a flag").outcome, "PASS");
  assert.equal(notAFlag("src/cart.ts reads a cache entry named like this").outcome, "PASS");
  const uncited = notAFlag("it is not really a flag");
  assert.equal(uncited.outcome, "BLOCKED");
  assert.equal(uncited.verdict?.flags?.[0]?.exception, undefined, "an exception without its code citation is not kept");
  assert.match(judged("PASS", [other], [{ flag: "new-cart", tested: false, exception: "later", why: "x" }]).problems.join(), /exception must be operator_setting, removed, no_user_impact or not_a_flag/);
});

// The decision table for flags the PR touches (PR text): one test per row. A repair round is judged as the
// orchestrator runs it: the first test's result settled, the second test merged with it.
const other = { ...onCheck, expect: "the cart page loads", flag: undefined, state: undefined };
const firstTest = (flags: object[], checks: object[] = [other], kind = "PASS") => judged(kind, checks, flags);
const settledOf = (first: ReturnType<typeof judge>) => ({ summary: "s", checks: first.verdict?.checks, proof: ["on.png"], flags: first.verdict?.flags });
const secondTest = (first: ReturnType<typeof judge>, checks: object[], flags: object[]) =>
  judge(JSON.stringify({ verdict: "PASS", summary: "s2", checks, flags, proof: ["off.png", "on.png"] }), () => true, [], ["new-cart"], [], [], { settled: settledOf(first) });
const derivedKey = (c?: { expect?: string; flag?: string; state?: string }) => [c?.expect, c?.flag, c?.state];

test("table: a flag never switched on is BLOCKED, also after a repair that could not switch it", () => {
  const first = firstTest([{ flag: "new-cart", tested: false, why: "the recipe has no flags.switch" }]);
  assert.equal(first.outcome, "BLOCKED");
  const asked = first.verdict?.checks.find((c) => c.id === "gespann:untested-flag:new-cart");
  assert.equal(asked?.result, "blocked");
  assert.equal(asked?.gap, "setup", "the orchestrator repairs the copy for it");
  const again = secondTest(first, [], [{ flag: "new-cart", tested: false, why: "the switch still fails" }]);
  assert.deepEqual(again.problems, []);
  assert.equal(again.outcome, "BLOCKED");
  // The orchestrator answers the first test's blocked check with the second's of the same text, flag and state: still blocked.
  const left = again.verdict?.checks.filter((c) => c.id === "gespann:untested-flag:new-cart");
  assert.deepEqual(left?.map((c) => [c.result, ...derivedKey(c)]), [["blocked", ...derivedKey(asked)]]);
});

test("table: a flag switched on in the repair round passes, and the first test's blocked check gets its answer", () => {
  const first = firstTest([{ flag: "new-cart", tested: false, why: "the recipe has no flags.switch" }]);
  const asked = first.verdict?.checks.find((c) => c.id === "gespann:untested-flag:new-cart");
  const again = secondTest(first, [offCheck, onCheck], [{ flag: "new-cart", tested: true, how: "flags.switch" }]);
  assert.deepEqual(again.problems, []);
  assert.equal(again.outcome, "PASS");
  // An orchestrator from before this rule merges by text, flag and state: the answer has the blocked check's.
  const answer = again.verdict?.checks.filter((c) => c.id === "gespann:untested-flag:new-cart");
  assert.equal(answer?.length, 1);
  assert.deepEqual(derivedKey(answer?.[0]), derivedKey(asked));
  assert.equal(answer?.[0]?.result, "pass");
  assert.deepEqual(answer?.[0]?.proof, ["on.png"]);
  // The answer follows the tester's own checks with the flag on.
  const failing = secondTest(first, [offCheck, { ...onCheck, result: "fail", observed: "the cart is empty" }], [{ flag: "new-cart", tested: true, how: "flags.switch" }]);
  assert.equal(failing.outcome, "FAIL");
  assert.equal(failing.verdict?.checks.find((c) => c.id === "gespann:untested-flag:new-cart")?.result, "fail");
});

test("table: a valid exception passes, also through a repair round for another check", () => {
  const exception = { flag: "new-cart", tested: false, exception: "operator_setting", why: "the PR text calls ALLOW_CART an admin setting" };
  assert.equal(firstTest([exception]).outcome, "PASS");
  // A repair round for an unrelated seed gap: the exception stays and the run passes.
  const seed = { ...other, expect: "the order list shows orders", result: "blocked", fix: "seed one order", gap: "data", proof: undefined };
  const first = firstTest([exception], [other, seed], "BLOCKED");
  assert.equal(first.outcome, "BLOCKED");
  const again = secondTest(first, [{ ...seed, result: "pass", proof: ["on.png"], fix: undefined, gap: undefined }], [exception]);
  assert.deepEqual(again.problems, []);
  assert.equal(again.outcome, "PASS");
  // A runner from before the rule settled a reason without the exception field: it stays as that runner judged it.
  const legacy = { summary: "s", checks: [other, seed], proof: ["on.png"], flags: [{ flag: "ALLOW_SIGNUPS", tested: false, why: "an operator setting" }] };
  const mixed = judge(JSON.stringify({ verdict: "PASS", summary: "s2", checks: [{ ...seed, result: "pass", proof: ["on.png"], fix: undefined, gap: undefined }], proof: ["on.png"] }), () => true, [], [], [], [], { settled: legacy });
  assert.deepEqual(mixed.problems, []);
  assert.equal(mixed.outcome, "PASS");
  // A derived check the second test answers with an exception: not applicable, so the run passes.
  const blockedFirst = firstTest([{ flag: "new-cart", tested: false, why: "no switch" }]);
  const excepted = secondTest(blockedFirst, [], [{ ...exception }]);
  assert.equal(excepted.outcome, "PASS");
  assert.equal(excepted.verdict?.checks.find((c) => c.id === "gespann:untested-flag:new-cart")?.result, "not_applicable");
});

test("table: a real failure next to an untested flag is FAIL", () => {
  const first = firstTest([{ flag: "new-cart", tested: false, why: "no switch" }], [{ ...other, result: "fail", observed: "the cart page is blank" }], "FAIL");
  assert.equal(judged("FAIL", [{ ...other, result: "fail", observed: "the cart page is blank" }], [{ flag: "new-cart", tested: false, why: "no switch" }]).outcome, "FAIL");
  assert.equal(first.outcome, "FAIL");
  assert.equal(first.verdict?.checks.some((c) => c.id?.startsWith("gespann:untested-flag:")), false);
});

test("the comment shows an untested flag as blocked only where the runner blocked it", () => {
  const blocked = firstTest([{ flag: "new-cart", tested: false, why: "no switch" }]);
  const render = (j: ReturnType<typeof judge>) => renderComment({ outcome: j.outcome, judged: j, files: [], fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: "abcdef123", baseRef: "main" });
  assert.match(render(blocked), /Feature flag `new-cart`: <img [^>]*alt="Blocked"> blocked, never switched on/);
  // A runner from before the rule: a reason, no exception field, no derived check, PASS.
  const legacy = { verdict: { ...blocked.verdict!, checks: blocked.verdict!.checks.filter((c) => !c.id?.startsWith("gespann:")) }, outcome: "PASS" as const, problems: [] };
  assert.match(render(legacy), /Feature flag `new-cart`: not tested, no switch/);
});

test("flag notes are shown in the comment and never change the outcome", () => {
  const ok = judged("PASS", [offCheck, onCheck], [{ flag: "new-cart", tested: true, how: "flags.switch" }]);
  const note = "Switching the feature flag new-cart on stopped or restarted web, started by gespann, so the flag states may not have run against the same services.";
  const body = renderComment({ outcome: ok.outcome, judged: { ...ok, flagNotes: [note] }, files: ["off.png", "on.png"], fileUrl: (f) => f, runUrl: "u", baseUrl: "https://x", head: "abcdef123", baseRef: "main" });
  assert.ok(body.includes(`- Note: ${note}`));
  assert.equal(ok.outcome, "PASS");
});
