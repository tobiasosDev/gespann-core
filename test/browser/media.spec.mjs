import { readFileSync } from "node:fs";
import { expect, test as base } from "@playwright/test";
import { releasePage } from "../../dist/server/releases.js";
import { runTitle, startDemoServer } from "./demo-server.mjs";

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

// The two mat tokens in web/src/index.css: customer media sit on white by day and on neutral grey by night.
const MAT = { light: "rgb(255, 255, 255)", dark: "rgb(34, 34, 34)" };
const CLEAR = "rgba(0, 0, 0, 0)";

/**
 * Every visible image and video in the page's main area: the shared frame it sits in, and the ground that shows
 * around it (letterbox bars, padding, the moment before it loads): its own background, else the nearest one behind it.
 */
function framesOfMedia() {
  const ground = (el) => {
    for (let node = el; node; node = node.parentElement) {
      const bg = getComputedStyle(node).backgroundColor;
      if (bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") return bg;
    }
    return null;
  };
  return [...document.querySelectorAll("main img, main video")]
    .filter((media) => media.checkVisibility())
    .map((media) => ({
      media: `${media.tagName.toLowerCase()} ${media.getAttribute("alt") || (media.getAttribute("src") ?? "").slice(0, 60)}`,
      surface: media.closest("[data-media-frame]")?.dataset.mediaFrame ?? null,
      ground: ground(media),
      own: getComputedStyle(media).backgroundColor,
    }));
}

async function expectOnMat(page, theme, where) {
  const found = await page.evaluate(framesOfMedia);
  expect(found.length, `media on ${where}`).toBeGreaterThan(0);
  for (const m of found) {
    expect.soft({ surface: m.surface, ground: m.ground, own: m.own }, `${where}: ${m.media}`).toEqual({ surface: "mat", ground: MAT[theme], own: CLEAR });
  }
  test.info().annotations.push({ type: `${theme} ${where}`, description: found.map((m) => `${m.media}: ${m.ground}`).join("; ") });
  return found;
}

for (const theme of ["light", "dark"]) {
  test(`every piece of customer media on a completed run sits on the ${theme} mat`, async ({ page, context, demo }) => {
    await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
    await page.emulateMedia({ colorScheme: theme });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${demo.baseURL}/runs/${demo.runId}`);
    await expect(page.getByRole("heading", { name: `#41 ${runTitle}` })).toBeVisible();

    const shots = await expectOnMat(page, theme, "screenshots");
    expect(shots.some((m) => m.media.startsWith("img")), "the screenshot").toBe(true);
    const tab = page.getByRole("tab", { name: /^Recording\b/ });
    await tab.click();
    await expect(page.locator("main video[controls]")).toBeVisible();
    const recording = await expectOnMat(page, theme, "recording");
    expect(recording.some((m) => m.media.startsWith("video")), "the recording").toBe(true);
  });

  test(`the public release notes put their screenshots and video on the ${theme} mat`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    const recording = `data:video/webm;base64,${readFileSync(new URL("recording.webm", import.meta.url)).toString("base64")}`;
    const shot = `data:image/png;base64,${readFileSync(new URL("../../.gespann/reference-target.png", import.meta.url)).toString("base64")}`;
    const content = {
      title: "November", intro: "", others: [],
      features: [{ pr: 41, title: "Welcome heading", text: "The demo page greets you.", run: 1, video: "clip", shots: [{ file: "shot", caption: "The heading" }], source: { summary: "", checks: [] } }],
    };
    await page.setContent(releasePage(content, "November 2026", (f) => (f === "clip" ? recording : shot), "#"));
    await expect(page.locator("main video")).toBeVisible();
    const found = await expectOnMat(page, theme, "public notes");
    expect(found.map((m) => m.media.split(" ")[0]).sort()).toEqual(["img", "video"]);
  });
}

// By design the viewer is the night's stage in both themes: a screenshot full size reads best on dark.
test("the full-screen viewer stays on the dark stage in the light theme", async ({ page, context, demo }) => {
  await context.addCookies([{ name: "gs", value: demo.session, url: demo.baseURL }]);
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(`${demo.baseURL}/runs/${demo.runId}`);
  await page.getByRole("button", { name: /^View full screen/ }).first().click();
  const viewer = page.getByRole("dialog");
  await expect(viewer).toBeVisible();
  const frame = await viewer.locator("img").first().evaluate((img) => {
    const f = img.closest("[data-media-frame]");
    return { surface: f?.dataset.mediaFrame, background: getComputedStyle(img.closest("dialog")).backgroundColor };
  });
  expect(frame).toEqual({ surface: "stage", background: "rgb(8, 7, 15)" });
});
