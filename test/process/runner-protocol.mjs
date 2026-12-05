// Drive the installed CLI with the same prepare/finish contract the worker uses. Tests can
// point TEST_ORCHESTRATOR and TEST_GESPANN_SERVER_BIN at independently built releases.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  // A runner that announces protocol 2 in prepare is asked for its facts (`--facts`), as the worker does.
  const facts = JSON.parse(prepare.split("\n").at(-1)).protocol === 2;
  const finish = await invoke("finish", ...(facts ? ["--facts"] : []));
  const receipt = join(root, "work", "facts.json");
  return { prepare, finish, result: readFileSync(join(root, "work", "result.json")), facts: existsSync(receipt) ? readFileSync(receipt) : null };
}
