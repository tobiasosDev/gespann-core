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
  // A few projects more, so the sidebar lists them and marks the current one.
  team: [async ({}, use) => {
    const demo = await startDemoServer({ extraProjects: 4 });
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
  // Each theme-color meta holds its own media query's colour again, so the browser picks by the system.
  const metas = () => page.locator('meta[name="theme-color"]').evaluateAll((all) => all.map((m) => `${m.media} ${m.content}`));
  expect(await metas()).toEqual(["(prefers-color-scheme: light) #eeefe9", "(prefers-color-scheme: dark) #121126"]);
  // Also after a reload with a picked theme, when theme.js wrote the metas before the app loaded.
  await theme.getByRole("radio", { name: "Light" }).click();
  await page.reload();
  await theme.getByRole("radio", { name: "Same as system" }).click();
  expect(await metas()).toEqual(["(prefers-color-scheme: light) #eeefe9", "(prefers-color-scheme: dark) #121126"]);
});

test("the theme switch keeps its place at the sidebar's foot on a 1024 px laptop and in the phone's drawer", async ({ page, demo }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(`${demo.baseURL}/projects`);
  await page.getByRole("complementary", { name: "Sidebar" }).getByRole("radiogroup", { name: "Theme" }).getByRole("radio", { name: "Light" }).click();
  expect(await isDark(page)).toBe(false);
  expect(await page.evaluate(() => localStorage.getItem("gespann-theme"))).toBe("light");

  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("dialog", { name: "Navigation" }).getByRole("radio", { name: "Dark" }).click();
  expect(await isDark(page)).toBe(true);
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

// Where you are must read at a glance and not by colour alone: the open page carries a bar, the current
// project's row a ring, the selected theme a ring, each at 3:1 or more against what it sits on.
async function cues(page) {
  return page.evaluate(() => {
    const rgba = (c) => { const [r, g, b, a = 1] = c.match(/[\d.]+/g).map(Number); return [r, g, b, a]; };
    // A see-through fill (the night's accent) is measured as it shows over what lies under it.
    const over = (top, under) => { const [r, g, b, a] = rgba(top); const u = rgba(under); return `rgb(${[r, g, b].map((v, i) => v * a + u[i] * (1 - a)).join(",")})`; };
    const lum = (c) => rgba(c).slice(0, 3).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return Math.round(((x + 0.05) / (y + 0.05)) * 100) / 100; };
    // The visible colour in a box-shadow list (Tailwind puts transparent placeholders first).
    const shadow = (el) => (getComputedStyle(el).boxShadow.match(/rgba?\([^)]*\)/g) ?? []).find((c) => rgba(c)[3] > 0);
    const visible = (el) => el && el.checkVisibility();
    const night = [...document.querySelectorAll("aside.night")].find(visible);
    const ground = getComputedStyle(night).backgroundColor;
    const fill = (el) => over(getComputedStyle(el).backgroundColor, ground);
    const page = [...night.querySelectorAll('[aria-current="page"]')].find(visible);
    const bar = getComputedStyle(page, "::before");
    const out = { barOnFill: ratio(bar.backgroundColor, fill(page)), barOnNight: ratio(bar.backgroundColor, ground), barWidth: bar.width };
    const project = night.querySelector('button.ui-selected[aria-expanded]');
    if (visible(project)) out.ringOnNight = ratio(shadow(project), ground);
    const radio = night.querySelector('[role="radio"][aria-checked="true"]');
    if (visible(radio)) out.selectedRing = ratio(shadow(radio), fill(radio));
    return out;
  });
}

for (const scheme of ["light", "dark"]) {
  test(`the open page, project and theme read at 3:1 or more in a ${scheme} theme`, async ({ page, context, team }) => {
    await context.addCookies([{ name: "gs", value: team.session, url: team.baseURL }]);
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [1600, 1280, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`${team.baseURL}/projects/${team.projectId}/runs`);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      const c = await cues(page);
      expect(c.barWidth, `${width} bar`).toBe("3px");
      expect(c.barOnFill, `${width} bar on the row`).toBeGreaterThanOrEqual(3);
      expect(c.barOnNight, `${width} bar on the night`).toBeGreaterThanOrEqual(3);
      expect(c.selectedRing, `${width} selected theme`).toBeGreaterThanOrEqual(3);
      expect(c.ringOnNight, `${width} current project`).toBeGreaterThanOrEqual(3);
      test.info().annotations.push({ type: `${scheme} ${width}`, description: JSON.stringify(c) });
    }
  });
}
