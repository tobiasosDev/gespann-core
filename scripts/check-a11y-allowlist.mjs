import { execFileSync } from "node:child_process";
import { parseAllowlist } from "../test/browser/allowlist.mjs";

const file = "test/browser/allowlist.tsv";
const [base, head] = process.argv.slice(2);
if (![base, head].every((sha) => /^[0-9a-f]{40}$/.test(sha))) {
  throw new Error("Pass the pinned PR base and head commit SHAs to the accessibility allowlist check.");
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trimEnd();
const mergeBase = git("merge-base", base, head);
const read = (commit) => parseAllowlist(
  git("ls-tree", "--name-only", commit, "--", file) ? git("show", commit + ":" + file) : "",
);

const before = read(mergeBase);
const after = read(head);
const oldRows = new Set(before.entries);
const newRows = new Set(after.entries);

// A move can change the ancestors, but must keep the page, width, theme, axe
// rule and the element's own tag and label. Consume each removed row once.
function moveKey(entry) {
  const [page, width, theme, rule, target] = entry.split("\t");
  // The final element can have a JSON-quoted label that itself contains " > ".
  const element = target?.match(/(?:^| > )([a-z][\w-]*(?: "(?:[^"\\]|\\.)*")?)$/)?.[1];
  return element ? JSON.stringify([page, width, theme, rule, element]) : null;
}

const removals = new Map();
for (const row of oldRows) {
  if (newRows.has(row)) continue;
  const key = moveKey(row);
  if (key) removals.set(key, (removals.get(key) ?? 0) + 1);
}

const additions = [];
for (const row of newRows) {
  if (oldRows.has(row)) continue;
  const key = moveKey(row);
  const available = removals.get(key) ?? 0;
  if (available > 0) removals.set(key, available - 1);
  else additions.push(row);
}

if (additions.length && after.marker && after.marker !== before.marker) {
  console.log("Explicit accessibility exemption requested in this PR.\n" + after.marker);
  console.log(additions.join("\n"));
} else if (additions.length) {
  console.error(
    "New accessibility exemptions in " + file + ":\n" + additions.join("\n") +
    "\nFix the violations. For an explicit exception, add a fresh '# allow-a11y-exemption: <reason>' first line for review.",
  );
  process.exitCode = 1;
}
