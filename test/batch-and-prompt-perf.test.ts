import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { findChromeBinary, imageLooksBlank, playwrightSearchDirs, resolvePlaywrightBrowsersPath, resolveStepUrl, runAssertions, safeShotName } from "../src/verify/batch.ts";
import { DIFF_PATCH_FILE, DIFF_STAT_FILE, hasSpeedClaim } from "../src/verify/context.ts";
import { basePrompt, picturePlan, promptFor, testerPrompt, type TesterInput } from "../src/verify/prompt.ts";
import { parseRecipe } from "../src/verify/recipe.ts";
import { requestedScreens } from "../.gespann/viewport-proof.mjs";

test("promptFor pre-computes diff, CI files and conditional speed rules", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-ctx-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const work = join(dir, "work");
  mkdirSync(repo, { recursive: true });
  mkdirSync(work, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  mkdirSync(join(repo, "e2e"), { recursive: true });
  writeFileSync(join(repo, "e2e", "login.spec.ts"), "test('login', () => {});\n");
  writeFileSync(join(repo, "app.ts"), "export const title = 'Old';\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "app.ts"), "export const title = 'New Heading';\n");
  git("commit", "-qam", "change heading");
  const head = git("rev-parse", "HEAD");

  writeFileSync(join(work, "pr.md"), "# Update heading\n\nUpdates page heading to New Heading.\n");
  const recipeFile = join(dir, "verify.yml");
  writeFileSync(recipeFile, 'version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://127.0.0.1:4000\n');

  const prompt = promptFor("tester", {
    repo: "acme/app",
    pr: 12,
    head,
    base,
    url: "http://127.0.0.1:4000",
    out: join(dir, "out"),
    work,
    criteria: "",
    recipeFile,
    repoDir: repo,
  });

  assert.ok(existsSync(join(work, DIFF_PATCH_FILE)));
  assert.ok(existsSync(join(work, DIFF_STAT_FILE)));
  assert.match(prompt, /Pre-collected PR context/);
  assert.match(prompt, /Updates page heading to New Heading/);
  assert.match(prompt, /e2e\/login\.spec\.ts/);
  assert.match(prompt, /\+export const title = 'New Heading';/);
  assert.match(prompt, /gespann batch/);
  // Preserves the exact commit range format that .gespann/fixture-ci.mjs parses even with inline diffs.
  assert.match(prompt, new RegExp(`\`git diff ${base}\\.\\.\\.${head}\``));
  // No speed claim in PR text or diff -> compact one-liner instead of full measure block.
  assert.doesNotMatch(prompt, /It sends the request 100 times/);

  // With a speed claim in PR text -> full measure rules are included.
  writeFileSync(join(work, "pr.md"), "# Faster invoice list\n\nCuts latency by 60% with query caching.\n");
  const perfPrompt = promptFor("tester", {
    repo: "acme/app",
    pr: 13,
    head,
    base,
    url: "http://127.0.0.1:4000",
    out: join(dir, "out"),
    work,
    criteria: "",
    recipeFile,
    repoDir: repo,
  });
  assert.match(perfPrompt, /It sends the request 100 times/);
  assert.equal(hasSpeedClaim("Reduce latency of search", ""), true);
});

test("Chrome fallback reads binary overrides when resolving the browser", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-chrome-"));
  const chrome = join(dir, "chrome");
  writeFileSync(chrome, "");
  const original = process.env;
  t.after(() => {
    process.env = original;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env = { ...original, CHROME_PATH: chrome, CHROMIUM_PATH: process.execPath };
  assert.equal(findChromeBinary(), chrome);
  process.env.CHROME_PATH = join(dir, "missing");
  assert.equal(findChromeBinary(), process.execPath);
});

test("safeShotName and resolveStepUrl validate batch inputs", () => {
  assert.equal(safeShotName("invoices.png"), "invoices.png");
  assert.throws(() => safeShotName("../secret.png"));
  assert.throws(() => safeShotName("sub/shot.png"));
  assert.throws(() => safeShotName("script.sh"));

  assert.equal(resolveStepUrl("/login", "http://127.0.0.1:4000"), "http://127.0.0.1:4000/login");
  assert.equal(resolveStepUrl("http://127.0.0.1:5000/a", "http://127.0.0.1:4000"), "http://127.0.0.1:5000/a");
  assert.equal(
    resolveStepUrl("http://127.0.0.1:3000/projects?tab=1", "http://127.0.0.1:4500/__gespann/mirror", "http://127.0.0.1:3000"),
    "http://127.0.0.1:4500/projects?tab=1",
  );
  assert.throws(() => resolveStepUrl("/login", ""));
});

test("testerPrompt keeps batch instructions on web and omits them on iOS", () => {
  const recipe = parseRecipe('version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://127.0.0.1:3000\n');
  const web = testerPrompt({ repo: "o/r", pr: 1, head: "h", base: "b", url: "http://127.0.0.1:3000", out: "/o", work: "/w", criteria: "", recipe });
  assert.match(web, /gespann batch \/w \/o --url http:\/\/127\.0\.0\.1:3000/);
  const ios = testerPrompt({ repo: "o/r", pr: 1, head: "h", base: "b", url: "ios-simulator://com.acme.app", out: "/o", work: "/w", criteria: "", recipe, platform: "macos" });
  assert.doesNotMatch(ios, /gespann batch/);
});

test("testerPrompt and basePrompt include mirror --viewport, preserve viewport-proof regexes, and inline PR batch plan on base", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-base-prompt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, "base-work");
  const prWork = join(dir, "pr-work");
  mkdirSync(work, { recursive: true });
  mkdirSync(prWork, { recursive: true });
  const recipeFile = join(dir, "verify.yml");
  writeFileSync(recipeFile, 'version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://127.0.0.1:4000\n');
  const prPlanPath = join(prWork, "batch-plan.json");
  writeFileSync(
    prPlanPath,
    JSON.stringify({
      setup: [{ action: "goto", url: "/login" }],
      checks: [
        { id: "projects-header", expect: "Projects header", steps: [{ action: "goto", url: "/projects" }], assert: [{ visible: "New" }], shot: "projects.png" },
        { id: "other", expect: "Other page", shot: "other.png" },
      ],
    }),
  );

  const viewports = [
    { id: "desktop", name: "Desktop", width: 1440, height: 900 },
    { id: "mobile", name: "Mobile", width: 390, height: 844 },
  ];
  const mirror = "http://127.0.0.1:45123/__gespann/mirror";

  const tPrompt = promptFor("tester", {
    repo: "acme/app",
    pr: 42,
    head: "h",
    base: "b",
    url: "http://127.0.0.1:4000",
    mirror,
    viewports,
    out: join(dir, "out"),
    work: prWork,
    criteria: "",
    recipeFile,
  });
  const tScreens = requestedScreens(tPrompt, mirror);
  assert.equal(tScreens.viewports.length, 2);
  assert.ok(tScreens.canvas, "testerPrompt must match viewport-proof requestedScreens regex");
  assert.match(tPrompt, new RegExp(`gespann batch .* --url ${mirror.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} --viewport ${tScreens.canvas.width}x${tScreens.canvas.height}`));

  const bPrompt = promptFor("base", {
    repo: "acme/app",
    pr: 42,
    head: "b",
    base: "b",
    url: "http://127.0.0.1:4000",
    mirror,
    viewports,
    out: join(dir, "base-out"),
    work,
    criteria: "",
    recipeFile,
    claims: [{ expect: "Projects header", observed: "Shows Projects (2)", compare: true }],
    prBatchPlan: prPlanPath,
  });
  const bScreens = requestedScreens(bPrompt, mirror);
  assert.equal(bScreens.viewports.length, 2);
  assert.ok(bScreens.canvas, "basePrompt must match viewport-proof requestedScreens regex");
  assert.match(bPrompt, new RegExp(`gespann batch .* --url ${mirror.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} --viewport ${bScreens.canvas.width}x${bScreens.canvas.height}`));
  assert.match(bPrompt, /"projects-header"/);
  assert.ok(existsSync(join(work, "pr-batch-plan.json")));
  assert.match(bPrompt, /--file .*before-batch.json/);
  assert.deepEqual(JSON.parse(readFileSync(join(work, "before-batch.json"), "utf8")), {
    setup: [{ action: "goto", url: "/login" }],
    checks: [{ id: "projects-header", expect: "Projects header", steps: [{ action: "goto", url: "/projects" }], shot: "projects.png" }],
  });
});

test("prepared before pictures require an unambiguous navigation plan and no failure investigation", () => {
  const check = { id: "a", expect: "Header", shot: "a.png" };
  const plan = { checks: [check] };
  const claims = [{ expect: check.expect, observed: "New", compare: true }];
  assert.equal(picturePlan(plan, [{ ...claims[0]!, compare: false }]), undefined);
  assert.equal(picturePlan({ checks: [check, check] }, claims), undefined);
  assert.equal(picturePlan({ checks: [] }, claims), undefined);
  assert.equal(picturePlan({ ...plan, setup: [{ action: "exec", cmd: "echo test" }] }, claims), undefined);
  assert.equal(picturePlan({ ...plan, setup: [{ action: "goto", url: "//example.org" }] }, claims), undefined);
  assert.equal(picturePlan({ checks: [{ ...check, steps: [{ action: "eval", js: "true" }] }] }, claims), undefined);
});

test("imageLooksBlank distinguishes a solid blank frame from a rendered screenshot", { skip: spawnSync("ffmpeg", ["-version"]).status !== 0 && "requires ffmpeg" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-blank-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const blank = join(dir, "blank.png");
  const drawn = join(dir, "drawn.png");
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=#eff2ea:s=320x180:d=0.1", "-frames:v", "1", blank], { timeout: 10_000 });
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=320x180:d=0.1", "-frames:v", "1", drawn], { timeout: 10_000 });
  assert.equal(imageLooksBlank(blank), true);
  assert.equal(imageLooksBlank(drawn), false);
});

test("runAssertions checks bare selector visibility and rejects malformed or unknown assertions", async () => {
  const visibleSelectors = new Set(["#present"]);
  const driver = {
    kind: "playwright",
    setViewport: async () => undefined,
    goto: async () => undefined,
    waitReady: async () => undefined,
    click: async () => undefined,
    fill: async () => undefined,
    type: async () => undefined,
    select: async () => undefined,
    press: async () => undefined,
    hover: async () => undefined,
    upload: async () => undefined,
    wait: async () => undefined,
    scroll: async () => undefined,
    expectDialog: () => undefined,
    evaluate: async () => undefined,
    screenshotTo: async () => true,
    url: async () => "http://127.0.0.1:4000/",
    title: async () => "Home",
    textExcerpt: async () => "Home",
    overflow: async () => ({ x: false, scrollWidth: 100, innerWidth: 100 }),
    elementHints: async () => [],
    isVisible: async (target: { selector?: string; text?: string }) => Boolean(target.selector && visibleSelectors.has(target.selector)),
    waitVisible: async () => false,
    waitHidden: async () => true,
    textOf: async (selector: string) => selector === "#present" ? "" : null,
    mirrorWarnings: async () => [],
    waitForShotReady: async () => undefined,
    flushPaint: async () => undefined,
    drainErrors: () => ({ consoleErrors: [], pageErrors: [], failedRequests: [], dialogs: [] }),
    close: async () => undefined,
  } as const;
  const run = (asserts: Record<string, unknown>[]) =>
    runAssertions(
      driver as Parameters<typeof runAssertions>[0],
      asserts as Parameters<typeof runAssertions>[1],
      { consoleErrors: [], pageErrors: [], failedRequests: [], dialogs: [] },
      { x: false, scrollWidth: 100, innerWidth: 100 },
      "http://127.0.0.1:4000/",
      "Home",
      10,
    );

  const missingSelector = await run([{ selector: "#does-not-exist" }]);
  assert.equal(missingSelector.results.length, 1);
  assert.equal(missingSelector.results[0]?.ok, false);

  for (const assertion of [{ equals: "" }, { contains: "" }]) {
    const missing = await run([{ selector: "#missing", ...assertion }]);
    assert.equal(missing.results[0]?.ok, false);
    assert.match(missing.results[0]?.detail ?? "", /selector not found/);
    const empty = await run([{ selector: "#present", ...assertion }]);
    assert.equal(empty.results[0]?.ok, true);
  }

  const presentSelector = await run([{ selector: "#present" }]);
  assert.equal(presentSelector.results.length, 1);
  assert.equal(presentSelector.results[0]?.ok, true);

  const bareEquals = await run([{ equals: "Home" }]);
  assert.equal(bareEquals.results.length, 1);
  assert.equal(bareEquals.results[0]?.ok, false);

  const containsAndBareEquals = await run([{ contains: "Home", equals: "Nope" }]);
  assert.equal(containsAndBareEquals.results.length, 2);
  assert.equal(containsAndBareEquals.results[0]?.ok, true);
  assert.equal(containsAndBareEquals.results[1]?.ok, false);
  assert.match(containsAndBareEquals.results[1]?.detail ?? "", /"equals" requires "selector"/);

  const typoKey = await run([{ urlContain: "/home" }]);
  assert.equal(typoKey.results.length, 1);
  assert.equal(typoKey.results[0]?.ok, false);

  const emptyAssertion = await run([{}]);
  assert.equal(emptyAssertion.results.length, 1);
  assert.equal(emptyAssertion.results[0]?.ok, false);
});

test("playwrightSearchDirs and resolvePlaywrightBrowsersPath find host-installed Playwright when HOME is a sandbox", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-pw-home-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sandbox = join(dir, "sandbox");
  const hostHome = join(dir, "host-user");
  const hostBrowsers = join(hostHome, ".cache", "ms-playwright");
  mkdirSync(sandbox, { recursive: true });
  mkdirSync(hostBrowsers, { recursive: true });

  const dirs = playwrightSearchDirs({ HOME: sandbox }, hostHome);
  assert.ok(dirs.includes(join(hostHome, ".local", "lib", "node_modules", "@playwright", "mcp", "node_modules")));
  assert.equal(resolvePlaywrightBrowsersPath({ HOME: sandbox }, hostHome), hostBrowsers);
  assert.equal(resolvePlaywrightBrowsersPath({ HOME: sandbox, PLAYWRIGHT_BROWSERS_PATH: "/custom" }, hostHome), undefined);

  // Verify Playwright reads PLAYWRIGHT_BROWSERS_PATH at module load time before launch.
  const batchUrl = pathToFileURL(join(process.cwd(), "src", "verify", "batch.ts")).href;
  const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: sandbox };
  delete childEnv.PLAYWRIGHT_BROWSERS_PATH;
  const exePath = execFileSync(
    process.execPath,
    ["-e", `import(${JSON.stringify(batchUrl)}).then(({ loadPlaywright }) => { const pw = loadPlaywright(process.env, ${JSON.stringify(hostHome)}); console.log(pw.chromium.executablePath()); })`],
    { env: childEnv, encoding: "utf8" },
  ).trim();
  assert.ok(exePath.startsWith(hostBrowsers), `expected Playwright executable inside ${hostBrowsers}, got ${exePath}`);
});

test("testerPrompt and basePrompt keep large joined addenda intact without re-compacting", () => {
  const recipe = parseRecipe('version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: http://127.0.0.1:3000\n');
  const shortNotes = `# Copy notes\n\n${"Notes detail line.\n".repeat(120)}`; // ~2300 chars
  const recipePrompt = `## Tester rules\n\nNever delete customer records.\n${"Extra rule context.\n".repeat(120)}`; // ~2400 chars
  const joinedAddendum = `${shortNotes.trim()}\n\n${recipePrompt.trim()}`; // > 4000 chars

  // Pass a legacy notesFile field to ensure joined addenda are never re-compacted even if supplied.
  const promptWithJoined = testerPrompt({
    repo: "o/r",
    pr: 1,
    head: "h",
    base: "b",
    url: "http://127.0.0.1:3000",
    out: "/o",
    work: "/w",
    criteria: "",
    recipe,
    addendum: joinedAddendum,
    notesFile: "/work/NOTES.md",
  } as TesterInput & { notesFile: string });
  assert.match(promptWithJoined, /Never delete customer records\./);
  assert.doesNotMatch(promptWithJoined, /Tester rules \(L\d+-\d+\)/);

  const baseWithJoined = basePrompt({
    repo: "o/r",
    pr: 1,
    head: "h",
    base: "b",
    url: "http://127.0.0.1:3000",
    out: "/o",
    work: "/w",
    criteria: "",
    recipe,
    addendum: joinedAddendum,
    notesFile: "/work/NOTES.md",
    claims: [{ expect: "Cart works", observed: "Failed", pre_existing: "Same on main" }],
  } as TesterInput & { notesFile: string; claims: { expect: string; observed: string; pre_existing: string }[] });
  assert.match(baseWithJoined, /Never delete customer records\./);
  assert.doesNotMatch(baseWithJoined, /Tester rules \(L\d+-\d+\)/);
});
