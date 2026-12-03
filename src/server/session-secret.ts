import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Shared with the Rust orchestrator and the lite launcher. Either process can start first. */
export function localSessionSecret(dbPath: string): string {
  const dir = dirname(dbPath);
  const path = join(dir, ".session-secret");
  try {
    try {
      return readSecret(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    mkdirSync(dir, { recursive: true });
    const tempDir = mkdtempSync(join(dir, ".session-secret-"));
    try {
      const temp = join(tempDir, "secret");
      writeFileSync(temp, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
      // Publish the complete file without overwriting another process's secret.
      try {
        linkSync(temp, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      return readSecret(path);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  } catch (error) {
    throw new Error(`Could not load a local session secret from ${path}. Check the file and directory or set SESSION_SECRET for both processes.`, { cause: error });
  }
}

function readSecret(path: string): string {
  const secret = readFileSync(path, "utf8");
  if (secret.length !== 64 || !/^[a-f0-9]+$/.test(secret)) throw new Error("Expected 32 bytes encoded as lowercase hex.");
  return secret;
}
