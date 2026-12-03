import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MARKER } from "../src/verify/mirror.ts";

test("mirror screenshots use one frame and preserve old images when all capture tools fail", () => {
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
if [[ "$FAIL_FALLBACK" == 1 ]]; then exit 1; fi
`, { mode: 0o755 });
    // A successful exit without a file must not reuse a partial image from a previous try.
    writeFileSync(join(root, "bin", "scrot"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    for (const tool of ["xwd", "convert"]) {
      writeFileSync(join(root, "bin", tool), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
    }
    writeFileSync(join(root, "bin", "ffmpeg"), `#!/bin/bash
if [[ "$*" == *x11grab* && "$*" == *rawvideo* ]]; then
  echo capture >> "$SHOT_ROOT/calls"
  echo "Video: rawvideo, rgb24, 100x60 " >&2
  cat "$SHOT_ROOT/work/frame"
elif [[ "$*" == *-filter_complex* ]]; then
  echo encode >> "$SHOT_ROOT/calls"
  if [[ "$BROKEN" == 1 ]]; then
    printf partial > "\${@: -1}"
    exit 1
  fi
  printf crop > "\${@: -1}"
  for file in "$@"; do
    if [[ "$file" == *.tmp.png ]]; then printf mirror > "$file"; fi
  done
else
  exit 1
fi
`, { mode: 0o755 });
    const run = (broken = false, failFallback = false) => {
      writeFileSync(calls, "");
      const cli = `import { screenshot } from "./src/verify/run.ts";
Object.defineProperty(process, "platform", { value: "linux" });
if (!screenshot(process.argv[1])) process.exit(1);`;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", cli, shot], {
        encoding: "utf8",
        env: {
          ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, SHOT_ROOT: root,
          BROKEN: broken ? "1" : "0", FAIL_FALLBACK: failFallback ? "1" : "0",
        },
      });
      assert.equal(result.status, failFallback ? 1 : 0, result.stderr);
      return readFileSync(calls, "utf8").trim().split("\n");
    };
    writeFileSync(join(root, "out", "page.size-old.png"), "old");
    assert.deepEqual(run(), ["capture", "encode"]);
    assert.deepEqual(readdirSync(join(root, "out")), ["page.png", crop].sort());
    assert.equal(readFileSync(shot, "utf8"), "mirror");
    assert.equal(readFileSync(join(root, "out", crop), "utf8"), "crop");

    assert.deepEqual(run(true, true), ["capture", "encode", "fallback"]);
    assert.deepEqual(readdirSync(join(root, "out")), ["page.png", crop].sort());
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
