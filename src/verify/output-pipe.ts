import { createWriteStream, openSync, writeSync, closeSync, mkdtempSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { filteredOutput } from "./output-stream.ts";

// A background command's output on its way to its log (`loggedCommand` in run.ts): stdin, filtered, to stdout.
// The values come from the environment by name; a private key's long continuation goes to a private file beside the log.
// Teardown signals it only after the end of the output (stopGroups in run.ts); a SIGTERM to the whole group does not end it either.
process.on("SIGTERM", () => {});
const [, , file, ...names] = process.argv;
const seed = process.env.GESPANN_OUTPUT_SEED;
delete process.env.GESPANN_OUTPUT_SEED;
const values = names.map((name) => process.env[name] ?? "");
let privateFd: number | undefined;
function keepPrivate(text: string) {
  privateFd ??= openSync(mkdtempSync(file + ".private-") + "/continuation", "wx", 0o600);
  writeSync(privateFd, text);
}
try {
  await pipeline(filteredOutput(process.stdin.setEncoding("utf8") as AsyncIterable<string>, values, seed, keepPrivate), createWriteStream("", { fd: 1 }));
} finally {
  if (privateFd !== undefined) closeSync(privateFd);
}
