import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

const help = execFileSync(process.execPath, ["dist/bin.js", "--help"], { encoding: "utf8" });
const words = /^(?:--)?[a-z][\w-]*(?: [a-z][\w-]*)?/;
const flags = (usage) => [...usage.matchAll(/--[a-z][\w-]*/g)].map(([flag]) => flag);
const commands = new Map();
for (const line of help.split("\n")) {
  const usage = /^  (\S.*?)(?:\s{2,}|$)/.exec(line)?.[1];
  if (!usage) continue;
  const command = words.exec(usage)?.[0];
  if (!command) continue;
  const allowed = commands.get(command) ?? new Set();
  for (const flag of flags(usage)) allowed.add(flag);
  commands.set(command, allowed);
}
// Hook commands are documented on the final, agent-only line.
if (help.includes("gespann hook ")) commands.set("hook", new Set());

const problems = [];
function check(path, line, invocation) {
  const [first, second] = invocation.split(/\s+/, 2);
  const subcommands = [...commands.keys()].filter((key) => key.startsWith(first + " "));
  if (!second && subcommands.length) return; // Prose can refer to a command family.
  const requested = subcommands.length ? second.split("|").map((sub) => `${first} ${sub}`) : [first];
  for (const command of requested) {
    const allowed = commands.get(command);
    if (!allowed) problems.push(`${path}:${line}: "${command}" is missing from gespann --help`);
    else for (const flag of flags(invocation)) {
      if (!allowed.has(flag)) problems.push(`${path}:${line}: "${command}" does not list ${flag} in gespann --help`);
    }
  }
}

const docs = readdirSync("docs", { recursive: true }).filter((path) => path.endsWith(".md"));
let count = 0;
for (const path of ["README.md", ...docs.map((path) => "docs/" + path)]) {
  let shell = false;
  const lines = readFileSync(path, "utf8").split("\n");
  for (const [index, line] of lines.entries()) {
    if (/^\s*```/.test(line)) {
      shell = /^\s*```(?:sh|shell|bash)\s*$/.test(line);
      continue;
    }
    const invocations = [...line.matchAll(/`gespann ([a-z-][^`]*)`/g)];
    if (shell) {
      const command = /(?:^|\|)\s*(?:[A-Z_][A-Z_0-9]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*gespann ([^;]+?)(?:\s+#.*|$)/.exec(line);
      if (command) invocations.push(command);
    }
    for (const [, invocation] of invocations) {
      check(path, index + 1, invocation.trim());
      count++;
    }
  }
}
if (count === 0) problems.push("No documented gespann commands were found.");
if (problems.length) {
  for (const problem of problems) console.error(problem);
  process.exitCode = 1;
} else {
  console.log(`Checked ${count} documented commands against the built CLI help.`);
}
