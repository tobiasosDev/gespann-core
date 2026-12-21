// The run page with an opted-in PDD Kit report: one advisory section and a line on its checks; nothing when off.
import { expect, test as base } from "@playwright/test";
import axe from "axe-core";
import { startDemoServer } from "./demo-server.mjs";
import { PDD_FILE, seedPdd } from "./pdd-fixture.mjs";

const test = base.extend({
  demo: [async ({}, use) => {
    const demo = await startDemoServer({ seed: seedPdd });
    try {
      await use(demo);
    } finally {
      await demo.close();
    }
  }, { scope: "worker" }],
});

async function open(page, context, demo, id, width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
  await page.goto(`${demo.baseURL}/runs/${id}`);
  await expect(page.locator("section[data-form]")).toBeVisible();
}

test("without the opt-in the run page says nothing about a PDD Kit report", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.pddOff);
  await expect(page.getByText("What failed: 1 check")).toBeVisible();
  expect(await page.locator("main").innerText()).not.toMatch(/PDD/);
});

test("checks from the report show under it, link to their card and keep their place in the lists", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.pddUsed);
  const section = page.getByRole("heading", { name: "PDD Kit report: 2 checks from it" });
  await expect(section).toBeVisible();
  await expect(page.getByText(/gespann read .+, and the tester added 2 browser checks for assumptions it leaves open\. They count like any other check\./)).toBeVisible();
  await expect(page.getByText(PDD_FILE, { exact: true })).toBeVisible();
  // The verdict counts the checks as usual: 1 failed, 3 passed.
  await expect(page.getByRole("heading", { name: "What failed: 1 check" })).toBeVisible();
  const list = page.getByRole("list", { name: "Checks from the PDD Kit report" });
  await expect(list.getByRole("link")).toHaveCount(2);
  // The failed one has its card open; the passed one is in the fold, which the link opens.
  await expect(page.locator("#check-2").getByText("From the PDD Kit report")).toBeVisible();
  await list.getByRole("link", { name: /Reloading the page/ }).click();
  await expect(page).toHaveURL(/#check-4$/);
  await expect(page.locator("#check-4").getByText("From the PDD Kit report")).toBeVisible();
  await expect(page.getByText("From the PDD Kit report", { exact: true })).toHaveCount(2);
});

for (const [key, count, note] of [
  ["pddNone", "no check from it", /\. No additional check from it was recorded\. The regular checks ran as usual\./],
  ["pddChanged", "changed in this PR", /This PR changes .+ or the rules, proof gate or trusted scope behind it, so gespann held back 3 hints from it\./],
  ["pddStale", "not for this commit", /pdd-report\.md does not match the tested commit, so gespann did not use it\./],
  ["pddMissing", "not found", /No report at .+ for the tested commit\. The regular checks ran as usual\./],
  ["pddUnreadable", "unreadable", /could not be read as a PDD Kit report\. The regular checks ran as usual\./],
]) {
  test(`the ${key} run names its state without a list or a colour of its own`, async ({ page, context, demo }) => {
    await open(page, context, demo, demo.seeded[key]);
    await expect(page.getByRole("heading", { name: `PDD Kit report: ${count}` })).toBeVisible();
    await expect(page.getByText(note)).toBeVisible();
    await expect(page.getByRole("list", { name: "Checks from the PDD Kit report" })).toHaveCount(0);
    await expect(page.getByText("From the PDD Kit report", { exact: true })).toHaveCount(0);
  });
}

test("the report's long path wraps on a phone without a sideways scroll", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.pddUsed, 390);
  await expect(page.getByRole("heading", { name: "PDD Kit report: 2 checks from it" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

for (const theme of ["light", "dark"]) {
  test(`the report's section reads in the ${theme} theme (axe, serious and critical)`, async ({ page, context, demo }) => {
    await page.emulateMedia({ colorScheme: theme });
    await open(page, context, demo, demo.seeded.pddUsed, 375);
    await page.evaluate(axe.source);
    const found = await page.evaluate(async () => {
      const { violations } = await window.axe.run({ include: [["#main"]] });
      return violations.flatMap((v) => v.nodes.filter((n) => ["serious", "critical"].includes(n.impact ?? v.impact)).map((n) => `${v.id}: ${n.target.join(" ")}`));
    });
    expect(found).toEqual([]);
  });
}
