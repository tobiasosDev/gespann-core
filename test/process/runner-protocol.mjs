// Drive the installed CLI with the same prepare/finish contract the worker uses.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { listen } from "./child.mjs";

export async function runnerProtocol(t, verdict, image, run) {
  const root = mkdtempSync(join(tmpdir(), "runner-protocol-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const url = await listen(t, () => ({ body: { ok: true } }));
  const path = join(root, "recipe.yml");
  writeFileSync(path, `version: 1\ntrigger: { paths: ["**"] }\nenv: { up: "true", down: "true", url: "${url}" }\naccess:\n  - { name: TEST_VALUE, about: fixture, paths: ["**"] }\n`);
  const args = ["--dir", root, "--recipe", path, "--run", run, "--head", "a".repeat(40), "--base", "b".repeat(40), "--pr", "7"];
  const cli = fileURLToPath(new URL("../../src/bin.ts", import.meta.url));
  const invoke = async (sub, ...extra) => (await promisify(execFile)(process.execPath, [cli, "verify", sub, ...args, ...extra], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, TEST_VALUE: "PASS" },
  })).stdout.trim();
  const prepare = await invoke("prepare");
  writeFileSync(join(root, "out", verdict.proof[0]), image);
  writeFileSync(join(root, "out", "verdict.json"), JSON.stringify(verdict));
  // This checkout's runner announces protocol 2 and writes facts.json when asked with --facts.
  const finish = await invoke("finish", "--facts");
  return { prepare, finish, result: readFileSync(join(root, "work", "result.json")), facts: readFileSync(join(root, "work", "facts.json")) };
}
