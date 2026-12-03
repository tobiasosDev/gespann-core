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
      for (const f of files) copyFileSync(new URL("reference-target.png", fixtureDir), `${proofDir(id)}/${f}`);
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
  };
  ids.newer = insert(508, { head: "d".repeat(40), outcome: "PASS", verdict: judged("PASS", []) });
  ids.falseAlarm = insert(509, { outcome: "FAIL", verdict: judged("FAIL", [{ expect: "Widget shows", observed: "Not within 10 s.", result: "fail" }]) });
  ids.retest = insert(509, { outcome: "PASS", verdict: judged("PASS", [{ expect: "Widget shows", observed: "After 0.4 s.", result: "pass" }]) });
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

async function open(page, context, demo, path, width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
  await page.goto(demo.baseURL + path);
  await expect(page.locator("section[data-form]")).toBeVisible();
}

const states = [
  // state, form, verdict word, primary action (the one filled button), whose problem it is
  ["fail", "verdict", "Failed", "Open pull request", /Your PR broke something/],
  ["pass", "verdict", "Passed", "Open pull request", /worked/],
  ["blocked", "copy", "Blocked", "Fix the test copy", /Not a verdict on your code/],
  ["error", "untested", "Could not test", "Rerun", /This is not a verdict on the PR/],
  ["conflict", "untested", "Merge conflict", "Open pull request", /Nothing was tested/],
  ["running", "live", "Running", null, /working through the change/],
  ["queued", "live", "Queued", null, /waits for a free sandbox/],
  ["superseded", "untested", "Superseded", "Open run", /not a verdict on the PR/],
  ["falseAlarm", "verdict", "Failed", "Open run", /Likely not your PR's fault/],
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
  await expect(page.getByRole("heading", { level: 2, name: "What failed (2)" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Blocked (1)" })).toBeVisible();
  const fold = page.locator("#passed");
  await expect(fold.locator("summary")).toContainText("27 passed checks");
  await expect(page.locator("#check-4")).toBeHidden();
  await fold.locator("summary").click();
  await expect(page.locator("#check-4")).toBeVisible();
  // A failed check whose screenshot is gone keeps its finding and says so.
  await expect(page.locator("#check-2")).toContainText("The screenshot missing.png could not be shown. The tester's finding stands without it.");
});

for (const width of [375, 1280]) {
  test(`a link to a folded check opens the fold and lands on it at ${width}`, async ({ page, context, demo }) => {
    await open(page, context, demo, `/runs/${demo.seeded.fail}#check-20`, width);
    const target = page.locator("#check-20");
    await expect(target).toBeVisible();
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport();
  });
}

test("copying a link to one check puts it in the address bar", async ({ page, context, demo }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page, context, demo, `/runs/${demo.seeded.fail}`);
  await page.getByRole("button", { name: "Copy link to Check 1 of 30" }).click();
  await expect(page).toHaveURL(/#check-1$/);
  await expect(page.getByRole("button", { name: "Link to Check 1 of 30 copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/runs\/\d+#check-1$/);
});

test("a retest that passed says the earlier failure was likely a false alarm", async ({ page, context, demo }) => {
  await open(page, context, demo, `/runs/${demo.seeded.retest}`);
  await expect(page.locator("section[data-form]")).toContainText(`This is a retest: run ${demo.seeded.falseAlarm} of the same commit failed`);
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
