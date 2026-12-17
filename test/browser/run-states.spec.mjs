// The run page's verdict band per state, its one primary action, the fold of passed checks and links to one check.
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync } from "node:fs";
import { expect, test as base } from "@playwright/test";
import axe from "axe-core";
import { startDemoServer } from "./demo-server.mjs";

const at = "2026-11-23T11:00:00.000Z";
const later = "2026-11-23T11:05:00.000Z";
const H = "c".repeat(40);

/** One run per state, on the demo project. Returns the run ids by state. */
async function seed({ db, projectId, fixtureDir, proofDir }) {
  const insert = (pr, fields) => {
    const row = { project_id: projectId, pr, title: `PR ${pr}`, head: H, base: "a".repeat(40), base_ref: "main", status: "done", token: randomUUID().replaceAll("-", ""), files: "[]", created: at, started: at, finished: later, ...fields };
    const keys = Object.keys(row);
    const id = Number(db.sql.prepare(`insert into runs (${keys.join(",")}) values (${keys.map(() => "?").join(",")})`).run(...keys.map((k) => row[k])).lastInsertRowid);
    const files = JSON.parse(row.files);
    if (files.length) {
      mkdirSync(proofDir(id), { recursive: true });
      // The base branch's picture (`base-…`) differs from the PR's, as before and after do.
      for (const f of files) copyFileSync(new URL(f.startsWith("base-") ? "reference-before.png" : "reference-target.png", fixtureDir), `${proofDir(id)}/${f}`);
    }
    return id;
  };
  const judged = (verdict, checks, extra = {}) => JSON.stringify({ verdict: { verdict, summary: `The tester's summary of a ${verdict} run.`, checks, proof: [] }, outcome: extra.outcome ?? verdict, problems: extra.problems ?? [] });
  const checks = Array.from({ length: 30 }, (_, i) => ({
    expect: `Check number ${i + 1} works`,
    observed: i === 0 ? "It broke." : i === 1 ? "It broke without a screenshot." : i === 2 ? "The copy has no test user." : "It works.",
    result: i < 2 ? "fail" : i === 2 ? "blocked" : "pass",
    proof: i === 1 ? ["missing.png"] : ["shot.png"],
  }));
  // Checks are 1-based in links: #check-4 is the first passed one.
  const ids = {
    fail: insert(501, { outcome: "FAIL", verdict: judged("FAIL", checks), files: '["shot.png"]' }),
    pass: insert(502, { outcome: "PASS", verdict: judged("PASS", [{ expect: "It works", observed: "It does.", result: "pass", proof: ["shot.png"] }]), files: '["shot.png"]' }),
    blocked: insert(503, { outcome: "BLOCKED", verdict: judged("BLOCKED", [{ expect: "Pay", observed: "No key.", result: "blocked", fix: "A payment key." }]) }),
    error: insert(504, { status: "failed", outcome: "FAIL", error: "sandbox did not answer within 10 minutes" }),
    conflict: insert(505, { conflict: '["src/a.ts"]' }),
    running: insert(506, { status: "running", finished: null }),
    queued: insert(507, { status: "queued", started: null, finished: null }),
    superseded: insert(508, { status: "cancelled", error: "superseded by a newer push" }),
    rejected: insert(510, { outcome: "FAIL", verdict: judged("PASS", [{ expect: "It works", observed: "It does.", result: "pass", proof: [] }], { outcome: "FAIL", problems: ["A passed check has no screenshot."] }) }),
  };
  // A passed focus check with its before picture from main (`before`, orchestrator/src/verify.rs).
  ids.beforeAfter = insert(512, {
    outcome: "PASS",
    files: '["shot.png","base-shot.png"]',
    verdict: judged("PASS", [{ expect: "The heading reads Welcome", observed: "It reads Welcome.", result: "pass", focus: true, compare: true, proof: ["shot.png"], before: { observed: "It reads Hello.", proof: ["base-shot.png"] } }]),
  });
  ids.newer = insert(508, { head: "d".repeat(40), outcome: "PASS", verdict: judged("PASS", []) });
  ids.falseAlarm = insert(509, { outcome: "FAIL", verdict: judged("FAIL", [{ expect: "Widget shows", observed: "Not within 10 s.", result: "fail" }]) });
  ids.retest = insert(509, { outcome: "PASS", verdict: judged("PASS", [{ expect: "Widget shows", observed: "After 0.4 s.", result: "pass" }]) });
  // A pass the copy could not count: a flag the PR touches was never switched on. An older worker ran it, and
  // gespann could not post the result to GitHub yet: every line the run page adds around its band at once.
  ids.flagBlocked = insert(511, {
    outcome: "BLOCKED",
    access_mode: "legacy-worker",
    files: '["shot.png"]',
    verdict: JSON.stringify({
      verdict: { verdict: "BLOCKED", summary: "The new cart works, but only with the flag at its default.", checks: [{ expect: "The cart shows the coupon field", observed: "It does.", result: "pass", proof: ["shot.png"] }], flags: [{ flag: "new_cart", tested: false, why: "the recipe has no flags.switch command for it" }], untestedFlags: ["new_cart"], proof: [] },
      outcome: "BLOCKED",
      problems: [],
      flagNotes: ["old_banner appears only in a test file, so it was not switched."],
    }),
  });
  db.sql.prepare("insert into run_publications (run_id, tries, due, error) values (?, 5, '9999', ?)").run(ids.flagBlocked, "GitHub did not accept the check: 502 Bad Gateway. gespann stopped retrying; the result above stands.");
  return ids;
}

const test = base.extend({
  demo: [async ({}, use) => {
    const demo = await startDemoServer({ seed });
    try {
      await use(demo);
    } finally {
      await demo.close();
    }
  }, { scope: "worker" }],
});

const reader = base.extend({
  demo: [async ({}, use) => {
    // The project's owner always manages it, so another user owns it here and the demo user only reads the repository.
    const demo = await startDemoServer({
      role: "read",
      seed: async (ctx) => {
        const ids = await seed(ctx);
        const lead = ctx.db.upsertUser({ github_id: 990_001, login: "project-lead", name: null, avatar: null });
        ctx.db.sql.prepare("update projects set owner_id = ? where id = ?").run(lead.id, ctx.projectId);
        return ids;
      },
    });
    try {
      await use(demo);
    } finally {
      await demo.close();
    }
  }, { scope: "worker" }],
});

async function open(page, context, demo, path, width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
  await page.goto(demo.baseURL + path);
  await expect(page.locator("section[data-form]")).toBeVisible();
}

const states = [
  // state, form, verdict word, the one filled button (only where this page offers the real next step), whose problem it is
  ["fail", "verdict", "Failed", null, /A verdict on this PR: 2 checks failed with your change/],
  ["pass", "verdict", "Passed", null, /worked/],
  ["blocked", "copy", "Blocked", "Fix the test copy", /Not a verdict on your code/],
  ["rejected", "untested", "Not judged", "Rerun", /Not a verdict on your PR/],
  ["error", "untested", "Could not test", "Rerun", /This is not a verdict on the PR/],
  ["conflict", "untested", "Merge conflict", null, /Nothing was tested/],
  ["running", "live", "Running", null, /working through the change/],
  ["queued", "live", "Queued", null, /waits for a free sandbox/],
  ["superseded", "untested", "Superseded", "Open run", /not a verdict on the PR/],
  ["falseAlarm", "verdict", "Failed", null, /A verdict on this PR: 1 check failed/],
];

for (const [state, form, word, primary, kicker] of states) {
  test(`the ${state} run opens with its band, its words and one primary action`, async ({ page, context, demo }) => {
    await open(page, context, demo, `/runs/${demo.seeded[state]}`);
    const band = page.locator("section[data-form]");
    await expect(band).toHaveAttribute("data-form", form);
    // The verdict is the page's h1: read first, and where "Skip to content" lands.
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(word);
    await expect(band).toContainText(kicker);
    const filled = band.locator(".bg-primary");
    if (primary) {
      await expect(filled).toHaveCount(1);
      await expect(filled).toContainText(primary);
    } else {
      await expect(filled).toHaveCount(0);
    }
  });
}

test("a primary action that leads to another run goes there", async ({ page, context, demo }) => {
  await open(page, context, demo, `/runs/${demo.seeded.superseded}`);
  await page.locator("section[data-form] .bg-primary").click();
  await expect(page).toHaveURL(new RegExp(`/runs/${demo.seeded.newer}$`));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Passed");
});

test("failures and blocked checks come first; passes are folded with their count", async ({ page, context, demo }) => {
  await open(page, context, demo, `/runs/${demo.seeded.fail}`);
  // The headings name what they count, as the band does ("2 failed" over "What failed: 2 checks").
  await expect(page.locator("section[data-form]")).toContainText("27 of 30 checks passed, 2 failed, 1 blocked.");
  await expect(page.getByRole("heading", { level: 2, name: "What failed: 2 checks" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Blocked: 1 check" })).toBeVisible();
  const fold = page.locator("#passed");
  await expect(fold.locator("summary")).toContainText("27 passed checks");
  await expect(page.locator("#check-4")).toBeHidden();
  await fold.locator("summary").click();
  await expect(page.locator("#check-4")).toBeVisible();
  // A failed check whose screenshot is gone keeps its finding and says so.
  await expect(page.locator("#check-2")).toContainText("The screenshot missing.png could not be shown. The tester's finding stands without it.");
});

/** Where the target's top sits once the page has settled, and how far down a sticky bar at the top reaches. */
async function landing(page, selector) {
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1200);
  return page.evaluate((sel) => {
    const bar = [...document.querySelectorAll("body *")].find((h) => {
      const r = h.getBoundingClientRect();
      return getComputedStyle(h).position === "sticky" && r.height > 0 && r.top >= 0 && r.top < 2;
    });
    return { top: document.querySelector(sel).getBoundingClientRect().top, below: bar ? bar.getBoundingClientRect().bottom : 0 };
  }, selector);
}

// Links open with and without reduced motion: a smooth scroll that ran while screenshots above loaded used to stop
// hundreds of pixels short of the target, and the suite's default (reduced motion) never saw it. check-1 is a card
// at the top, check-20 sits in the folded passes.
for (const motion of ["reduce", "no-preference"]) {
  for (const width of [375, 1280]) {
    for (const key of ["check-1", "check-20"]) {
      test(`a link to ${key} lands with its heading in view at ${width}, motion ${motion}`, async ({ page, context, demo }) => {
        await page.emulateMedia({ reducedMotion: motion });
        await open(page, context, demo, `/runs/${demo.seeded.fail}#${key}`, width);
        const target = page.locator(`#${key}`);
        await expect(target).toBeVisible();
        await expect(target).toBeFocused();
        const at = await landing(page, `#${key}`);
        expect(at.top, "below any sticky bar").toBeGreaterThanOrEqual(at.below);
        expect(at.top, "near the top of the screen").toBeLessThan(at.below + 80);
      });
    }
  }
}

test("copying a link to one check puts it in the address bar", async ({ page, context, demo }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page, context, demo, `/runs/${demo.seeded.fail}`);
  await page.getByRole("button", { name: "Copy link to Check 1 of 30" }).click();
  await expect(page).toHaveURL(/#check-1$/);
  await expect(page.getByRole("button", { name: "Link to Check 1 of 30 copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/runs\/\d+#check-1$/);
});

test("two runs of the same commit with different results say so as a fact, in both directions", async ({ page, context, demo }) => {
  await open(page, context, demo, `/runs/${demo.seeded.retest}`);
  await expect(page.locator("section[data-form]")).toContainText(`This commit failed in run ${demo.seeded.falseAlarm}. The two results differ; this run is the newer one.`);
  await open(page, context, demo, `/runs/${demo.seeded.falseAlarm}`);
  const band = page.locator("section[data-form]");
  await expect(band).toContainText(`This commit passed in run ${demo.seeded.retest}. The two results differ; run ${demo.seeded.retest} is the newer one.`);
  await expect(band).not.toContainText(/likely|false alarm|fault/i);
});

test("a report gespann did not accept lists why in the band, by cause", async ({ page, context, demo }) => {
  await open(page, context, demo, `/runs/${demo.seeded.rejected}`);
  const band = page.locator("section[data-form]");
  await expect(band).toContainText("Screenshots the result needs are missing.");
  await expect(band).toContainText("A passed check has no screenshot.");
  await expect(band).not.toContainText("1 of 1 checks passed");
});

test("on a phone the first failed check and its proof start within the first two screens", async ({ page, context, demo }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
  await page.goto(`${demo.baseURL}/runs/${demo.seeded.fail}`);
  const card = page.locator("#check-1");
  await expect(card).toBeVisible();
  const title = await card.locator("h3").boundingBox();
  const proof = await card.locator("figure").boundingBox();
  expect(title.y).toBeLessThan(812);
  expect(proof.y).toBeLessThan(812 * 2);
});

test("on a phone the verdict comes before the title and the actions fill the band", async ({ page, context, demo }) => {
  await open(page, context, demo, `/runs/${demo.seeded.error}`, 375);
  const order = await page.evaluate(() => [...document.querySelectorAll("#main h1, #main h2")].slice(0, 2).map((h) => h.textContent));
  expect(order).toEqual(["Could not test", "#504 PR 504"]);
  // The primary action is a thumb-sized button, and the actions share the band's full width.
  const band = await page.locator("section[data-form]").boundingBox();
  const buttons = await page.locator("section[data-form] :is(a, button)").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON()));
  expect(buttons[0].height).toBeGreaterThanOrEqual(44);
  expect(Math.max(...buttons.map((b) => b.right)) - Math.min(...buttons.map((b) => b.left))).toBeGreaterThan(band.width * 0.8);
  await expect(page.getByText("Where it stopped")).toBeVisible();
  await expect(page.locator("[aria-current=step]")).toContainText("Sandbox");
});

for (const theme of ["light", "dark"]) {
  test(`every band reads in the ${theme} theme (axe, serious and critical)`, async ({ page, context, demo }) => {
    await page.emulateMedia({ colorScheme: theme });
    for (const [state] of states) {
      await open(page, context, demo, `/runs/${demo.seeded[state]}`, 375);
      await page.evaluate(axe.source);
      const found = await page.evaluate(async () => {
        const { violations } = await window.axe.run({ include: [["#main"]] });
        return violations.flatMap((v) => v.nodes.filter((n) => ["serious", "critical"].includes(n.impact ?? v.impact)).map((n) => `${v.id}: ${n.target.join(" ")}`));
      });
      expect(found, state).toEqual([]);
    }
  });
}

// Screenshots for review: the band of a passed, a failed, a blocked, a "could not test" and a flag-blocked run
// at every width and theme. Nothing may scroll sideways.
test("a passed check shows the base branch before and the PR after, side by side", async ({ page, context, demo }) => {
  for (const width of [375, 1280]) {
    await open(page, context, demo, `/runs/${demo.seeded.beforeAfter}`, width);
    const passed = page.locator("#check-1");
    if (!(await passed.isVisible())) await page.getByText(/passed check/i).first().click();
    await expect(passed.getByText("Before: main")).toBeVisible();
    await expect(passed.getByText("After: this PR")).toBeVisible();
    const shots = await passed.locator("img").evaluateAll((imgs) => imgs.map((i) => i.getAttribute("src") ?? ""));
    expect(shots.some((s) => s.includes("base-shot.png")), "the base's screenshot").toBe(true);
    expect(shots.some((s) => s.includes("shot.png") && !s.includes("base-")), "the PR's screenshot").toBe(true);
  }
});

for (const state of ["pass", "fail", "blocked", "error", "flagBlocked", "beforeAfter"]) {
  test(`the ${state} run page at every width and theme`, async ({ page, context, demo }, info) => {
    for (const width of [375, 768, 1280, 1920]) {
      for (const theme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme: theme });
        await open(page, context, demo, `/runs/${demo.seeded[state]}`, width);
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: info.outputPath(`run-${state}-${width}-${theme}.png`), fullPage: true, animations: "disabled" });
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      }
    }
  });
}

test("a flag the copy never switched on leads the band, and the run's other lines sit around it", async ({ page, context, demo }) => {
  await open(page, context, demo, `/runs/${demo.seeded.flagBlocked}`);
  const band = page.locator("section[data-form]");
  await expect(band).toHaveAttribute("data-form", "copy");
  await expect(band).toContainText("never switched on the feature flag the PR touches");
  await expect(band).toContainText("a flags.switch command in the recipe that switches new_cart on the copy.");
  await expect(band).toContainText("old_banner appears only in a test file");
  await expect(band.locator(".bg-primary")).toContainText("Fix the test copy");
  await expect(page.getByText("Key rules from the pull request applied to this run")).toBeVisible();
  await expect(page.getByText("GitHub did not accept the check: 502 Bad Gateway.")).toBeVisible();
  await expect(page.getByText("Screenshots and recordings can show credentials visible on the test screen.")).toBeVisible();
});

reader("a repository reader gets no rerun and no setup step, and the band says why", async ({ page, context, demo }, info) => {
  for (const width of [375, 768, 1280, 1920]) {
    for (const theme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: theme });
      await open(page, context, demo, `/runs/${demo.seeded.blocked}`, width);
      const band = page.locator("section[data-form]");
      await expect(band.locator(".bg-primary")).toHaveCount(0);
      await expect(band.getByRole("button", { name: /Rerun/ })).toHaveCount(0);
      await expect(band).toContainText("GitHub write access is required to rerun.");
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: info.outputPath(`run-reader-blocked-${width}-${theme}.png`), fullPage: true, animations: "disabled" });
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    }
  }
});
