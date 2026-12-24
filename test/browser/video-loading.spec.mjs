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

/** Opens the demo run and answers its recording through `answer`. */
async function openRun({ page, context, demo }, answer) {
  await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
  await page.route("**/recording.webm", answer);
  await page.goto(`${demo.baseURL}/runs/${demo.runId}`);
  return page.locator("main video[controls]");
}

const buffered = (video) => video.evaluate((v) => (v.buffered.length ? v.buffered.end(v.buffered.length - 1) - v.buffered.start(0) : 0) / v.duration);

test("the run's recording loads completely before anyone plays it, and a jump asks for nothing more", async ({ page, context, demo }) => {
  let asked = 0;
  const player = await openRun({ page, context, demo }, (route) => { asked++; return route.continue(); });
  await expect(player).toHaveAttribute("src", /^blob:/);
  await expect.poll(() => buffered(player)).toBeGreaterThan(0.95);
  const before = asked;
  const error = await player.evaluate(async (v) => {
    v.currentTime = v.duration * 0.9;
    await new Promise((done) => v.addEventListener("seeked", done, { once: true }));
    return v.error?.message ?? null;
  });
  expect(error, "the page's content policy allows the loaded file").toBeNull();
  expect(asked).toBe(before);
});

test("a recording already playing keeps its place when the loaded file takes over", async ({ page, context, demo }) => {
  let release;
  const held = new Promise((done) => { release = done; });
  const player = await openRun({ page, context, demo }, async (route) => {
    // The page's own download has no range; the player's requests do.
    if (!route.request().headers().range) await held;
    await route.continue();
  });
  await player.evaluate((v) => { v.muted = true; v.playbackRate = 0.1; return v.play(); });
  release();
  await page.waitForTimeout(300);
  await expect(player, "playback goes on undisturbed").toHaveAttribute("src", /^\/proof\//);
  await player.evaluate((v) => { v.currentTime = v.duration / 2; });
  await expect(player).toHaveAttribute("src", /^blob:/);
  await expect.poll(() => player.evaluate((v) => !v.paused && v.currentTime >= v.duration / 2 - 0.1)).toBe(true);
});

test("a recording that cannot be loaded up front still streams", async ({ page, context, demo }) => {
  const player = await openRun({ page, context, demo }, (route) => (route.request().headers().range ? route.continue() : route.abort()));
  await expect.poll(() => player.evaluate((v) => v.readyState)).toBeGreaterThan(0);
  await expect(player).toHaveAttribute("src", /^\/proof\//);
});

test("a recording over the limit is not downloaded, it streams", async ({ page, context, demo }) => {
  const asked = [];
  const player = await openRun({ page, context, demo }, async (route) => {
    if (route.request().headers().range) return route.continue();
    asked.push(route.request().headers()["cache-control"]);
    return route.fulfill({ status: 200, contentType: "video/webm", headers: { "content-length": String(40 * 1024 * 1024) }, body: "" });
  });
  await expect.poll(() => asked.length).toBe(1);
  await expect.poll(() => player.evaluate((v) => v.readyState)).toBeGreaterThan(0);
  await expect(player).toHaveAttribute("src", /^\/proof\//);
});

test("a pause does not change the file under a drag along the bar; playing on does", async ({ page, context, demo }) => {
  let release;
  const held = new Promise((done) => { release = done; });
  const player = await openRun({ page, context, demo }, async (route) => {
    if (!route.request().headers().range) await held;
    await route.continue();
  });
  await player.evaluate((v) => { v.muted = true; v.playbackRate = 0.1; return v.play(); });
  release();
  await page.waitForTimeout(300);
  // What the browser's own controls do during a drag.
  await player.evaluate((v) => { v.pause(); v.currentTime = v.duration * 0.3; v.currentTime = v.duration * 0.8; });
  await page.waitForTimeout(200);
  await expect(player).toHaveAttribute("src", /^\/proof\//);
  await player.evaluate((v) => void v.play());
  await expect(player).toHaveAttribute("src", /^blob:/);
  await expect.poll(() => player.evaluate((v) => !v.paused && v.currentTime >= v.duration * 0.8 - 0.1)).toBe(true);
});
