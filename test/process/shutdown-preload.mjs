import { readSync, writeSync } from "node:fs";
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
  // The parent keeps stdin open without sending data. Worker.terminate() cannot
  // interrupt the resulting synchronous native call.
  writeSync(1, "timing worker entering native read\n");
  readSync(0, Buffer.alloc(1));
}
