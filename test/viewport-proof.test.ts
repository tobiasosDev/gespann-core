import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { mirrorCanvas, startMirror } from "../src/verify/mirror.ts";
import { MIRROR_CROPS, MIRROR_LAYOUT, sizeFile, type Crops } from "../src/verify/sizes.ts";
import { viewportsOf } from "../src/verify/viewports.ts";

test("viewport proofs keep all four frames on a 2169×2160 Xvfb display", { timeout: 60_000 }, async (t) => {
  const tools = spawnSync("sh", ["-c", "command -v Xvfb && command -v xdpyinfo && command -v chromium && command -v ffmpeg"]);
  if (tools.status !== 0) {
    const reason = "requires Xvfb, xdpyinfo, Chromium and ffmpeg";
    if (process.env.GESPANN_REQUIRE_VIEWPORT_PROOF === "1") assert.fail(reason);
    return t.skip(reason);
  }

  const dir = mkdtempSync(join(tmpdir(), "gespann-foreground-"));
  const { DISPLAY, PATH } = process.env;
  const xvfb = spawn("Xvfb", ["-displayfd", "1", "-screen", "0", "2169x2160x24", "-nolisten", "tcp"], { stdio: ["ignore", "pipe", "inherit"] });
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
  const viewports = viewportsOf("phone-s,phone-l,laptop,desktop-l");
  const mirror = await startMirror({
    target: `http://127.0.0.1:${(app.address() as AddressInfo).port}`,
    viewports,
    layout: join(dir, "work", MIRROR_LAYOUT),
  });
  t.after(() => mirror.close());
  const fixture = new URL("../.gespann/viewport-proof.mjs", import.meta.url);
  const { captureMirror } = await import(fixture.href);
  const shot = join(dir, "out", "screen.png");
  const raw = join(dir, "recording.mp4");
  await captureMirror(mirror.url, "/", shot, mirrorCanvas(viewports), viewports.map(({ name, width, height }) => ({
    label: `${name} ${width}x${height}`,
    width,
    height,
  })), true, async (send: (method: string, params: object) => Promise<{ windowId: number }>) => {
    const recorder = spawn("ffmpeg", [
      "-nostdin", "-v", "error", "-f", "x11grab", "-draw_mouse", "0", "-framerate", "5", "-i", process.env.DISPLAY!,
      "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-preset", "veryfast", "-threads", "2",
      "-crf", "26", "-pix_fmt", "yuv420p", raw,
    ], { stdio: ["ignore", "ignore", "inherit"] });
    const recorded = once(recorder, "exit");
    try {
      await delay(1600);
      const { windowId } = await send("Browser.getWindowForTarget", {});
      await send("Browser.setWindowBounds", { windowId, bounds: { left: 120, top: 80, width: 1500, height: 1200 } });
      await send("Runtime.evaluate", { expression: `gespannMirror.frames.forEach(({ el }) => {
        el.contentDocument.documentElement.style.background = "rgb(206,84,49)";
      })` });
      await delay(1800);
    } finally {
      recorder.kill("SIGTERM");
      const [status] = await recorded;
      assert.equal(status, 255); // ffmpeg finishes the MP4 on SIGTERM.
    }
  });

  const { frames } = JSON.parse(readFileSync(join(dir, "work", MIRROR_CROPS), "utf8")) as Crops;
  assert.equal(frames.length, viewports.length);
  for (const { id, w, h } of frames) {
    const pixel = execFileSync("ffmpeg", [
      "-v", "error", "-i", sizeFile(shot, id), "-frames:v", "1",
      "-vf", `crop=1:1:${w - 12}:${Math.floor(h / 2)}`, "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    ]);
    assert.deepEqual([...pixel], [43, 172, 102], `${id} shows the page at its right edge in the still`);
  }
  const desktop = frames.find((frame) => frame.id === "desktop-l")!;
  const rightEdge = execFileSync("ffmpeg", [
    "-v", "error", "-i", raw, "-vf", `format=rgb24,crop=1:1:${desktop.x + desktop.w - 12}:${desktop.y + Math.floor(desktop.h / 2)}`,
    "-f", "rawvideo", "-",
  ]);
  assert.ok(rightEdge[1]! > 140 && rightEdge.at(-2)! < 50, `the fixed screenshot crop loses the desktop's right edge after resize (first ${[...rightEdge.subarray(0,3)]}, last ${[...rightEdge.subarray(-3)]})`);
  const prefix = join(dir, "work", "mirror-video");
  execFileSync("gespann", ["mirror-video-tracks", raw, prefix, "0", "-", "2168", "2160",
    ...frames.map(({ id, w, h }) => `${id}:${w & ~1}:${h & ~1}`),
  ]);
  for (const { id, w, h } of frames) {
    const filter = readFileSync(`${prefix}-${id}.filter`, "utf8");
    const pixels = execFileSync("ffmpeg", [
      "-v", "error", "-i", raw, "-filter_complex", `[0:v]null[${id}-in];${filter};[${id}-out]format=rgb24,crop=1:1:${(w & ~1) - 8}:${h >> 1}[edge]`,
      "-map", "[edge]", "-fps_mode", "vfr", "-f", "rawvideo", "-",
    ], { timeout: 20_000 });
    assert.equal(pixels.length, rightEdge.length, `${id} has a full view on every recorded frame`);
    let before = 0, after = 0;
    for (let i = 0; i < pixels.length; i += 3) {
      const r = pixels[i]!, g = pixels[i + 1]!;
      if (g > 145 && r < 65) before++;
      else if (r > 175 && g < 115) after++;
      else assert.fail(`${id} loses its right edge at frame ${i / 3}: ${[...pixels.subarray(i, i + 3)]}`);
    }
    assert.ok(before >= 4 && after >= 4, `${id} shows both page colors across the two layouts (${before}, ${after})`);
  }
});
