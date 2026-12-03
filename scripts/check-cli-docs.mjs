import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { parseArgs } = await import(pathToFileURL(resolve("dist/cli.js")).href);
const help = execFileSync(process.execPath, ["dist/bin.js", "--help"], { encoding: "utf8" });
const commands = new Map();
function addFlags(allowed, usage) {
  for (const [, flag] of usage.matchAll(/(?:^|[\s\[])(--[a-z][\w-]*)/g)) allowed.add(flag);
}

let previousUsage;
for (const line of help.split("\n")) {
  const continuation = /^ {3,}(\[--.*)$/.exec(line)?.[1];
  if (continuation && previousUsage) {
    addFlags(previousUsage, continuation);
    continue;
  }
  if (!line.trim()) previousUsage = undefined;
  const usage = /^  (\S.*?)(?:\s{2,}|$)/.exec(line)?.[1];
  if (!usage) continue;
  // Literal words before the first option or operand form the command prefix.
  const command = /^(?:--[a-z][\w-]*|[a-z][\w-]*(?: [a-z][\w-]*)*)/.exec(usage)?.[0];
  if (!command) continue;
  const allowed = commands.get(command) ?? new Set();
  addFlags(allowed, usage);
  commands.set(command, allowed);
  previousUsage = allowed;
}
// Hook commands are documented on the final, agent-only line.
if (help.includes("gespann hook ")) commands.set("hook", new Set());
const commandPrefixes = [...commands.keys()].sort((a, b) => b.length - a.length);

function shellCommands(line, inline) {
  // Shell control operators and redirections only count outside quotes. Inline
  // usage can also contain operands such as <tester|setup> or <work dir>.
  const part = String.raw`'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'";&|<>\\]`;
  const word = inline ? `(?:<[^<>]+>|${part})+` : `(?:${part})+`;
  const tokens = new RegExp(
    String.raw`\s*(?:(?<comment>#.*)|` +
    (inline ? `(?<operand>${word})|` : "") +
    String.raw`(?<redirect>(?:\d+)?(?:<<<|<<-?|<>|>>?|<|&>>?)[&|]?)|` +
    String.raw`(?<separator>[;&|]+)|(?<word>${word})|$)`,
    "gy",
  );
  const commands = [[]];
  let redirect = false;
  let commandEnd = line.length;
  for (const { groups, index } of line.matchAll(tokens)) {
    if (groups.comment) {
      commandEnd = index;
      break;
    }
    if (groups.separator) {
      commands.push([]);
      redirect = false;
    } else if (groups.redirect) {
      redirect = true;
    } else if (redirect) {
      redirect = false;
    } else if (groups.operand || groups.word) {
      const token = groups.operand ?? groups.word;
      commands.at(-1).push(token.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
        (_, single, double, escaped) => single ?? double?.replace(/\\(["\\$`])/g, "$1") ?? escaped));
    }
  }
  // Ignore dynamic shell syntax only in the command, after removing comments.
  return /\$[({]|[\x60()]/.test(line.slice(0, commandEnd)) ? [] : commands;
}

const problems = [];
let count = 0;

function check(path, line, commandLine, inline = false) {
  if (inline) commandLine = commandLine.replace(/\[(--[^\]]+)\]/g, "$1");
  // In inline usage, "verify prepare|finish" describes two subcommands.
  const alternatives = inline && /^gespann\s+([\w-]+)\s+([\w-]+(?:\|[\w-]+)+)(?=\s|$)/.exec(commandLine);
  if (alternatives) {
    const [, parent, choices] = alternatives;
    const prefixes = choices.split("|").map((choice) => `${parent} ${choice}`);
    const rest = commandLine.slice(alternatives[0].length);
    const options = shellCommands(rest, true)[0] ?? [];
    for (const prefix of prefixes) checkInvocation(path, line, [...prefix.split(" "), ...options]);
    count++; // The alternatives occupy one example in the documentation.
    return;
  }
  for (const words of shellCommands(commandLine, inline)) {
    const first = words.findIndex((word) => !/^[a-zA-Z_][\w]*=/.test(word));
    if (words[first] !== "gespann" || first === words.length - 1) continue;
    checkInvocation(path, line, words.slice(first + 1));
    count++;
  }
}

function checkInvocation(path, line, args) {
  const { _: operands, flags } = parseArgs(args);
  const [first] = operands;
  const found = commandPrefixes.find((prefix) =>
    operands.slice(0, prefix.split(" ").length).join(" ") === prefix);
  const group = commandPrefixes.some((prefix) => prefix.startsWith(first + " "));
  if (!found && first && first !== "help" && first !== "version" && !(group && operands.length === 1)) {
    problems.push(`${path}:${line}: "${args.slice(0, 2).join(" ")}" is missing from gespann --help`);
    return;
  }
  if (found === first && group && operands.length > 1) {
    problems.push(`${path}:${line}: "${operands.slice(0, 2).join(" ")}" is missing from gespann --help`);
    return;
  }
  const allowed = commands.get(found);
  for (const key of Object.keys(flags)) {
    const flag = "--" + key;
    if (flag !== "--help" && flag !== "--version" && !allowed?.has(flag)) {
      problems.push(`${path}:${line}: "${found ?? first ?? "gespann"}" does not list ${flag} in gespann --help`);
    }
  }
}

const docs = readdirSync("docs", { recursive: true }).filter((path) => path.endsWith(".md"));
for (const path of ["README.md", ...docs.map((path) => "docs/" + path)]) {
  let fence;
  let shell = false;
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    let line = lines[index];
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker && !fence) {
      fence = marker[1];
      shell = /^(?:sh|shell|bash|zsh)$/.test(marker[2].trim());
    } else if (marker && marker[1].startsWith(fence) && !marker[2].trim()) {
      fence = undefined;
    } else if (fence && shell) {
      const start = index + 1;
      while (/(?<!\\)(?:\\\\)*\\$/.test(line) && index + 1 < lines.length) {
        line = line.slice(0, -1) + lines[++index];
      }
      check(path, start, line);
    } else if (!fence) {
      for (const [, , span] of line.matchAll(/(`+)([^`]+)\1/g)) {
        // Only a code span starting with a command can be an inline invocation.
        if (/^gespann\s+[a-z-]/.test(span)) check(path, index + 1, span, true);
      }
    }
  }
}

if (count === 0) problems.push("No documented Gespann commands were checked.");
if (problems.length) {
  for (const problem of problems) console.error(problem);
  process.exitCode = 1;
} else {
  console.log(`Checked ${count} documented commands against the built CLI help.`);
}
