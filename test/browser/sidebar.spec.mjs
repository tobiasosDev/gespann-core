import { expect, test as base } from "@playwright/test";
import { blockedTitle, startDemoServer } from "./demo-server.mjs";

// One demo with the seeded project alone (a solo developer), one with 120 projects more (a team lead).
const EXTRA = 120;
const names = Array.from({ length: EXTRA }, (_, i) => `${i % 3 === 2 ? "labs" : "acme"}/service-${String(i + 1).padStart(2, "0")}`);
const test = base.extend({
  solo: [async ({}, use) => {
    const demo = await startDemoServer();
    try {
      await use(demo);
    } finally {
      await demo.close();
    }
  }, { scope: "worker" }],
  lead: [async ({}, use) => {
    const demo = await startDemoServer({ extraProjects: EXTRA });
    try {
      await use(demo);
    } finally {
      await demo.close();
    }
  }, { scope: "worker" }],
});

async function open(page, context, demo, path, width = 1280) {
  await page.setViewportSize({ width, height: 800 });
  await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
  await page.goto(demo.baseURL + path);
}

const aside = (page) => page.getByRole("complementary", { name: "Sidebar" });
const sidebar = (page) => aside(page).getByRole("navigation", { name: "Main" });

test("from 1024 px the sidebar shows names; below it a top bar opens a drawer", async ({ page, context, lead }) => {
  await open(page, context, lead, `/projects/${lead.projectId}/runs`, 1024);
  await expect(sidebar(page).getByRole("link", { name: "Weekly report" })).toBeVisible();
  expect(await aside(page).evaluate((a) => a.getBoundingClientRect().width)).toBe(248);
  await expect(page.getByRole("button", { name: "Open navigation" })).toBeHidden();

  await page.setViewportSize({ width: 1023, height: 800 });
  await expect(aside(page)).toBeHidden();
  await expect(page.getByRole("button", { name: "Open navigation" })).toBeVisible();
  const main = await page.locator("#main").evaluate((m) => m.getBoundingClientRect().left);
  expect(main).toBe(0);

  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole("button", { name: "Open navigation" }).click();
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await expect(drawer.getByRole("link", { name: "Runs", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(page.getByRole("button", { name: "Open navigation" })).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("the switcher by keyboard: shortcut, type-ahead, arrows, Enter; Escape returns focus", async ({ page, context, lead }) => {
  await open(page, context, lead, `/projects/${lead.projectId}/runs`);
  const settings = sidebar(page).getByRole("link", { name: "Settings" });
  await settings.focus();
  await page.keyboard.press("ControlOrMeta+k");
  const dialog = page.getByRole("dialog", { name: "Switch project" });
  const field = dialog.getByRole("combobox", { name: "Find a project" });
  await expect(field).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(settings).toBeFocused();

  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("service-1");
  await expect(dialog.getByRole("status")).toHaveText(`${names.filter((n) => n.includes("service-1")).length} projects match`);
  await expect(dialog.getByRole("option").first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowDown");
  const second = dialog.getByRole("option").nth(1);
  await expect(second).toHaveAttribute("aria-selected", "true");
  await expect(field).toHaveAttribute("aria-activedescendant", (await second.getAttribute("id")) ?? "");
  const name = (await second.textContent())?.trim() ?? "";
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(aside(page).getByRole("button", { name: /^Switch project/ })).toContainText(name.slice(name.indexOf("/") + 1));
  expect(new URL(page.url()).pathname).toMatch(/^\/projects\/\d+\/runs$/);

  // Two keystrokes back: the project visited last is the first row without a search.
  await page.keyboard.press("ControlOrMeta+k");
  await expect(dialog.getByRole("group", { name: "Recent" }).getByRole("option").first()).toContainText("gespann-demo");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/projects/${lead.projectId}/`));
});

test("the switcher by pointer, with a search that finds nothing", async ({ page, context, lead }) => {
  await open(page, context, lead, "/settings");
  await aside(page).getByRole("button", { name: "Find a project" }).click();
  const dialog = page.getByRole("dialog", { name: "Switch project" });
  await dialog.getByRole("combobox").fill("zzz");
  await expect(dialog.getByRole("status")).toHaveText("No project matches");
  await expect(dialog.getByRole("option")).toHaveCount(0);
  await dialog.getByRole("combobox").fill("labs/service-03");
  await dialog.getByRole("option", { name: /labs\/service-03$/ }).click();
  await expect(dialog).toBeHidden();
  await expect(aside(page).getByRole("button", { name: /^Switch project/ })).toContainText("service-03");

  // A click beside it closes it.
  await aside(page).getByRole("button", { name: /^Switch project/ }).click();
  await page.mouse.click(1200, 700);
  await expect(dialog).toBeHidden();
});

test("needs a look lists what the server says, opens the run, and is one tap away on a phone", async ({ page, context, lead }) => {
  await open(page, context, lead, "/projects");
  const api = await (await page.request.get(`${lead.baseURL}/api/attention`, { headers: { "x-gespann": "1" } })).json();
  // The seeded blocked PR and every fourth extra project's failed run.
  const total = 1 + EXTRA / 4;
  expect(api.total).toBe(total);
  const heading = sidebar(page).getByRole("heading", { name: /Needs a look/ });
  await expect(heading).toContainText(String(total));
  // The newest five first; the rest on request.
  await expect(sidebar(page).locator("section li")).toHaveCount(5);
  await sidebar(page).getByRole("button", { name: `Show ${total - 5} more` }).click();
  await expect(sidebar(page).locator("section li")).toHaveCount(total);
  const blocked = sidebar(page).getByRole("link", { name: new RegExp(`^Blocked: ${blockedTitle}`) });
  await blocked.click();
  await expect(page).toHaveURL(/\/runs\/\d+$/);
  await expect(blocked).toHaveAttribute("aria-current", "page");

  await page.setViewportSize({ width: 390, height: 800 });
  await page.getByRole("button", { name: `Needs a look: ${total}` }).click();
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await expect(drawer.getByRole("heading", { name: /Needs a look/ }).getByRole("button")).toBeFocused();
  await expect(drawer.locator("section li").first()).toBeInViewport();
});

test("one project: its pages and no switcher; nothing to switch to on the shortcut", async ({ page, context, solo }) => {
  await open(page, context, solo, `/projects/${solo.projectId}/runs`);
  await expect(sidebar(page).getByRole("link", { name: "Runs", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("button", { name: /Switch project|Find a project/ })).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("the switcher lists 121 projects at once without waiting, and every keystroke narrows them", async ({ page, context, lead }) => {
  await open(page, context, lead, `/projects/${lead.projectId}/runs`);
  await expect(sidebar(page).getByRole("link", { name: `All ${EXTRA + 1} projects` })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  const dialog = page.getByRole("dialog", { name: "Switch project" });
  await expect(dialog.getByRole("option")).toHaveCount(50);
  await expect(dialog).toContainText(`Showing 50 of ${EXTRA + 1}`);
  await page.keyboard.type("labs");
  await expect(dialog.getByRole("option")).toHaveCount(EXTRA / 3);
});

test("on a phone, Back closes the drawer and the switcher and stays on the page; Forward reopens nothing", async ({ page, context, lead }) => {
  await open(page, context, lead, "/projects", 390);
  const runs = `/projects/${lead.projectId}/runs`;
  await page.goto(lead.baseURL + runs);
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  const switcher = page.getByRole("dialog", { name: "Switch project" });

  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(drawer).toBeVisible();
  await page.goBack();
  await expect(drawer).toBeHidden();
  expect(new URL(page.url()).pathname).toBe(runs);
  await page.goForward();
  await expect(drawer).toBeHidden();
  expect(new URL(page.url()).pathname).toBe(runs);

  await page.getByRole("button", { name: /^Switch project/ }).click();
  await expect(switcher).toBeVisible();
  await page.goBack();
  await expect(switcher).toBeHidden();
  expect(new URL(page.url()).pathname).toBe(runs);

  // The switcher over the drawer: Back closes one layer at a time.
  await page.getByRole("button", { name: "Open navigation" }).click();
  await drawer.getByRole("button", { name: /^Switch project/ }).click();
  await expect(switcher).toBeVisible();
  await page.goBack();
  await expect(switcher).toBeHidden();
  await expect(drawer).toBeVisible();
  await page.goBack();
  await expect(drawer).toBeHidden();
  expect(new URL(page.url()).pathname).toBe(runs);

  // Closing by its own button leaves no entry behind: the next Back leaves the page.
  await page.getByRole("button", { name: "Open navigation" }).click();
  await drawer.getByRole("button", { name: "Close navigation" }).last().click();
  await expect(drawer).toBeHidden();
  await page.goBack();
  await expect(page).toHaveURL(`${lead.baseURL}/projects`);

  // A link in the drawer takes the drawer's entry over: Back goes to the page before, not to the drawer.
  await page.goto(lead.baseURL + runs);
  await page.getByRole("button", { name: "Open navigation" }).click();
  await drawer.getByRole("link", { name: "Weekly report" }).click();
  await expect(page).toHaveURL(/\/report/);
  await page.goBack();
  await expect(page).toHaveURL(lead.baseURL + runs);
  await expect(drawer).toBeHidden();

  // Deep links open as they are; a reload with an overlay open opens the page without it.
  await page.goto(`${lead.baseURL}/settings#mail`);
  await expect(page).toHaveURL(/\/settings#mail$/);
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.reload();
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL(/\/settings#mail$/);
});

test("from 1024 px the switcher and drawer add no history: Back leaves the page", async ({ page, context, lead }) => {
  await open(page, context, lead, "/projects");
  await page.goto(`${lead.baseURL}/projects/${lead.projectId}/runs`);
  await expect(aside(page).getByRole("button", { name: /^Switch project/ })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByRole("dialog", { name: "Switch project" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.goBack();
  await expect(page).toHaveURL(`${lead.baseURL}/projects`);
});

test("the switcher button grows with its two lines and is never cut off", async ({ page, context, lead }) => {
  for (const width of [768, 1024, 1280, 1920]) {
    await open(page, context, lead, `/projects/${lead.projectId}/runs`, width);
    if (width < 1024) await page.getByRole("button", { name: "Open navigation" }).click();
    const scope = width < 1024 ? page.getByRole("dialog", { name: "Navigation" }) : aside(page);
    const box = await scope.getByRole("button", { name: /^Switch project/ }).evaluate((b) => {
      const r = b.getBoundingClientRect();
      const lines = [...b.querySelectorAll("span span")].map((s) => s.getBoundingClientRect());
      return { height: r.height, clipped: b.scrollHeight > b.clientHeight, top: Math.min(...lines.map((l) => l.top)) - r.top, bottom: r.bottom - Math.max(...lines.map((l) => l.bottom)) };
    });
    expect(box.clipped, `${width}`).toBe(false);
    expect(box.height, `${width}`).toBeGreaterThanOrEqual(44);
    expect(box.top, `${width}: room above the first line`).toBeGreaterThanOrEqual(8);
    expect(box.bottom, `${width}: room below the second line`).toBeGreaterThanOrEqual(8);
  }
});

/** Visible controls in `scope` smaller than 44 × 44 px, counting the invisible hit area of `ui-hit`. */
const small = (scope) =>
  scope.evaluate((root) =>
    [...root.querySelectorAll("a[href], button, input, [role=option], [role=radio]")]
      .filter((el) => el.checkVisibility() && el.getBoundingClientRect().width)
      .map((el) => {
        const r = el.getBoundingClientRect();
        const hit = el.classList.contains("ui-hit") ? 44 : 0;
        return { name: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 30), w: Math.max(r.width, hit), h: Math.max(r.height, hit) };
      })
      .filter((t) => t.w < 44 || t.h < 44),
  );

test("below 1024 px every control in the top bar, the drawer and the switcher is 44 px or more", async ({ page, context, lead }) => {
  for (const width of [390, 768, 1023]) {
    await open(page, context, lead, `/projects/${lead.projectId}/runs`, width);
    expect(await small(page.locator("header").first()), `top bar at ${width}`).toEqual([]);
    await page.getByRole("button", { name: /^Needs a look/ }).click();
    const drawer = page.getByRole("dialog", { name: "Navigation" });
    await expect(drawer).toBeVisible();
    expect(await small(drawer), `drawer at ${width}`).toEqual([]);
    await drawer.getByRole("button", { name: /^Switch project/ }).click();
    const switcher = page.getByRole("dialog", { name: "Switch project" });
    await expect(switcher.getByRole("button", { name: "Close" })).toContainText("Close");
    expect(await small(switcher), `switcher at ${width}`).toEqual([]);
  }
});

test("a hidden tab does not poll what needs a look; showing it loads once at once", async ({ page, context, lead }) => {
  await page.clock.install();
  let calls = 0;
  page.on("request", (r) => new URL(r.url()).pathname === "/api/attention" && calls++);
  await open(page, context, lead, "/projects");
  await expect(sidebar(page).getByRole("heading", { name: /Needs a look/ })).toBeVisible();
  await page.clock.runFor(31_000);
  expect(calls, "it polls while visible").toBeGreaterThanOrEqual(2);
  const setVisible = (on) =>
    page.evaluate((on) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (on ? "visible" : "hidden") });
      Object.defineProperty(document, "hidden", { configurable: true, get: () => !on });
      document.dispatchEvent(new Event("visibilitychange"));
    }, on);
  await setVisible(false);
  await page.clock.runFor(1000);
  const before = calls;
  await page.clock.runFor(5 * 60_000);
  expect(calls, "no request in five hidden minutes").toBe(before);
  const visibleResponse = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/attention");
  await setVisible(true);
  await visibleResponse;
  await expect.poll(() => calls).toBe(before + 1);
  await page.clock.runFor(31_000);
  await expect.poll(() => calls, { message: "and polls again" }).toBeGreaterThan(before + 1);
});

// Screenshots for review: the lead's sidebar at each breakpoint (a drawer below 1024 px, names from 1024 px)
// and the switcher open, in both themes. Nothing may scroll sideways.
test("the lead's sidebar, drawer and switcher at every width and theme", async ({ page, context, lead }, info) => {
  for (const width of [375, 768, 1024, 1280, 1920]) {
    for (const theme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: theme });
      await open(page, context, lead, `/projects/${lead.projectId}/runs`, width);
      if (width < 1024) {
        await page.getByRole("button", { name: "Open navigation" }).click();
        await expect(page.getByRole("dialog", { name: "Navigation" })).toBeVisible();
      } else {
        await expect(sidebar(page).getByRole("link", { name: "Weekly report" })).toBeVisible();
      }
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: info.outputPath(`sidebar-lead-${width}-${theme}.png`), animations: "disabled" });
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      const scope = width < 1024 ? page.getByRole("dialog", { name: "Navigation" }) : aside(page);
      await scope.getByRole("button", { name: /^Switch project/ }).click();
      await expect(page.getByRole("dialog", { name: "Switch project" })).toBeVisible();
      await page.screenshot({ path: info.outputPath(`switcher-lead-${width}-${theme}.png`), animations: "disabled" });
    }
  }
});
