// The run page with an opted-in PDD Kit report: one advisory section and a line on its checks; nothing when off.
import { expect, test as base } from "@playwright/test";
import { demoFixture, openRun as open, seriousAxe } from "./demo-server.mjs";
import { PDD_FILE, seedPdd } from "./pdd-fixture.mjs";

const test = base.extend({ demo: demoFixture({ seed: seedPdd }) });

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

test("a report without checks names its state without a list or a colour of its own", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.pddMissing);
  await expect(page.getByRole("heading", { name: "PDD Kit report: not found" })).toBeVisible();
  await expect(page.getByText(/No report at .+ for the tested commit\. The regular checks ran as usual\./)).toBeVisible();
  await expect(page.getByRole("list", { name: "Checks from the PDD Kit report" })).toHaveCount(0);
  await expect(page.getByText("From the PDD Kit report", { exact: true })).toHaveCount(0);
});

test("the report's long path wraps on a phone without a sideways scroll", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.pddUsed, 390);
  await expect(page.getByRole("heading", { name: "PDD Kit report: 2 checks from it" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

for (const theme of ["light", "dark"]) {
  test(`the report's section reads in the ${theme} theme (axe, serious and critical)`, async ({ page, context, demo }) => {
    await page.emulateMedia({ colorScheme: theme });
    await open(page, context, demo, demo.seeded.pddUsed, 375);
    expect(await seriousAxe(page)).toEqual([]);
  });
}
