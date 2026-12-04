import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

for (const stalls of [false, true]) {
  test(stalls ? "serve force-exits when the timing worker is blocked in native I/O" : "Lite serve waits for its timing worker on shutdown", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "gespann-shutdown-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const child = spawn(process.execPath, [
      "--import", fileURLToPath(new URL("./process/shutdown-preload.mjs", import.meta.url)),
      fileURLToPath(new URL("../src/bin.ts", import.meta.url)), "serve",
    ], {
      env: { DATA_DIR: dir, PORT: "0", LITE: stalls ? "0" : "1", STALL_TIMING_WORKER: stalls ? "1" : "0", TMPDIR: dir },
      timeout: 10_000,
      killSignal: "SIGKILL",
    });
    let stdout = "";
    let stderr = "";
    let stoppedAt: number | undefined;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (stoppedAt === undefined && stdout.includes("gespann listening on") &&
          (!stalls || stdout.includes("timing worker entering native read\n"))) {
        stoppedAt = performance.now();
        child.kill("SIGTERM");
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const [code, signal] = await once(child, "close");
    assert.deepEqual({ code, signal }, { code: stalls ? 1 : 0, signal: null }, stdout + stderr);
    assert.ok(stoppedAt !== undefined);
    assert.ok(performance.now() - stoppedAt < 4_000, "shutdown exceeded the three-second bound plus one second of margin");
    assert.equal(stdout.match(/stopping timing worker/g)?.length, 1);
    const warnings = stderr.split("\n").filter((line) => line.includes("Shutdown timed out waiting for the database timing worker"));
    if (stalls) {
      assert.doesNotMatch(stdout, /timing worker stopped|database closed twice/);
      assert.deepEqual(warnings.map((line) => JSON.parse(line)), [{
        level: "warn",
        message: "Shutdown timed out waiting for the database timing worker after 3 seconds",
      }]);
    } else {
      assert.match(stdout, /timing worker stopped\ndatabase closed twice/);
      assert.deepEqual(warnings, []);
    }
  });
}
