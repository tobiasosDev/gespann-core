import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { outputFilter } from "./output.ts";

const [, , file, command, ...names] = process.argv;
const child = spawn("bash", ["-c", `exec 2>&1\n${command}`], { stdio: ["ignore", "pipe", "ignore"] });
const exited = once(child, "exit");
const redact = outputFilter(names.map((name) => process.env[name] ?? ""));
const limit = 1024 * 1024;

// Hold a line across pipe chunks. Drop oversized lines and PEM blocks without retaining
// their contents. One process owns the sink so filtering continues after prepare exits.
async function* filtered() {
  let line = "";
  let oversized = false;
  let privateKey = false;
  for await (const chunk of child.stdout.setEncoding("utf8")) {
    const pieces = (chunk as string).split("\n");
    for (const [index, piece] of pieces.entries()) {
      if (index) {
        if (/-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/.test(line)) privateKey = true;
        if (/-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----/.test(line)) {
          yield "[redacted private key]\n";
          privateKey = false;
        } else if (!privateKey) yield oversized ? "[redacted oversized log line]\n" : redact(line) + "\n";
        line = "";
        oversized = false;
      }
      if (line.length + piece.length > limit) oversized = true;
      if (!oversized) line += piece;
    }
  }
  if (oversized) yield "[redacted oversized log line]";
  else if (privateKey || /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/.test(line)) yield "[redacted private key]";
  else if (line) yield redact(line);
}

await pipeline(filtered(), createWriteStream(file as string, { flags: "a" }));

const [code, signal] = await exited as [number | null, NodeJS.Signals | null];
if (signal) process.kill(process.pid, signal);
else process.exitCode = code ?? 1;
