import { closeSync, constants, fstatSync, openSync, readSync, writeSync } from "node:fs";
import { parentPort } from "node:worker_threads";

parentPort!.on("message", ({ seq, event }: { seq: number; event: { file: string; line?: string } }) => {
  let fd: number | undefined;
  try {
    if (event.line === undefined) {
      try {
        fd = openSync(event.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          parentPort!.postMessage({ seq, ok: true, result: "" });
          return;
        }
        throw err;
      }
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("timing snapshot unavailable");
      const bytes = Buffer.alloc(stat.size);
      const n = readSync(fd, bytes);
      parentPort!.postMessage({ seq, ok: true, result: bytes.toString("utf8", 0, n) });
      return;
    }
    fd = openSync(event.file, constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size >= 262144) throw new Error("timing file unavailable");
    writeSync(fd, event.line);
    parentPort!.postMessage({ seq, ok: true });
  } catch {
    parentPort!.postMessage({ seq, ok: false });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
});
