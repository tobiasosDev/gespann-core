import { availableParallelism } from "node:os";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./test/browser",
  outputDir: "test-results/browser",
  fullyParallel: true,
  // Every test starts its own demo server and data directory, so tests share no state. Three workers took
  // 48 s for 204 tests on the 32-core CI host; scale with the cores and keep three on small machines.
  workers: Math.max(3, Math.floor(availableParallelism() / 4)),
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
