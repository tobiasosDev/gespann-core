import { spawnSync } from "node:child_process";
import { writeSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { isMainThread, Worker } from "node:worker_threads";
import { Db } from "../../src/server/db.ts";
import { waitPhase } from "../../src/server/timings.ts";

if (isMainThread) {
  const recover = Db.prototype.recoverRunQueue;
  Db.prototype.recoverRunQueue = function () {
    recover.call(this);
    waitPhase(this, 1, "Queue wait");
  };

  const close = Db.prototype.close;
  Db.prototype.close = async function () {
    await Promise.all([close.call(this), close.call(this)]);
    if (this.sql.isOpen) throw new Error("database still open");
    writeSync(1, "database closed twice\n");
  };

  const terminate = Worker.prototype.terminate;
  Worker.prototype.terminate = async function () {
    writeSync(1, "stopping timing worker\n");
    if (process.env.STALL_TIMING_WORKER !== "1") await delay(50);
    const code = await terminate.call(this);
    writeSync(1, "timing worker stopped\n");
    return code;
  };
} else if (process.env.STALL_TIMING_WORKER === "1") {
  // Worker.terminate() cannot interrupt a synchronous native call such as spawnSync. The line comes from the
  // child, so the worker is already inside that call when the test sees it; announcing it from the worker
  // before blocking let a slow worker be terminated in between (CI build 831). The child closes the inherited
  // output before it sleeps, so it does not hold the test's pipes open after the server exits.
  spawnSync("sh", ["-c", 'echo "timing worker entering native read"; exec sleep 10 </dev/null >/dev/null 2>&1'], {
    stdio: ["ignore", "inherit", "inherit"],
    timeout: 10_000,
  });
}
