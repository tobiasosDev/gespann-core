import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const readRelease = (line: string) =>
  spawnSync(process.execPath, ["scripts/read-cli-release.mjs"], {
    input: "# Gespann\n\n## CLI\n\nInstall the CLI.\n\n```bash\n" + line + "\ngespann --help\n```\n",
    encoding: "utf8",
  });

test("the published CLI check uses the README version, independently of the source version", () => {
  const result = readRelease("npm i -g github:tobiasosDev/gespann-core#cli-v0.1.23");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "0.1.23");
});

test("the documented source install can ship before the first prebuilt release", () => {
  const result = readRelease("git clone https://github.com/tobiasosDev/gespann-core.git && (cd gespann-core && npm ci && npm run build)");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
});

test("a malformed install pin fails instead of skipping the published CLI check", () => {
  const result = readRelease("npm i -g github:tobiasosDev/gespann-core#cli-vnext");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /README\.md/);
});
