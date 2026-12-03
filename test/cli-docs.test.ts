import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(new URL("../scripts/check-cli-docs.mjs", import.meta.url));
const source = new URL("../src/cli.ts", import.meta.url).href;

function check(t: TestContext, markdown: string) {
  const cwd = mkdtempSync(join(tmpdir(), "gespann-cli-docs-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "dist"));
  mkdirSync(join(cwd, "docs"));
  writeFileSync(join(cwd, "dist", "cli.js"), `export { main, parseArgs } from ${JSON.stringify(source)};`);
  writeFileSync(join(cwd, "dist", "bin.js"), 'import { main } from "./cli.js"; await main(process.argv.slice(2));');
  writeFileSync(join(cwd, "README.md"), markdown);
  return spawnSync(process.execPath, [checker], { cwd, encoding: "utf8" });
}

test("checks the longest documented command and falls back to the parent command", (t) => {
  const result = check(t, [
    "`gespann recipe --file example.yml`",
    "`gespann recipe --base main trigger`",
    "`gespann verify prepare|finish`",
    "`gespann verify prompt <tester|setup> --input <file.json>`",
    "`gespann verify prepare --run example --dir work`",
    "`gespann shot --help`",
    "`gespann lite logs [--tail 10]`",
    "`gespann <noreply@example.com>`",
  ].join("\n"));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Checked 7 documented commands/);
});

test("accepts the agent hook listed outside the help command table", (t) => {
  const result = check(t, "Agents call `gespann hook codex stop`.");
  assert.equal(result.status, 0, result.stderr);
});

test("checks only arguments passed to gespann in shell examples", (t) => {
  const result = check(t, [
    "```bash",
    "gespann shot saved.png | another-tool --json",
    "gespann shot 'saved | image.png' && another-tool --json",
    "MODE='some mode' gespann recipe --file='plan --draft.yml' 2>log.txt",
    "gespann shot saved.png 2>&1 | another-tool --json",
    "echo ignored; gespann shot saved.png # don't check --comment",
    "gespann shot saved.png > --output-file",
    "gespann recipe " + "\\",
    "  --file=--example.yml",
    "```",
    "`gespann shot saved.png | another-tool --json`",
  ].join("\n"));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Checked 8 documented commands/);
});

test("rejects unknown command options and options from a different subcommand", (t) => {
  const result = check(t, [
    "```sh",
    "gespann shot saved.png | gespann recipe --typo",
    "gespann verify finish " + "\\",
    "  --data script.sh",
    "```",
  ].join("\n"));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /README\.md:2: "recipe" does not list --typo/);
  assert.match(result.stderr, /README\.md:3: "verify finish" does not list --data/);
});

test("rejects an unknown command in an inline example", (t) => {
  const result = check(t, [
    "`gespann recpie`",
    "`gespann verify prepare|finsih`",
    "`gespann recipe triger`",
    "`gespann recpie --help`",
  ].join("\n"));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /README\.md:1: "recpie" is missing/);
  assert.match(result.stderr, /README\.md:2: "verify finsih" is missing/);
  assert.match(result.stderr, /README\.md:3: "recipe triger" is missing/);
  assert.match(result.stderr, /README\.md:4: "recpie --help" is missing/);
});

test("checks flags before a shell comment with parentheses", (t) => {
  const result = check(t, [
    "```sh",
    "gespann shot example.png --typo # Save the image (optional)",
    "```",
  ].join("\n"));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /README\.md:2: "shot" does not list --typo/);
});

test("fails when no CLI examples were checked", (t) => {
  const result = check(t, "# No examples");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /No documented Gespann commands/);
});
