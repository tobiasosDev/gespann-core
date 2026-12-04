import { expect, test as base } from "@playwright/test";
import { startDemoServer } from "./demo-server.mjs";

const test = base.extend({
  demo: [async ({}, use) => {
    const demo = await startDemoServer();
    try {
      await use(demo);
    } finally {
      await demo.close();
    }
  }, { scope: "worker" }],
});

// Settings has one heading for phones and one for wider screens; only one of them shows.
const pages = [
  { name: "settings", path: () => "/settings", heading: "Settings" },
  // The run page's h1 is its verdict, the first thing to read.
  { name: "run", path: ({ runId }) => `/runs/${runId}`, heading: "Passed" },
];

for (const width of [375, 1280]) {
  for (const { name, path, heading } of pages) {
    test(`Skip to content lands on the visible ${name} heading at ${width}`, async ({ page, context, demo }) => {
      await page.setViewportSize({ width, height: 900 });
      await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
      await page.goto(demo.baseURL + path(demo));
      const title = page.getByRole("heading", { level: 1, name: heading, exact: true });
      await expect(title).toBeVisible();

      await page.keyboard.press("Tab");
      await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(title).toBeFocused();

      // The landing point is not a control: once focus moves on, it leaves no extra stop behind.
      await page.keyboard.press("Tab");
      await expect(title).not.toBeFocused();
      await expect(page.locator("#main[tabindex], #main h1[tabindex]")).toHaveCount(0);
    });
  }
}
