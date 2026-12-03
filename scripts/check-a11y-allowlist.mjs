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
const additions = after.entries.filter((row) => !oldRows.has(row));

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
