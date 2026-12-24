// The top of a finished run: what the PR is about, its video, and a line per change that plays from its moment.
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync } from "node:fs";
import { expect, test as base } from "@playwright/test";
import axe from "axe-core";
import { startDemoServer } from "./demo-server.mjs";

const at = "2026-11-23T11:00:00.000Z";
const later = "2026-11-23T11:05:00.000Z";

async function seed({ db, projectId, fixtureDir, proofDir }) {
  const insert = (pr, outcome, verdict, files, chapters, more = {}) => {
    const row = {
      project_id: projectId, pr, title: `feat(shop): PR ${pr}`, head: "c".repeat(40), base: "a".repeat(40), base_ref: "main", status: "done", outcome, token: randomUUID().replaceAll("-", ""),
      files: JSON.stringify(files), verdict: JSON.stringify({ verdict: { verdict: outcome, summary: "The tester's own summary.", proof: [], ...verdict }, outcome, problems: [] }),
      ...(chapters ? { progress: JSON.stringify({ at: {}, attempt: 1, checks: [], now: [], chapters }) } : {}), created: at, started: at, finished: later, ...more,
    };
    const keys = Object.keys(row);
    const id = Number(db.sql.prepare(`insert into runs (${keys.join(",")}) values (${keys.map(() => "?").join(",")})`).run(...keys.map((k) => row[k])).lastInsertRowid);
    mkdirSync(proofDir(id), { recursive: true });
    // Two seconds of WebM under the names the worker gives its videos: Playwright's Chromium has no H.264.
    for (const f of files.filter((x) => x !== "gone.mp4")) copyFileSync(f.endsWith(".mp4") ? new URL("recording.webm", import.meta.url) : new URL("reference-target.png", fixtureDir), `${proofDir(id)}/${f}`);
    return id;
  };
  const checks = [
    { id: "field", expect: "The cart shows the coupon field.", observed: "It does.", result: "pass", focus: true, proof: ["field.png"], area: [20, 20, 300, 100] },
    { id: "total", expect: "The total falls by 10 %.", observed: "It stays the same.", result: "fail", focus: true, proof: ["total.png"] },
    { id: "smoke", expect: "Checkout still opens.", observed: "It does.", result: "pass", proof: ["field.png"] },
  ];
  const passed = checks.map((c) => ({ ...c, result: "pass", observed: "It does." }));
  const changes = [
    { title: "The cart takes a coupon", detail: "A field under the items.", checks: ["field"] },
    { title: "The total ignores the coupon", detail: "It stays at 40.00.", checks: ["total"] },
    { title: "Coupons expire" },
  ];
  const chapters = [{ id: "field", expect: "x", ms: 400 }, { id: "total", expect: "y", ms: 1200 }];
  const story = { headline: "Shoppers can pay less with a coupon", lead: "The field is there, but the price does not change.", changes };
  return {
    fail: insert(601, "FAIL", { ...story, checks }, ["change.mp4", "recording.mp4", "field.png", "total.png"], chapters),
    pass: insert(602, "PASS", { ...story, lead: "Before, there was no way to enter one.", changes: [changes[0], { title: "The total falls", checks: ["total"] }], checks: passed }, ["change.mp4", "field.png", "total.png"], chapters),
    noVideo: insert(603, "FAIL", { ...story, checks }, ["field.png", "total.png"]),
    // The PR changed its target branch since: the result is no longer one.
    obsolete: insert(605, "PASS", { ...story, changes: [changes[0]], checks: passed }, ["change.mp4", "field.png", "total.png"], chapters, { obsolete: 1 }),
    skip: insert(606, "SKIP", { headline: "Backups are kept for 30 days", summary: "Only the backup job changes; its unit tests cover the rule.", checks: [] }, []),
    noFile: insert(607, "PASS", { ...story, changes: [changes[0]], checks: passed }, ["gone.mp4", "field.png", "total.png"]),
    sameMoment: insert(608, "PASS", { ...story, changes: [changes[0], { title: "The total falls", checks: ["total"] }], checks: passed }, ["change.mp4", "field.png", "total.png"], chapters.map((c) => ({ ...c, ms: 800 }))),
    // A run from before testers wrote any of this.
    old: insert(604, "PASS", { changes: ["The cart takes a coupon."], checks: passed.map(({ area: _, ...c }) => c) }, ["change.mp4", "field.png", "total.png"]),
  };
}

const test = base.extend({
  demo: [async ({}, use) => {
    const demo = await startDemoServer({ seed });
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
const time = (page) => page.locator("main video").evaluate((v) => v.currentTime);
const loaded = (page) => expect.poll(() => page.locator("main video").evaluate((v) => v.duration)).toBe(2);
const rows = (page) => page.getByRole("list", { name: "What changed" }).getByRole("listitem");

test("a passed run says what the PR is about on the first screen; the checks stay folded", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.pass);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Passed");
  await expect(page.locator("section[data-form]")).toContainText("Everything the tester checked works.");
  await expect(page.locator("#main h2").first()).toHaveText("Shoppers can pay less with a coupon");
  await expect(page.getByText("Before, there was no way to enter one.")).toBeVisible();
  await expect(page.getByText("#602 feat(shop): PR 602")).toBeVisible();
  await expect(rows(page)).toHaveCount(2);
  const watch = page.getByRole("button", { name: "Watch the change" });
  await expect(watch).toBeVisible();
  // Everything a glance needs, without scrolling at 1280 x 900.
  for (const part of [watch, rows(page).last(), page.locator("#passed summary")]) {
    const box = await part.boundingBox();
    expect(box.y + box.height).toBeLessThanOrEqual(900);
  }
  await expect(page.locator("#passed summary")).toContainText("All 3 checks");
  await expect(page.locator("#check-1")).toBeHidden();
  await expect(page.getByText("The tester's own summary.")).toBeHidden();
  await page.locator("summary").filter({ hasText: "Run details" }).click();
  await expect(page.getByText("The tester's own summary.")).toBeVisible();
});

test("a failed run names what works and what does not, and shows the failure below", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.fail);
  await expect(page.locator("section[data-form]")).toContainText("One thing does not work.");
  await expect(rows(page).nth(0)).toContainText("Works: The cart takes a coupon");
  await expect(rows(page).nth(1)).toContainText("Does not work: The total ignores the coupon");
  // Nobody tested it: the page says so instead of leaving it out or passing it.
  await expect(rows(page).nth(2)).toContainText("Not tested.");
  await expect(rows(page).nth(2).getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 2, name: "What failed", exact: true })).toBeVisible();
  await expect(page.locator("#check-2")).toBeVisible();
});

test("a line plays the video from its moment and is marked while it runs", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.fail);
  await loaded(page);
  const second = rows(page).nth(1).getByRole("button");
  await expect(second).toContainText("Play from 0:01");
  await second.click();
  await expect.poll(() => time(page)).toBeGreaterThanOrEqual(1.1);
  await expect(second).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("button", { name: "Watch the change" })).toHaveCount(0);
  await rows(page).nth(0).getByRole("button").click();
  await expect(rows(page).nth(0).getByRole("button")).toHaveAttribute("aria-current", "true");
  await expect(second).not.toHaveAttribute("aria-current", "true");
});

test("the bar works by keyboard and says which change it stands on", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.pass);
  await loaded(page);
  const bar = page.getByRole("slider", { name: "Position in the video" });
  await bar.focus();
  await page.keyboard.press("ArrowRight");
  await expect(bar).toHaveAttribute("aria-valuetext", "0:02 of 0:02: The total falls");
  await page.keyboard.press("ArrowLeft");
  await expect(bar).toHaveAttribute("aria-valuetext", "0:00 of 0:02");
  await page.getByRole("button", { name: /^Speed 1 times/ }).click();
  expect(await page.locator("main video").evaluate((v) => v.playbackRate)).toBe(1.5);
});

test("the whole test is one choice away, and a line leads back to the change", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.fail);
  await page.getByRole("radio", { name: "Whole test" }).click();
  await expect(page.locator("main video")).toHaveAttribute("data-file", /recording\.mp4$/);
  await rows(page).nth(1).getByRole("button").click();
  await expect(page.locator("main video")).toHaveAttribute("data-file", /change\.mp4$/);
  await expect(page.getByRole("radio", { name: "The change" })).toBeChecked();
  await expect.poll(() => time(page)).toBeGreaterThanOrEqual(1.1);
});

test("a line keeps its moment when the completely loaded file takes over", async ({ page, context, demo }) => {
  let release;
  const held = new Promise((done) => { release = done; });
  await page.route("**/change.mp4", async (route) => {
    // The page's own download has no range; the player's requests do.
    if (!route.request().headers().range) await held;
    await route.continue();
  });
  await open(page, context, demo, demo.seeded.fail);
  await loaded(page);
  const video = page.locator("main video");
  await video.evaluate((v) => { v.muted = true; });
  await rows(page).nth(0).getByRole("button").click();
  await expect(video).toHaveAttribute("src", /^\/proof\//);
  release();
  await page.waitForTimeout(200);
  await rows(page).nth(1).getByRole("button").click();
  await expect(video).toHaveAttribute("src", /^blob:/);
  await expect.poll(() => time(page)).toBeGreaterThanOrEqual(1.1);
  await expect(rows(page).nth(1).getByRole("button")).toHaveAttribute("aria-current", "true");
});

test("without a video the lines stand alone, and one that failed leads to its check", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.noVideo);
  await expect(page.locator("main video")).toHaveCount(0);
  await expect(rows(page)).toHaveCount(3);
  await rows(page).nth(1).getByRole("link").click();
  await expect(page).toHaveURL(/#check-2$/);
  await expect(page.locator("#check-2")).toBeFocused();
});

test("a run from before testers wrote a headline leads with the PR's title and its checks", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.old);
  await expect(page.locator("section[data-form]")).toContainText("3 of 3 checks passed");
  await expect(page.locator("section[data-form]")).toContainText("The tester's own summary.");
  await expect(page.locator("#main h2").first()).toHaveText("#604 feat(shop): PR 604");
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).first()).toContainText("The cart shows the coupon field.");
  await expect(rows(page).getByRole("button")).toHaveCount(0);
  // No moments in its video: a line leads to its check, which opens the fold around it.
  await rows(page).first().getByRole("link").click();
  await expect(page.locator("#check-1")).toBeFocused();
});

test("a result that no longer counts says so, whatever stands below it", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.obsolete);
  await expect(page.locator("section[data-form]")).toContainText("This result no longer counts");
  await expect(page.getByText("Everything the tester checked works.")).toHaveCount(0);
});

test("a skipped run keeps its reason in the band", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.skip);
  await expect(page.locator("section[data-form]")).toContainText("Only the backup job changes; its unit tests cover the rule.");
});

test("a video that does not load says so inside its frame, with a way to try again", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.noFile);
  const again = page.getByRole("button", { name: "Reload video" });
  await expect(again).toBeVisible();
  const [button, frame] = await Promise.all([again.boundingBox(), page.locator("main video").boundingBox()]);
  expect(button.y + button.height).toBeLessThanOrEqual(frame.y + frame.height + 1);
  await again.click({ trial: true });
});

test("started by keyboard the focus stays on the player, and space pauses", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.pass);
  await loaded(page);
  await page.getByRole("button", { name: "Watch the change" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeFocused();
  await page.keyboard.press(" ");
  await expect.poll(() => page.locator("main video").evaluate((v) => v.paused)).toBe(true);
});

test("of two changes with one moment the one that was chosen is marked", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.sameMoment);
  await loaded(page);
  for (const i of [1, 0]) {
    await rows(page).nth(i).getByRole("button").click();
    await expect(rows(page).nth(i).getByRole("button")).toHaveAttribute("aria-current", "true");
    await expect(rows(page).nth(1 - i).getByRole("button")).not.toHaveAttribute("aria-current", "true");
  }
});

test("a video that loads again after a failed request goes on where it was", async ({ page, context, demo }) => {
  await open(page, context, demo, demo.seeded.pass);
  await loaded(page);
  await rows(page).nth(0).getByRole("button").click();
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  // Two seconds of video leave no time to look twice: load it again as soon as it has moved, and note what plays next.
  const next = await page.locator("main video").evaluate(async (v) => {
    const until = (name) => new Promise((done) => v.addEventListener(name, done, { once: true }));
    if (v.currentTime <= 0.4) await until("timeupdate");
    v.load();
    await until("playing");
    return v.currentTime;
  });
  expect(next).toBeGreaterThanOrEqual(0.3);
});

for (const theme of ["light", "dark"]) {
  test(`the story reads at every width in the ${theme} theme, with thumb-sized controls on a phone`, async ({ page, context, demo }, info) => {
    await page.emulateMedia({ colorScheme: theme });
    for (const state of ["pass", "fail", "noVideo", "old"]) {
      for (const width of [320, 375, 768, 1280, 1920]) {
        await open(page, context, demo, demo.seeded[state], width);
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: info.outputPath(`story-${state}-${width}-${theme}.png`), fullPage: true, animations: "disabled" });
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${state} ${width}`).toBeLessThanOrEqual(0);
        if (width > 375) continue;
        const small = await page.locator("main [role=group] button, main ul button").evaluateAll((els) => els.filter((e) => e.checkVisibility()).map((e) => e.getBoundingClientRect()).filter((b) => b.width < 44 || b.height < 44).length);
        expect(small, `${state} ${width}: controls under 44 px`).toBe(0);
      }
      await page.evaluate(axe.source);
      const found = await page.evaluate(async () => {
        const { violations } = await window.axe.run({ include: [["#main"]] });
        return violations.flatMap((v) => v.nodes.filter((n) => ["serious", "critical"].includes(n.impact ?? v.impact)).map((n) => `${v.id}: ${n.target.join(" ")}`));
      });
      expect(found, state).toEqual([]);
    }
  });
}
