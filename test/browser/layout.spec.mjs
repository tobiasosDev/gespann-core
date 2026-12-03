import { expect, test as base } from "@playwright/test";
import axe from "axe-core";
import allowlist from "./allowlist.json" with { type: "json" };
import { mergedDay, releaseTitle, releaseToken, runTitle, startDemoServer } from "./demo-server.mjs";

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

const widths = [375, 768, 1280, 1920];
const themes = ["light", "dark"];
const screens = [
  { name: "sign-in", path: () => "/", ready: "Acceptance tests for every pull request", public: true },
  { name: "projects", path: () => "/projects", ready: /^acceptance-fixture\/gespann-demo /, role: "link" },
  { name: "new-project", path: () => "/projects/new", ready: "Add", role: "button" },
  { name: "project", path: ({ projectId }) => `/projects/${projectId}/setup`, ready: "acceptance-fixture/gespann-demo" },
  { name: "project-runs", path: ({ projectId }) => `/projects/${projectId}/runs`, ready: new RegExp(runTitle), role: "link" },
  { name: "run", path: ({ runId }) => `/runs/${runId}`, ready: `#41 ${runTitle}` },
  { name: "settings", path: () => "/settings", ready: "Agent" },
  { name: "sandboxes", path: () => "/settings#sandboxes", ready: "Sandboxes" },
  { name: "releases", path: ({ projectId }) => `/projects/${projectId}/releases`, ready: /^What.s new in gespann-demo /, role: "link" },
  { name: "release", path: ({ releaseId }) => `/releases/${releaseId}`, ready: "Title", role: "textbox" },
  { name: "report", path: ({ projectId }) => `/projects/${projectId}/report?week=${mergedDay}`, ready: "Weekly report" },
  { name: "mail", path: () => "/settings#mail", ready: "Mail" },
  { name: "public-notes", path: () => `/notes/${releaseToken}`, ready: releaseTitle, public: true },
];

for (const screen of screens) {
  for (const width of widths) {
    for (const theme of themes) {
      test(`${screen.name} ${width} ${theme}`, async ({ page, context, demo }, info) => {
        const failures = [];
        const record = (rule, target) => failures.push({ rule, target });
        page.on("pageerror", (error) => record("page-error", error.message));
        page.on("console", (message) => {
          if (message.type() === "error") record("console-error", `${message.location().url} ${message.text()}`.trim().replaceAll(demo.baseURL, "<loopback>"));
        });
        await context.route("**/*", (route) => {
          if (new URL(route.request().url()).origin === demo.baseURL) return route.continue();
          record("external-request", route.request().url());
          return route.abort();
        });
        await page.setViewportSize({ width, height: width === 375 ? 812 : width === 768 ? 1024 : 1080 });
        await page.clock.setFixedTime(new Date("2026-11-23T12:00:00Z"));
        await page.emulateMedia({ colorScheme: theme });
        if (!screen.public) await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
        const response = await page.goto(demo.baseURL + screen.path(demo));
        expect(response.ok()).toBe(true);
        // The React bundle defaults to the dark class. Test its light CSS by removing that class.
        if (screen.name !== "public-notes") {
          await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark");
        }
        try {
          const ready = page.getByRole(screen.role ?? "heading", { name: screen.ready, exact: true });
          await expect(ready.first()).toBeVisible();
          await page.waitForLoadState("networkidle");
          await page.evaluate(() => document.fonts.ready);
        } finally {
          await page.screenshot({ path: info.outputPath(`${screen.name}-${width}-${theme}.png`), fullPage: true, animations: "disabled" });
        }

        const layout = await page.evaluate(() => {
          const viewport = document.documentElement.clientWidth;
          const identify = (element) => {
            const parents = [];
            for (let node = element; node && node !== document.body; node = node.parentElement) {
              const id = node.id ? `#${node.id}` : "";
              const name = node.getAttribute("aria-label") || node.getAttribute("name") || node.getAttribute("href")?.replace(location.origin, "") || "";
              // Include a sibling index to distinguish otherwise identical controls.
              const index = node.parentElement ? [...node.parentElement.children].indexOf(node) + 1 : 1;
              parents.unshift(`${node.localName}${id}${name ? `[${name}]` : ""}:nth-child(${index})`);
            }
            return parents.join(" > ");
          };
          window.identifyForLayoutTest = identify;
          const overflow = [...document.body.querySelectorAll("*")].filter((element) => {
            if (!element.checkVisibility({ visibilityProperty: true }) || element.ownerSVGElement) return false;
            const { width, height, left, right } = element.getBoundingClientRect();
            if (!width || !height || (left >= -1 && right <= viewport + 1)) return false;
            // A locally scrollable or clipped container can keep its contents within the viewport.
            for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
              const bounds = parent.getBoundingClientRect();
              if (bounds.left >= -1 && bounds.right <= viewport + 1 && getComputedStyle(parent).overflowX !== "visible") return false;
            }
            return true;
          }).map(identify);
          return { scrollbar: document.documentElement.scrollWidth > viewport, overflow };
        });
        if (layout.scrollbar) record("horizontal-scrollbar", "document");
        for (const target of layout.overflow) record("viewport-overflow", target);

        await page.evaluate(axe.source);
        const { violations } = await page.evaluate(() => window.axe.run());
        for (const violation of violations) {
          for (const node of violation.nodes) {
            if (["serious", "critical"].includes(node.impact ?? violation.impact)) record(`axe/${violation.id}`, node.target.join(" > "));
          }
        }

        for (const target of await unreachableByTab(page)) record("keyboard-unreachable", target);
        const known = allowlist.filter((entry) => entry.page === screen.name && entry.width === width && entry.theme === theme);
        const unexpected = failures.filter(({ rule, target }) => {
          const index = known.findIndex((entry) => entry.rule === rule && entry.target === target);
          if (index < 0) return true;
          known.splice(index, 1);
          return false;
        });
        if (failures.length) {
          await info.attach("findings", {
            body: JSON.stringify(failures.map((failure) => ({ page: screen.name, width, theme, ...failure })), null, 2),
            contentType: "application/json",
          });
        }
        expect(unexpected, "New browser regressions").toEqual([]);
      });
    }
  }
}

async function unreachableByTab(page) {
  const candidates = await page.evaluate(() => {
    const selector = "a[href], area[href], button, input, select, textarea, summary, iframe, audio[controls], video[controls], [tabindex], [contenteditable]:not([contenteditable=false]), [role=button], [role=link], [role=checkbox], [role=switch], [role=radio], [role=tab], [role=combobox]";
    const elements = [...document.querySelectorAll(selector)].filter((element) =>
      !element.matches(":disabled,[type=hidden]") &&
      !element.closest("[inert],[aria-disabled=true]") &&
      element.checkVisibility({ visibilityProperty: true }) &&
      (element.matches("area") || element.getClientRects().length > 0),
    );
    // Native radio groups use arrow keys within a single stop in the tab order.
    const groupOf = (element) => element.matches("input[type=radio]") && element.name
      ? elements.filter((radio) => radio.matches("input[type=radio]") && radio.name === element.name && radio.form === element.form)
      : [element];
    return [...new Set(elements.map((element) => groupOf(element).map(window.identifyForLayoutTest).join(" | ")))];
  });
  const remaining = new Set(candidates);
  // Tab from the start of the document and stop when the browser leaves it.
  for (let i = 0; i < candidates.length * 3 + 12 && remaining.size > 0; i++) {
    await page.keyboard.press("Tab");
    const active = await page.evaluate(() =>
      document.activeElement === document.body ? null : window.identifyForLayoutTest(document.activeElement));
    if (!active) break;
    for (const candidate of remaining) {
      if (candidate.split(" | ").includes(active)) remaining.delete(candidate);
    }
  }
  return [...remaining];
}
