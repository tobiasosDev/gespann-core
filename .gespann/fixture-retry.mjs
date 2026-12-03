import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { readOptional } from "./restart-state.mjs";

const stateDir = process.env.ACCEPTANCE_STATE_DIR ?? process.env.DATA_DIR;
export const retryArmed = join(stateDir, "fixture-retry-armed");
export const retryHold = join(stateDir, "fixture-retry-hold");
export const retryPaused = join(stateDir, "fixture-retry-paused");
export const retrySeedPath = "/fixture-release-seed";
export const retryFix = "Seed local release data in the demo PR #42 copy.";
export const mixedRetrySupported = process.env.ACCEPTANCE_MIXED_RETRY === "1";
export const mixedRetryPrefix = "mixed-";
export const isMixedRetry = (token) => token?.startsWith(mixedRetryPrefix) ?? false;
const repairStep = "node /acceptance/fixture-retry.mjs prepare";

const claimFile = (gespann) => join(gespann, "fixture-retry-claim");
const pendingFile = (gespann) => join(gespann, "fixture-retry-pending");

export function claimRetry(gespann) {
  try {
    renameSync(retryArmed, retryHold);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  const token = readOptional(retryHold);
  if (!token) return false;
  writeFileSync(claimFile(gespann), token);
  return token;
}

export function repairRetry(gespann) {
  const recipeFile = join(gespann, "project", "verify.yml");
  const recipe = readFileSync(recipeFile, "utf8");
  if (!recipe.includes(repairStep)) {
    writeFileSync(recipeFile, `setup:\n  - name: Prepare the fixture release seed\n    run: 'exec ${repairStep}'\n${recipe}`);
  }
  renameSync(claimFile(gespann), pendingFile(gespann));
}

export function clearRetry(gespann) {
  for (const file of [claimFile(gespann), pendingFile(gespann)]) {
    const token = readOptional(file);
    if (isMixedRetry(token) && readOptional(retryHold) === token) rmSync(retryHold, { force: true });
    rmSync(file, { force: true });
  }
}

if (process.argv[2] === "prepare" && ["0", "42"].includes(process.env.GESPANN_PR)) {
  const pending = pendingFile(dirname(process.env.GESPANN_PROJECT));
  const token = readOptional(pending);
  if (mixedRetrySupported && isMixedRetry(token)) {
    // Exercise the seed on main, then consume it only when preparing the PR retest.
    appendFileSync(process.env.GESPANN_ENV, "DEMO_RELEASE_SEEDED=1\nDEMO_MIXED_RETRY=1\n");
    if (process.env.GESPANN_PR === "42") {
      rmSync(pending);
      if (readOptional(retryHold) === token) rmSync(retryHold, { force: true });
    }
  } else if (token && process.env.GESPANN_PR === "42") {
    rmSync(pending);
    if (readOptional(retryHold) === token) {
      writeFileSync(retryPaused, token);
      while (readOptional(retryHold) === token) await setTimeout(250);
    }
    appendFileSync(process.env.GESPANN_ENV, "DEMO_RELEASE_SEEDED=1\n");
  }
}
