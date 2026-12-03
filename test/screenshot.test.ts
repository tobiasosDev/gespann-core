import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MARKER } from "../src/verify/mirror.ts";

test("a mirror screenshot uses one frame and falls back when the frame cannot be cut", () => {
  const root = mkdtempSync(join(tmpdir(), "gespann-shot-"));
  try {
    for (const dir of ["work", "out", "bin"]) mkdirSync(join(root, dir));
    const shot = join(root, "out", "page.png");
    const crop = "page.size-phone-s.png";
    const calls = join(root, "calls");
    const rgb = Buffer.alloc(100 * 60 * 3);
    MARKER.forEach((color, i) => rgb.set(color, i * 3));
    writeFileSync(join(root, "work", "frame"), rgb);
    writeFileSync(join(root, "work", "mirror-layout.json"), JSON.stringify({
      dpr: 1, frames: [{ id: "phone-s", x: 3, y: 8, w: 30, h: 40 }],
    }));
    writeFileSync(join(root, "bin", "import"), `#!/bin/bash
echo fallback >> "$SHOT_ROOT/calls"
printf fallback > "\${@: -1}"
`, { mode: 0o755 });
    writeFileSync(join(root, "bin", "ffmpeg"), `#!/bin/bash
if [[ "$*" == *x11grab* ]]; then
  echo capture >> "$SHOT_ROOT/calls"
  echo "Video: rawvideo, rgb24, 100x60 " >&2
  cat "$SHOT_ROOT/work/frame"
else
  echo encode >> "$SHOT_ROOT/calls"
  printf crop > "\${@: -1}"
  if [[ "$BROKEN" == 1 ]]; then exit 1; fi
  for file in "$@"; do
    if [[ "$file" == *.tmp.png ]]; then printf mirror > "$file"; fi
  done
fi
`, { mode: 0o755 });
    const run = (broken = false) => {
      writeFileSync(calls, "");
      const cli = `import { screenshot } from "./src/verify/run.ts";
Object.defineProperty(process, "platform", { value: "linux" });
if (!screenshot(process.argv[1])) process.exit(1);`;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", cli, shot], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, SHOT_ROOT: root, BROKEN: broken ? "1" : "0" },
      });
      assert.equal(result.status, 0, result.stderr);
      return readFileSync(calls, "utf8").trim().split("\n");
    };
    assert.deepEqual(run(), ["capture", "encode"]);
    assert.equal(readFileSync(shot, "utf8"), "mirror");
    assert.equal(readFileSync(join(root, "out", crop), "utf8"), "crop");

    assert.deepEqual(run(true), ["capture", "encode", "fallback"]);
    assert.equal(readFileSync(shot, "utf8"), "fallback");
    assert.deepEqual(readdirSync(join(root, "out")), ["page.png"]);

    rgb.fill(0);
    writeFileSync(join(root, "work", "frame"), rgb);
    assert.deepEqual(run(), ["capture", "fallback"]);

    writeFileSync(join(root, "out", crop), "old");
    rmSync(join(root, "work", "mirror-layout.json"));
    assert.deepEqual(run(), ["fallback"]);
    assert.deepEqual(readdirSync(join(root, "out")), ["page.png"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
