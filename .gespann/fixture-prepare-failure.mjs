import { readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// This script runs only inside the demo recipe. Claim a control atomically so that
// normal PR prepares and other sandboxes cannot consume it.
if (process.env.GESPANN_PR === "0") {
  const state = process.env.ACCEPTANCE_STATE_DIR ?? "/fixture-state";
  const control = join(state, "fixture-prepare-failure");
  const claim = `${control}.${process.pid}`;
  try { renameSync(control, claim); } catch (error) { if (error.code === "ENOENT") process.exit(0); throw error; }
  const mode = readFileSync(claim, "utf8");
  rmSync(claim, { force: true });
  const ancestors = new Set();
  let pid = process.pid;
  while (pid > 1) {
    ancestors.add(pid);
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  }
  const dir = join(process.env.HOME, ".gespann-proc");
  const file = readdirSync(dir).filter((f) => f.endsWith(".pid")).map((f) => join(dir, f.slice(0, -4)))
    .find((f) => ancestors.has(Number(readFileSync(`${f}.pid`, "utf8"))));
  if (!file || !["exit", "lost"].includes(mode)) throw new Error("Could not locate the recipe check process");
  const leader = Number(readFileSync(`${file}.pid`, "utf8"));
  writeFileSync(`${file}.out`, "");
  writeFileSync(`${file}.err`, "");
  if (mode === "exit") writeFileSync(`${file}.exit`, "137\n");
  else writeFileSync(`${file}.pid`, "99999999\n");
  // Kill the whole isolated process group before its supervisor can write an exit code.
  process.kill(-leader, "SIGKILL");
}
