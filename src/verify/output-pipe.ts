import { spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { filteredOutput } from "./output-stream.ts";

const [, , file, command, ...names] = process.argv;
const seed = process.env.GESPANN_OUTPUT_SEED;
delete process.env.GESPANN_OUTPUT_SEED;
const child = spawn("bash", ["-c", `exec 2>&1\n${command}`], { stdio: ["ignore", "pipe", "ignore"] });
const exited = once(child, "exit");
const values = names.map((name) => process.env[name] ?? "");
await pipeline(filteredOutput(child.stdout.setEncoding("utf8") as AsyncIterable<string>, values, seed), createWriteStream(file as string, { flags: "a" }));

const [code, signal] = await exited as [number | null, NodeJS.Signals | null];
if (signal) process.kill(process.pid, signal);
else process.exitCode = code ?? 1;
