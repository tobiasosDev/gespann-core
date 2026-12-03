import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

const stateDir = process.env.ACCEPTANCE_STATE_DIR ?? process.env.DATA_DIR;
export const releaseFile = join(stateDir, "fixture-job-release");
export const generationFile = join(stateDir, "fixture-app-generation");
export const sharedDisplayOnlyFile = join(stateDir, "ssh-shared-display-only");
export const failingDemoTestFile = join(stateDir, "fixture-failing-demo-test");
export const failBaseReadFile = join(stateDir, "fixture-fail-demo-base-read");
export const pausedJobFile = (generation) => join(stateDir, `fixture-paused-${generation}`);

export function readOptional(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

export function appGeneration() {
  return process.env.ACCEPTANCE_APP_GENERATION ?? readFileSync(generationFile, "utf8");
}

export async function waitForRelease(job, generation = appGeneration()) {
  if (readOptional(releaseFile) === generation) return;
  const file = pausedJobFile(generation);
  writeFileSync(file, job);
  // A job from an interrupted generation stays paused until the worker cleans it up.
  while (readOptional(releaseFile) !== generation) await setTimeout(250);
  rmSync(file, { force: true });
}
