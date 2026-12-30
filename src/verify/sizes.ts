import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { MARKER, type MirrorLayout, parseLayout } from "./mirror.ts";

/**
 * Each screen size cut out of the mirror's screenshots and video, so a reviewer sees every size on
 * its own and large enough. The mirror page writes where its frames sit (`work/mirror-layout.json`);
 * `gespann shot` finds the page on the screen by its marker, saves `<shot>.size-<id>.png` per size
 * and the frames' place on the screen (`work/mirror-crops.json`) for older workers. Videos
 * use the display geometry recorded separately by the mirror (mirror-video.ts).
 */
export const MIRROR_LAYOUT = "mirror-layout.json";
export const MIRROR_CROPS = "mirror-crops.json";

/** A frame's place on the screen, in screen pixels. */
export interface Crop {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Crops {
  screen: { w: number; h: number };
  frames: Crop[];
}

/** `checkout.png` cut to the size `phone-s`: `checkout.size-phone-s.png`. */
export function sizeFile(file: string, id: string): string {
  const dot = file.lastIndexOf(".");
  return dot > 0 ? `${file.slice(0, dot)}.size-${id}${file.slice(dot)}` : `${file}.size-${id}`;
}

/** A cut-out of one size: the file it was cut from and the size. */
export function sizeOfFile(file: string): { from: string; id: string } | null {
  const m = /^(.+)\.size-([a-z0-9-]+)(\.[a-z0-9]+)$/i.exec(file);
  return m ? { from: `${m[1]}${m[3]}`, id: m[2] as string } : null;
}

/** The marker's first pixel on a raw RGB screen, or null when the mirror is not on screen. */
export function findMarker(rgb: Uint8Array, width: number, height: number): { x: number; y: number } | null {
  const near = (i: number, c: readonly number[]) => Math.abs((rgb[i] ?? -99) - (c[0] ?? 0)) <= 3 && Math.abs((rgb[i + 1] ?? -99) - (c[1] ?? 0)) <= 3 && Math.abs((rgb[i + 2] ?? -99) - (c[2] ?? 0)) <= 3;
  const first = MARKER[0] as readonly number[];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x + MARKER.length <= width; x++) {
      const i = (y * width + x) * 3;
      if (near(i, first) && MARKER.every((c, k) => near(i + k * 3, c))) return { x, y };
    }
  }
  return null;
}

/** Each frame of the layout on the screen, from where the page's top left corner sits; frames off the screen drop out. */
export function cropsOf(layout: MirrorLayout, origin: { x: number; y: number }, screen: { w: number; h: number }): Crop[] {
  const out: Crop[] = [];
  for (const f of layout.frames) {
    const x = Math.max(0, Math.round(origin.x + f.x * layout.dpr));
    const y = Math.max(0, Math.round(origin.y + f.y * layout.dpr));
    const w = Math.min(screen.w - x, Math.round(f.w * layout.dpr));
    const h = Math.min(screen.h - y, Math.round(f.h * layout.dpr));
    if (w >= 16 && h >= 16) out.push({ id: f.id, x, y, w, h });
  }
  return out;
}

/** `WxH` of the first video stream in ffmpeg's log. */
export function streamSize(log: string): { w: number; h: number } | null {
  const m = /Video: .*?, (\d{2,5})x(\d{2,5})[\s,[]/.exec(log);
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
}

/** Removes crops from a replaced screenshot that the new capture did not produce. */
export function removeStaleSizeCrops(file: string, names: string[] = []): void {
  const out = dirname(file);
  const name = basename(file);
  for (const old of readdirSync(out)) {
    if (sizeOfFile(old)?.from === name && !names.includes(old)) rmSync(join(out, old), { force: true });
  }
}

/** The whole screen as raw RGB. */
export function grabScreen(display: string): { rgb: Buffer; w: number; h: number } | null {
  const grab = spawnSync("ffmpeg", ["-nostdin", "-hide_banner", "-f", "x11grab", "-i", display, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], {
    env: { ...process.env, DISPLAY: display },
    maxBuffer: 128 * 1024 * 1024,
    timeout: 20_000,
  });
  const screen = streamSize(grab.stderr?.toString() ?? "");
  return grab.status === 0 && screen && grab.stdout.length === screen.w * screen.h * 3 ? { rgb: grab.stdout, ...screen } : null;
}

/** Captures the mirror once for the full screenshot and every crop. False asks the caller to take a normal screenshot. */
export function cutSizes(file: string, display: string, stage: string): boolean {
  const full = resolve(file);
  const out = dirname(full);
  const name = basename(full);
  const work = join(out, "..", "work");
  const layoutFile = join(work, MIRROR_LAYOUT);
  if (!existsSync(layoutFile)) return false;
  const layout = parseLayout(readFileSync(layoutFile, "utf8"));
  if (!layout?.frames.length) return false;
  const grab = grabScreen(display);
  if (!grab) return false;
  const screen = { w: grab.w, h: grab.h };
  const origin = findMarker(grab.rgb, screen.w, screen.h);
  if (!origin) return false;
  const crops = cropsOf(layout, origin, screen);
  if (!crops.length) return false;
  const names = crops.map((c) => sizeFile(name, c.id));
  const filter = `[0]split=${crops.length + 1}[all]${crops.map((_, i) => `[s${i}]`).join("")};${crops.map((c, i) => `[s${i}]crop=${c.w}:${c.h}:${c.x}:${c.y}[c${i}]`).join(";")}`;
  const stagedFull = join(stage, "full.tmp.png");
  const args = ["-nostdin", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${screen.w}x${screen.h}`, "-i", "-", "-filter_complex", filter, "-map", "[all]", "-frames:v", "1", stagedFull];
  names.forEach((n, i) => args.push("-map", `[c${i}]`, "-frames:v", "1", join(stage, n)));
  const cut = spawnSync("ffmpeg", args, { input: grab.rgb, timeout: 20_000 });
  if (cut.status !== 0 || !existsSync(stagedFull) || names.some((n) => !existsSync(join(stage, n)))) return false;
  renameSync(stagedFull, full);
  for (const n of names) renameSync(join(stage, n), join(out, n));
  removeStaleSizeCrops(full, names);
  // Kept for workers that still cut recordings using the screenshot coordinates.
  writeFileSync(join(work, MIRROR_CROPS), `${JSON.stringify({ screen, frames: crops } satisfies Crops)}\n`);
  return true;
}
