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
    setImmediate(() => process.kill(process.pid, "SIGTERM"));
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
    if (process.env.LITE === "1") await new Promise(() => {});
    await delay(50);
    const code = await terminate.call(this);
    writeSync(1, "timing worker stopped\n");
    return code;
  };
}
