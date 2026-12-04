import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

test("serve waits for its timing worker on shutdown and exits if it stalls", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-shutdown-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const lite of ["0", "1"]) {
    const { stdout, stderr, signal } = await promisify(execFile)(process.execPath, [
      "--import", fileURLToPath(new URL("./process/shutdown-preload.mjs", import.meta.url)),
      fileURLToPath(new URL("../src/bin.ts", import.meta.url)), "serve",
    ], {
      env: { DATA_DIR: join(dir, lite), PORT: "0", LITE: lite, TMPDIR: dir },
      timeout: 10_000,
      killSignal: "SIGKILL",
    }).then(
      (result) => ({ ...result, signal: null }),
      (err: { killed: boolean; signal: NodeJS.Signals; stdout: string; stderr: string }) => {
        if (err.killed || err.signal !== "SIGKILL") throw err;
        return err;
      },
    );
    assert.equal(stdout.match(/stopping timing worker/g)?.length, 1);
    if (lite === "0") {
      assert.equal(signal, null);
      assert.match(stdout, /timing worker stopped\ndatabase closed twice/);
    } else {
      assert.equal(signal, "SIGKILL");
      assert.doesNotMatch(stdout, /timing worker stopped|database closed twice/);
      assert.equal(stderr.match(/timed out waiting for the database timing worker/g)?.length, 1);
    }
  }
});
