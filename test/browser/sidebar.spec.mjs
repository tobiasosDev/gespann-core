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
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "Switch project" });
  const field = dialog.getByRole("combobox", { name: "Find a project" });
  await expect(field).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(settings).toBeFocused();

  await page.keyboard.press("Control+k");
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
  await page.keyboard.press("Control+k");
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
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("the switcher lists 121 projects at once without waiting, and every keystroke narrows them", async ({ page, context, lead }) => {
  await open(page, context, lead, `/projects/${lead.projectId}/runs`);
  await expect(sidebar(page).getByRole("link", { name: `All ${EXTRA + 1} projects` })).toBeVisible();
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "Switch project" });
  await expect(dialog.getByRole("option")).toHaveCount(50);
  await expect(dialog).toContainText(`Showing 50 of ${EXTRA + 1}`);
  await page.keyboard.type("labs");
  await expect(dialog.getByRole("option")).toHaveCount(EXTRA / 3);
});
