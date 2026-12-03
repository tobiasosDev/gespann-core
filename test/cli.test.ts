import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("the CLI explains unknown commands and missing recipes", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "gespann-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
  const cli = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: "utf8" });
  assert.match(cli("recpie").stderr, /unknown command recpie/);
  assert.equal(spawnSync("git", ["init", "--quiet"], { cwd }).status, 0);
  assert.match(cli("recipe").stderr, /create.*\.gespann\/verify\.yml.*docs\/recipe\.md/i);
});

test("lite shows subcommand help and rejects mistakes before Docker runs", async () => {
  const { main, parseArgs } = await import("../src/cli.ts");
  assert.equal(parseArgs(["lite", "start", "--source=https://example.com/core.git#ref=main"]).flags.source, "https://example.com/core.git#ref=main");
  for (const [args, message] of [
    [["start", "--port"], /--port requires a value/],
    [["start", "--unknown", "123"], /unknown option --unknown/],
    [["start", "--root="], /--root requires a value/],
    [["start", "--build=no"], /--build does not take a value/],
    [["status", "--port=4000"], /unknown option --port/],
    [["logs", "--tail=all"], /--tail requires a non-negative integer/],
    [["start", "unexpected"], /unexpected argument unexpected/],
  ] as const) {
    await assert.rejects(main(["lite", ...args]), message);
  }
  const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
  const help = spawnSync(process.execPath, [bin, "lite", "start", "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /gespann lite start.*--port/);
  assert.doesNotMatch(help.stdout, /verify prepare/);
});
