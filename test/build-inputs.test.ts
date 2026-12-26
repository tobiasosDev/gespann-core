import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("each Linux browser archive matches the locked browser's install plan", () => {
  const lock = readFileSync("lite/sandbox/toolchain/browser-archives.txt", "utf8").trim().split("\n");
  for (const arch of ["x64", "arm64"]) {
    const plan = execFileSync(process.execPath, ["node_modules/playwright/cli.js", "install", "--dry-run", "chromium"], {
      env: { ...process.env, PLAYWRIGHT_HOST_PLATFORM_OVERRIDE: "debian12-" + arch }, encoding: "utf8",
    });
    const entries = lock.filter((line) => line.startsWith(arch + " "));
    assert.equal(entries.length, 3);
    for (const entry of entries) {
      const [, folder, checksum, url] = entry.split(" ");
      assert.match(checksum!, /^[a-f0-9]{64}$/);
      assert.ok(plan.includes("/" + folder) && plan.includes(url!));
    }
  }
});

test("Dockerfiles pin Debian snapshot timestamps", () => {
  for (const file of ["lite/sandbox.Dockerfile", "orchestrator/sandbox.Dockerfile", "lite/Dockerfile", "orchestrator/Dockerfile", ".gespann/Fixture.Dockerfile", ".buildkite/viewport-proof.Dockerfile"]) {
    assert.match(readFileSync(file, "utf8"), /snapshot\.debian\.org\/archive\/debian\/\d{8}T\d{6}Z/);
  }
});
