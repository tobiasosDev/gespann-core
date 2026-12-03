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

// The class <html> has when <body> starts: what the first paint shows, before React runs.
const recordFirstClass = () => {
  new MutationObserver((_, observer) => {
    if (!document.body) return;
    window.firstClass = document.documentElement.className;
    observer.disconnect();
  }).observe(document, { childList: true, subtree: true });
};
const isDark = (page) => page.evaluate(() => document.documentElement.classList.contains("dark"));
const background = (page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

test.beforeEach(async ({ context, demo }) => {
  await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
  await context.addInitScript(recordFirstClass);
});

for (const scheme of ["light", "dark"]) {
  test(`follows a ${scheme} system from the first paint`, async ({ page, demo }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(`${demo.baseURL}/projects`);
    await expect(page.getByRole("heading", { name: "Projects", level: 1 })).toBeVisible();
    expect(await page.evaluate(() => window.firstClass.includes("dark"))).toBe(scheme === "dark");
    expect(await background(page)).toBe(scheme === "dark" ? "rgb(18, 17, 38)" : "rgb(238, 239, 233)");
  });
}

test("a picked theme wins over the system, is remembered and paints first", async ({ page, demo }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(`${demo.baseURL}/projects`);
  const theme = page.getByRole("radiogroup", { name: "Theme" });
  await theme.getByRole("radio", { name: "Dark" }).click();
  expect(await isDark(page)).toBe(true);
  await expect(page.locator('meta[name="theme-color"]').first()).toHaveAttribute("content", "#121126");

  await page.reload();
  await expect(page.getByRole("heading", { name: "Projects", level: 1 })).toBeVisible();
  // Dark before the first paint, although the system is light.
  expect(await page.evaluate(() => window.firstClass.includes("dark"))).toBe(true);
  await expect(theme.getByRole("radio", { name: "Dark" })).toHaveAttribute("aria-checked", "true");

  // Back to the system: a change of the system setting applies at once.
  await theme.getByRole("radio", { name: "Same as system" }).click();
  expect(await isDark(page)).toBe(false);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(() => isDark(page)).toBe(true);
  expect(await page.evaluate(() => localStorage.getItem("gespann-theme"))).toBe(null);
});

test("the rail switches the theme on a laptop", async ({ page, demo }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(`${demo.baseURL}/projects`);
  await page.getByRole("button", { name: /^Theme: Same as system/ }).click();
  expect(await isDark(page)).toBe(false);
  expect(await page.evaluate(() => localStorage.getItem("gespann-theme"))).toBe("light");
});

test("text does not move when the fonts arrive", async ({ page, demo }) => {
  await page.addInitScript(() => {
    window.shift = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.shift += entry.value;
    }).observe({ type: "layout-shift", buffered: true });
  });
  for (const path of ["/", "/projects", "/settings"]) {
    await page.goto(`${demo.baseURL}${path}`);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => document.fonts.check('16px "Archivo Variable"'))).toBe(true);
    expect(await page.evaluate(() => window.shift), `layout shift on ${path}`).toBeLessThan(0.01);
  }
});
