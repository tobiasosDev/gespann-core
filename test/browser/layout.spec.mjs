import { readFileSync } from "node:fs";
import { expect, test as base } from "@playwright/test";
import axe from "axe-core";
import { parseAllowlist } from "./allowlist.mjs";
import { blockedTitle, bugTitle, mergedDay, releaseTitle, releaseToken, runTitle, startDemoServer } from "./demo-server.mjs";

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

test("repository reader cannot add a project", async ({ page, context }, info) => {
  const demo = await startDemoServer({ role: "read" });
  try {
    await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
    await page.goto(demo.baseURL + "/projects/new");
    // A fact in readable text, not a disabled button.
    const denied = page.getByText("Admin access required", { exact: true }).first();
    await expect(denied).toBeVisible();
    await expect(page.getByRole("button", { name: "Admin access required" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Add", exact: true })).toHaveCount(0);
    // The longer label wraps below the repository name on a phone: no width scrolls sideways, in either theme.
    for (const width of [375, 768, 1280, 1920]) {
      for (const theme of ["light", "dark"]) {
        await page.setViewportSize({ width, height: width === 375 ? 812 : width === 768 ? 1024 : 1080 });
        await page.emulateMedia({ colorScheme: theme });
        await expect(denied).toBeVisible();
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: info.outputPath(`new-project-reader-${width}-${theme}.png`), fullPage: true, animations: "disabled" });
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      }
    }
  } finally {
    await demo.close();
  }
});

test("adding a repository asks for web or iOS first, and only where Macs exist", async ({ page, context }, info) => {
  const demo = await startDemoServer();
  try {
    await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
    const sent = [];
    await page.route("**/api/projects", (route) => {
      if (route.request().method() !== "POST") return route.continue();
      sent.push(route.request().postDataJSON());
      return route.fulfill({ status: 409, json: { error: "this gespann has no Macs right now, so it cannot test iOS apps" } });
    });
    const macs = (on) => page.route("**/api/repos", async (route) => {
      const response = await route.fetch();
      return route.fulfill({ response, json: { ...(await response.json()), macos_available: on } });
    });
    await macs(true);
    await page.goto(demo.baseURL + "/projects/new");
    const row = page.getByRole("listitem").filter({ hasText: "acceptance-fixture/extra-demo" });
    const add = row.getByRole("button", { name: "Add", exact: true });
    await add.focus();
    await page.keyboard.press("Enter");
    const start = row.getByRole("button", { name: "Add and start setup" });
    await expect(start).toBeDisabled();
    await expect(row.getByRole("button", { name: "Cancel" })).toBeFocused();
    await row.getByText("iOS app", { exact: true }).click();
    await expect(row.getByRole("radio", { name: /^iOS app/ })).toBeChecked();
    for (const width of [375, 1280]) {
      for (const theme of ["light", "dark"]) {
        await page.setViewportSize({ width, height: width === 375 ? 812 : 1080 });
        await page.emulateMedia({ colorScheme: theme });
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: info.outputPath(`new-project-platform-${width}-${theme}.png`), animations: "disabled" });
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      }
    }
    expect(sent).toEqual([]);
    await start.click();
    await expect(row.getByText(/no Macs right now/)).toBeVisible();
    expect(sent.map((s) => s.platform)).toEqual(["macos"]);
    // Cancel forgets the answer and the error.
    await row.getByRole("button", { name: "Cancel" }).click();
    await add.click();
    await expect(start).toBeDisabled();
    await expect(row.getByText(/no Macs right now/)).toHaveCount(0);

    await page.unroute("**/api/repos");
    await macs(false);
    await page.reload();
    await add.click();
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1].platform).toBe("linux");
  } finally {
    await demo.close();
  }
});

test("a link to Setup's environment lands there once and then leaves the scroll to the user", async ({ page, context, demo }) => {
  await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`${demo.baseURL}/projects/${demo.projectId}/setup#environment`);
  const environment = page.locator("#environment");
  await expect(environment).toBeVisible();
  await expect.poll(() => environment.evaluate((el) => Math.round(el.getBoundingClientRect().top))).toBeLessThan(100);
  // The user scrolls on, then the page renders again (as on every poll and action) without moving the address.
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const top = () => environment.evaluate((el) => el.getBoundingClientRect().top);
  expect(await top()).toBeLessThan(0);
  await page.getByRole("button", { name: "Edit", exact: true }).first().evaluate((button) => button.click());
  await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeAttached();
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(await top()).toBeLessThan(0);
});

test("release titles wrap on a phone and stay on one line with their date on a laptop", async ({ page, context, demo }) => {
  await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
  await page.goto(`${demo.baseURL}/projects/${demo.projectId}/releases`);
  const link = page.getByRole("link", { name: /^What.s new in gespann-demo / }).first();
  const title = link.locator("span").first();
  const date = link.locator("span").nth(1);
  for (const width of [375, 1280]) {
    await page.setViewportSize({ width, height: width === 375 ? 812 : 1080 });
    await expect(link).toBeVisible();
    // The whole name shows: nothing cut off.
    expect(await title.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await expect(title).toHaveText(/^What.s new in gespann-demo/);
    const [t, d] = [await title.boundingBox(), await date.boundingBox()];
    if (width === 375) expect(d.y).toBeGreaterThanOrEqual(t.y + t.height - 1);
    else expect(Math.abs(d.y + d.height / 2 - (t.y + t.height / 2))).toBeLessThan(4);
  }
});

test("the webhook part of Setup reads its last delivery from the server and never shows its address or secret", async ({ page, context, demo }) => {
  await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
  await page.goto(`${demo.baseURL}/projects/${demo.projectId}/setup#webhook`);
  const part = page.locator("#webhook");
  await expect(part.getByText("https://hooks.example.com/…", { exact: true })).toBeVisible();
  const delivered = part.getByText(/^Last delivery .*: delivered, the receiver answered 204\.$/);
  await expect(delivered).toBeVisible();
  await expect(part.getByRole("button", { name: "Failed", pressed: true })).toBeVisible();
  await expect(part.getByRole("button", { name: "Passed", pressed: false })).toBeVisible();
  // Neither the URL's path nor the secret reaches the page.
  expect(await page.content()).not.toMatch(/browser-fixture|whsec_/);
  // "Send test" answers with its result, but the card shows what the reload says: the server's last delivery.
  await page.route("**/webhook/test", (route) => route.fulfill({ json: { result: { at: new Date().toISOString(), event: "webhook.test", status: 500, ok: false, attempts: 1, error: "the receiver answered 500" } } }));
  await part.getByRole("button", { name: "Send test" }).click();
  await expect(part.getByRole("button", { name: "Send test" })).toBeEnabled();
  await expect(delivered).toBeVisible();
  await expect(part.getByText(/^Test /)).toHaveCount(0);
});

const widths = [375, 768, 1280, 1920];
const themes = ["light", "dark"];
const screens = [
  { name: "sign-in", path: () => "/", ready: "Sign in", public: true },
  { name: "projects", path: () => "/projects", ready: /^acceptance-fixture\/gespann-demo /, role: "link" },
  { name: "first-run", path: () => "/projects", ready: "Get your first verdict", session: "newcomerSession" },
  { name: "new-project", path: () => "/projects/new", ready: "Add", role: "button" },
  // Opens the Webhook part too, so its layout and contrast are checked with the rest of Setup.
  { name: "project", path: ({ projectId }) => `/projects/${projectId}/setup#webhook`, ready: "acceptance-fixture/gespann-demo" },
  { name: "project-runs", path: ({ projectId }) => `/projects/${projectId}/runs`, ready: new RegExp(runTitle), role: "link" },
  { name: "run", path: ({ runId }) => `/runs/${runId}`, ready: "Visitors now see a welcome heading" },
  { name: "settings", path: () => "/settings", ready: "Agent" },
  { name: "agent-access", path: () => "/settings#access", ready: "Agent access" },
  { name: "sandboxes", path: () => "/settings#sandboxes", ready: "Sandboxes" },
  { name: "releases", path: ({ projectId }) => `/projects/${projectId}/releases`, ready: /^What.s new in gespann-demo /, role: "link" },
  { name: "release", path: ({ releaseId }) => `/releases/${releaseId}`, ready: "Title", role: "textbox" },
  { name: "overview", path: () => "/overview", ready: "Overview" },
  { name: "report", path: ({ projectId }) => `/projects/${projectId}/report?week=${mergedDay}`, ready: "Weekly report" },
  { name: "mail", path: () => "/settings#mail", ready: "Mail" },
  { name: "public-notes", path: () => `/notes/${releaseToken}`, ready: releaseTitle, public: true, server: true },
  // The agent sign-in after Cancel: a page the server renders itself, reached by a form post.
  { name: "agent-cancelled", open: cancelAgentSignIn, ready: "Cancelled", server: true },
];

/** Registers an MCP client, opens its consent page and presses Cancel, as an agent's user would. */
async function cancelAgentSignIn(page, demo) {
  const redirect = "http://localhost:50000/callback";
  const registered = await page.request.post(`${demo.baseURL}/oauth/register`, { data: { client_name: "Claude Code", redirect_uris: [redirect], token_endpoint_auth_method: "none", scope: "read" } });
  expect(registered.status()).toBe(201);
  const { client_id } = await registered.json();
  // The consent page shows the user's GitHub avatar; the suite allows no request off the instance.
  await page.route("https://avatars.githubusercontent.com/**", (route) => route.fulfill({ status: 204 }));
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: redirect, code_challenge: "c".repeat(43), code_challenge_method: "S256", state: "st8", resource: `${demo.baseURL}/mcp`, scope: "read" });
  expect((await page.goto(`${demo.baseURL}/oauth/authorize?${q}`)).ok()).toBe(true);
  const [response] = await Promise.all([page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/oauth/authorize")), page.getByRole("button", { name: "Cancel" }).click()]);
  await page.waitForLoadState();
  return response;
}

const { entries: allowlist, marker } = parseAllowlist(readFileSync(new URL("allowlist.tsv", import.meta.url), "utf8"));
const cases = new Set(screens.flatMap(({ name }) => widths.flatMap((width) => themes.map((theme) => `${name}\t${width}\t${theme}`))));
for (const [index, entry] of allowlist.entries()) {
  const line = index + (marker ? 2 : 1);
  const [page, width, theme, rule, target, ...extra] = entry.split("\t");
  if (!cases.has(`${page}\t${width}\t${theme}`) || !rule?.startsWith("axe/") || !target || extra.length) {
    throw new Error(`Invalid browser exemption at allowlist.tsv:${line}: ${entry}`);
  }
  if (index > 0 && allowlist[index - 1] >= entry) {
    throw new Error(`Sort the browser exemptions and remove duplicates at allowlist.tsv:${line}`);
  }
}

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
        if (!screen.public) await context.addCookies([{ name: "gs", value: demo[screen.session ?? "session"], url: demo.baseURL }]);
        const response = screen.open ? await screen.open(page, demo) : await page.goto(demo.baseURL + screen.path(demo));
        expect(response.ok()).toBe(true);
        // The app follows the system theme (web/public/theme.js); emulateMedia above is the system.
        if (!screen.server) expect(await page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(theme === "dark");
        try {
          const ready = page.getByRole(screen.role ?? "heading", { name: screen.ready, exact: true });
          await expect(ready.first()).toBeVisible();
          if (screen.name === "run") {
            const timeline = page.locator("summary").filter({ hasText: "Run timeline" });
            await expect(timeline).toContainText("Longest: Test the change");
            // Opened by script, not by a click: the keyboard check below starts where the focus is.
            await page.locator("summary").filter({ hasText: "Run details" }).evaluate((summary) => { summary.closest("details").open = true; });
            await timeline.evaluate((summary) => { summary.closest("details").open = true; });
            await expect(page.getByText("Test the change", { exact: true })).toBeVisible();
          }
          if (screen.name === "overview") {
            await expect(page.getByRole("link", { name: new RegExp(bugTitle) })).toBeVisible();
            await expect(page.getByRole("heading", { name: "By project" })).toBeVisible();
          }
          if (screen.name === "report") {
            await expect(page.getByText("Most time spent: Test the change (1m 0s)")).toBeVisible();
          }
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
        // Customer media show their own colours in both themes: no opacity, filter or blend on them or around them.
        const dimmed = await page.evaluate(() => [...document.querySelectorAll("main img, main video")]
          .filter((media) => media.checkVisibility({ visibilityProperty: true }))
          .filter((media) => {
            for (let node = media; node && node !== document.documentElement; node = node.parentElement) {
              const style = getComputedStyle(node);
              if (Number(style.opacity) < 1 || style.filter !== "none" || style.mixBlendMode !== "normal") return true;
            }
            return false;
          }).map(window.identifyForLayoutTest));
        for (const target of dimmed) record("media-dimmed", target);
        if (layout.scrollbar) record("horizontal-scrollbar", "document");
        for (const target of layout.overflow) record("viewport-overflow", target);

        await page.evaluate(axe.source);
        const axeFailures = await page.evaluate(findAxeFailures);
        failures.push(...axeFailures);

        for (const target of await unreachableByTab(page)) record("keyboard-unreachable", target);
        if (screen.name === "run") {
          await test.step("Load a frame of the recording", async () => {
            // What the PR is about comes first, then its video.
            await expect(page.locator("#main h2").first()).toHaveText("Visitors now see a welcome heading");
            await expect(page.getByRole("button", { name: "Watch the test" })).toBeVisible();
            const player = page.locator("main video");
            await expect(player).toBeVisible();
            await expect.poll(() => player.evaluate((video) => ({
              error: video.error?.message ?? null,
              decoded: video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA,
              width: video.videoWidth,
              height: video.videoHeight,
              duration: video.duration,
            })), { message: "The recording should load the seeded video" }).toEqual({
              error: null, decoded: true, width: 96, height: 54, duration: 2,
            });
            const bounds = await player.boundingBox();
            expect(bounds.x).toBeGreaterThanOrEqual(0);
            expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
            await page.screenshot({ path: info.outputPath(`run-video-${width}-${theme}.png`), fullPage: true, animations: "disabled" });
          });
        }
        if (screen.name === "project-runs") {
          // The blocked run's badge: warn text on its soft fill, the pair axe checked above.
          await expect(page.getByRole("link", { name: new RegExp(blockedTitle) }).first()).toBeVisible();
          await expect(page.getByText("Blocked", { exact: true }).filter({ visible: true }).first()).toBeVisible();
        }
        const scope = `${screen.name}\t${width}\t${theme}\t`;
        const unused = new Set(allowlist.filter((entry) => entry.startsWith(scope)));
        const unexpected = failures.filter(({ rule, target, allowlistable }) =>
          !allowlistable || !unused.delete(`${scope}${rule}\t${target}`));
        if (failures.length) {
          await info.attach("findings", {
            body: JSON.stringify(failures.map((failure) => ({ page: screen.name, width, theme, ...failure })), null, 2),
            contentType: "application/json",
          });
        }
        expect.soft(unexpected, "New browser regressions").toEqual([]);
        expect([...unused], "Remove these unused exemptions from test/browser/allowlist.tsv").toEqual([]);
      });
    }
  }
}

async function findAxeFailures() {
  const { violations } = await window.axe.run({ elementRef: true });
  const describe = (element) => {
    const label = element.id ? `#${element.id}` :
      element.getAttribute("aria-label") || element.getAttribute("name") ||
      element.getAttribute("href")?.replace(location.origin, "") ||
      element.textContent.replace(/\s+/g, " ").trim();
    return label ? `${element.localName} ${JSON.stringify(label)}` : element.localName;
  };

  // Use the actual axe node. Qualify duplicate labels with their semantic
  // ancestors until this path identifies one element in the whole document.
  const identify = (element) => {
    if (!element || !document.contains(element)) return null;
    let candidates = [...document.getElementsByTagName(element.localName)];
    const path = [];
    let hasLabel = false;
    for (let node = element; node && node !== document.body; node = node.parentElement) {
      const part = describe(node);
      path.unshift(part);
      hasLabel ||= part !== node.localName;
      candidates = candidates.filter((candidate) => describe(candidate) === part);
      if (candidates.length === 1 && hasLabel) return path.join(" > ");
      candidates = candidates.map((candidate) => candidate.parentElement).filter(Boolean);
    }
    return null;
  };

  return violations.flatMap(({ id, impact, nodes }) => nodes
    .filter((node) => ["serious", "critical"].includes(node.impact ?? impact))
    .map((node) => {
      const identity = identify(node.element);
      return { rule: `axe/${id}`, target: identity ?? node.target.join(" > "), allowlistable: identity !== null };
    }));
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
    // Radio groups, native or ARIA (Segmented), use arrow keys within a single stop in the tab order.
    const groupOf = (element) => {
      if (element.matches("input[type=radio]") && element.name) {
        return elements.filter((radio) => radio.matches("input[type=radio]") && radio.name === element.name && radio.form === element.form);
      }
      const group = element.matches("[role=radio]") && element.closest("[role=radiogroup]");
      return group ? elements.filter((radio) => radio.matches("[role=radio]") && radio.closest("[role=radiogroup]") === group) : [element];
    };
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

test("a project manager can opt into confirmed failures and return to the label rule", async ({ page, context }) => {
  const demo = await startDemoServer();
  try {
    await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
    await page.goto(`${demo.baseURL}/projects/${demo.projectId}/setup`);
    const gate = page.getByRole("switch", { name: "Merge gate" });
    const confirmed = page.getByRole("switch", { name: "Hold only confirmed failures" });
    await expect(confirmed).toHaveCount(0);
    await gate.click();
    await confirmed.click();
    await expect(confirmed).toBeChecked();
    await page.reload();
    await expect(confirmed).toBeChecked();
    await confirmed.click();
    await expect(confirmed).not.toBeChecked();
    await expect(gate).toBeChecked();
    await gate.click();
    await expect(confirmed).toHaveCount(0);
  } finally {
    await demo.close();
  }
});
