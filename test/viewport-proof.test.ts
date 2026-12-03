import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { mirrorCanvas, startMirror } from "../src/verify/mirror.ts";
import { MIRROR_CROPS, MIRROR_LAYOUT, sizeFile, type Crops } from "../src/verify/sizes.ts";
import { viewportsOf } from "../src/verify/viewports.ts";

test("foreground mirror crops include the right edge of every viewport on bare Xvfb", { timeout: 30_000 }, async (t) => {
  const tools = spawnSync("sh", ["-c", "command -v Xvfb && command -v xdpyinfo && command -v chromium && command -v ffmpeg"]);
  if (tools.status !== 0) return t.skip("requires the Linux fixture's Xvfb, xdpyinfo, Chromium and ffmpeg");

  const dir = mkdtempSync(join(tmpdir(), "gespann-foreground-"));
  const { DISPLAY, PATH } = process.env;
  const xvfb = spawn("Xvfb", ["-displayfd", "1", "-screen", "0", "2363x1352x24", "-nolisten", "tcp"], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => {
    xvfb.kill();
    if (DISPLAY === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = DISPLAY;
    if (PATH === undefined) delete process.env.PATH;
    else process.env.PATH = PATH;
    rmSync(dir, { force: true, recursive: true });
  });
  const [display] = await once(xvfb.stdout, "data", { signal: AbortSignal.timeout(5000) }) as [Buffer];
  process.env.DISPLAY = `:${display.toString().trim()}`;
  process.env.PATH = [dir, PATH].join(delimiter);
  const bin = new URL("../src/bin.ts", import.meta.url);
  writeFileSync(join(dir, "gespann"), `#!/usr/bin/env node\nimport ${JSON.stringify(bin.href)};\n`, { mode: 0o700 });
  mkdirSync(join(dir, "out"));
  mkdirSync(join(dir, "work"));

  const app = createServer((_, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end('<!doctype html><style>html{background:rgb(43,172,102)}</style><h1>Proof</h1>');
  }).listen(0, "127.0.0.1");
  t.after(() => app.close());
  await once(app, "listening");
  const viewports = viewportsOf("phone-s,desktop-l");
  const mirror = await startMirror({
    target: `http://127.0.0.1:${(app.address() as AddressInfo).port}`,
    viewports,
    layout: join(dir, "work", MIRROR_LAYOUT),
  });
  t.after(() => mirror.close());
  const fixture = new URL("../.gespann/viewport-proof.mjs", import.meta.url);
  const { captureMirror } = await import(fixture.href);
  const shot = join(dir, "out", "screen.png");
  await captureMirror(mirror.url, "/", shot, mirrorCanvas(viewports), viewports.map(({ name, width, height }) => ({
    label: `${name} ${width}x${height}`,
    width,
    height,
  })), true);

  const { frames } = JSON.parse(readFileSync(join(dir, "work", MIRROR_CROPS), "utf8")) as Crops;
  assert.deepEqual(frames.map(({ id, w, h }) => ({ id, w, h })), viewports.map(({ id, width, height }) => ({ id, w: width, h: height })));
  for (const { id, width, height } of viewports) {
    const pixel = execFileSync("ffmpeg", [
      "-v", "error", "-i", sizeFile(shot, id), "-frames:v", "1",
      "-vf", `crop=1:1:${width - 12}:${Math.floor(height / 2)}`, "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    ]);
    assert.deepEqual([...pixel], [43, 172, 102], `${id} shows the page at its right edge`);
  }
});
