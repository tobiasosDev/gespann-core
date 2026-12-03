import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./test/browser",
  outputDir: "test-results/browser",
  fullyParallel: true,
  workers: 3,
  timeout: 15_000,
  globalTimeout: 110_000,
  expect: { timeout: 5_000 },
  reporter: "line",
  use: {
    browserName: "chromium",
    headless: true,
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  },
});
