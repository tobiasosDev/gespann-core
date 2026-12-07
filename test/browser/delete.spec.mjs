import { expect, test } from "@playwright/test";
import axe from "axe-core";
import { startDemoServer } from "./demo-server.mjs";

const repo = "acceptance-fixture/gespann-demo";

async function noSeriousViolations(page) {
  await page.evaluate(axe.source);
  const result = await page.evaluate(() => window.axe.run(document.querySelector("dialog"), { resultTypes: ["violations"] }));
  expect(result.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
}

test("the delete dialogs say what goes, ask for the typed name and fit a phone and a laptop", async ({ page, context }, info) => {
  const demo = await startDemoServer();
  try {
    await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
    for (const width of [375, 1280]) {
      await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
      for (const theme of ["light", "dark"]) {
        await page.emulateMedia({ colorScheme: theme });

        await page.goto(`${demo.baseURL}/projects/${demo.projectId}/setup`);
        await page.getByRole("button", { name: "Delete project", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: `Delete ${repo}?` });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByText("The repository and the GitHub App installation.", { exact: false })).toBeVisible();
        const confirm = dialog.getByRole("button", { name: "Delete project", exact: true });
        await expect(confirm).toBeDisabled();
        await dialog.getByRole("textbox").fill(repo);
        await expect(confirm).toBeEnabled();
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: info.outputPath(`delete-project-${width}-${theme}.png`), animations: "disabled" });
        // A phone scrolls inside the dialog: the end, with the buttons, as well.
        await dialog.evaluate((d) => d.scrollTo(0, d.scrollHeight));
        await page.screenshot({ path: info.outputPath(`delete-project-${width}-${theme}-end.png`), animations: "disabled" });
        expect(await dialog.evaluate((d) => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(0);
        await noSeriousViolations(page);
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(dialog).toHaveCount(0);

        await page.goto(`${demo.baseURL}/settings#delete`);
        await page.getByRole("button", { name: /^Delete account/ }).click();
        const account = page.getByRole("dialog", { name: "Delete your account?" });
        await expect(account).toBeVisible();
        await expect(account.getByText(repo, { exact: false }).first()).toBeVisible();
        const go = account.getByRole("button", { name: /^Delete account/ });
        await expect(go).toBeDisabled();
        await account.getByRole("textbox").fill("demo-user-that-is-not-me");
        await expect(go).toBeDisabled();
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: info.outputPath(`delete-account-${width}-${theme}.png`), animations: "disabled" });
        // A phone scrolls inside the dialog: the end, with the buttons, as well.
        await account.evaluate((d) => d.scrollTo(0, d.scrollHeight));
        await page.screenshot({ path: info.outputPath(`delete-account-${width}-${theme}-end.png`), animations: "disabled" });
        expect(await account.evaluate((d) => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(0);
        await noSeriousViolations(page);
        await page.keyboard.press("Escape");
        await expect(account).toHaveCount(0);
      }
    }

    // A real deletion of the demo project: it leaves the list.
    await page.goto(`${demo.baseURL}/projects/${demo.projectId}/setup`);
    await page.getByRole("button", { name: "Delete project", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: `Delete ${repo}?` });
    await dialog.getByRole("textbox").fill(repo);
    await dialog.getByRole("button", { name: "Delete project", exact: true }).click();
    await expect(page).toHaveURL(/\/projects$/);
    expect((await page.request.get(`${demo.baseURL}/api/projects/${demo.projectId}`)).status()).toBe(404);
  } finally {
    await demo.close();
  }
});
