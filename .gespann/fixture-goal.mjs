import { readFileSync } from "node:fs";
import { join } from "node:path";
import { testerChangedFiles } from "./fixture-ci.mjs";

export const runDetailsPath = "/run-details";
export const runDetailsFile = "run-details.html";
export const performancePr = {
  number: 53,
  title: "Shorten production runs",
  body: "The goal is to shorten production runs by reusing the rendered run-details page. Open `/run-details` and verify the heading is `Run details` and the page shows `Status: Completed`.",
  files: {
    [runDetailsFile]: `<!doctype html><html lang="en"><meta charset="utf-8"><title>Run details</title>
<main><h1>Run details</h1><p>Status: Completed</p></main></html>
`,
  },
};

export const benchmarkSkipPr = {
  number: 60,
  title: "Benchmark port parsing",
  body: "Add a local benchmark for port parsing.",
  files: {
    "bench/ports.ts": "export const ports = [3000, 3001];\n",
  },
};

export const preTriageSkipPr = {
  number: 61,
  title: "Restart the development database",
  body: "Add a local helper script to restart the development database.",
  files: {
    "ops/restart-dev-db.sh": "#!/bin/sh\nset -eu\ndocker compose restart db\n",
  },
};

// This local tester implements the summary instructions for the seeded demo scenarios.
export function readsPrGoal(prompt) {
  return /^\d+\.\s.*what the PR sets out to achieve.*whether the copy can show it/m.test(prompt) &&
    /^\s*"summary" .*Start with the PR's goal/m.test(prompt);
}

export function goalPromptGap(prompt, unmeasurable = false) {
  if (!readsPrGoal(prompt)) {
    return "The tester prompt does not say to read the PR goal and lead the summary with its outcome.";
  }
  if (unmeasurable && !(
    /cannot be judged on a copy that runs on fakes/.test(prompt) &&
    /cannot show the goal, say so plainly/.test(prompt) &&
    /no blocked check/.test(prompt)
  )) {
    return "The tester prompt does not say how to report a goal the copy cannot show separately from what it checked.";
  }
  return null;
}

export function blockedFixture(expect, observed) {
  return { verdict: "BLOCKED", summary: observed, checks: [{ expect, observed, result: "blocked" }], proof: [] };
}

export function testsDemoPr(prompt, number, repo = "gespann-demo") {
  return prompt.startsWith(`You are the independent tester for pull request #${number} of acceptance-fixture/${repo},`);
}

export function testsHeadingFixture(prompt) {
  return ["gespann-demo", "extra-demo", "queue-demo", "guest-demo", "redis-demo"].some((repo) => testsDemoPr(prompt, 42, repo));
}

export function readHeadingGoal(prompt, work) {
  const pr = readFileSync(join(work, "pr.md"), "utf8");
  const heading = pr.match(/^Change the heading on the fixture site to ([^.\n]+)\./m)?.[1];
  if (!heading || !testerChangedFiles(prompt).includes("index.html")) {
    throw new Error("The demo PR text and diff must describe a heading change");
  }
  return heading;
}

export function readPerformanceGoal(prompt, work) {
  const pr = readFileSync(join(work, "pr.md"), "utf8");
  const goal = pr.match(/^The goal is to ([^.\n]+)\./m)?.[1];
  const check = pr.match(/Open `(\/[\w-]+)` and verify the heading is `([^`]+)` and the page shows `([^`]+)`\./);
  if (!goal || !check || !testerChangedFiles(prompt).includes(runDetailsFile)) {
    throw new Error("The performance PR text and diff must describe the run-details change");
  }
  const [, path, heading, detail] = check;
  return { goal, path, heading, detail };
}
