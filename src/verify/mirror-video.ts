import { spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { VIDEO_TAG } from "./mirror.ts";
import { VIEWPORTS } from "./viewports.ts";

const FPS = 5;


interface Rect { x: number; y: number; w: number; h: number }
interface Span { first: number; end: number; rect: Rect }

/** Locate both tags of each complete tile on a half-resolution frame. The color sequence lets us
 * reject app pixels of the same color. The tags sit just outside the iframe, including its outline. */
function regions(rgb: Buffer, width: number, height: number): (Rect | undefined)[] {
  const starts: ({ x: number; y: number } | undefined)[] = [];
  const ends: typeof starts = [];
  const is = (x: number, y: number, color: readonly number[]) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return false;
    const i = (y * width + x) * 3;
    return Math.abs(rgb[i]! - color[0]!) < 48 && Math.abs(rgb[i + 1]! - color[1]!) < 48 && Math.abs(rgb[i + 2]! - color[2]!) < 48;
  };
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const i = (y * width + x) * 3;
      const r = rgb[i]!, g = rgb[i + 1]!, b = rgb[i + 2]!;
      const start = r > 202 && g < 78 && b > 187;
      if (!start && !(r < 73 && g > 192 && b > 172)) continue;
      const anchor = start ? VIDEO_TAG.first : VIDEO_TAG.last;
      const other = start ? VIDEO_TAG.last : VIDEO_TAG.first;
      let left = x, top = y, right = x + 1, bottom = y + 1;
      while (x - left < 24 && is(left - 1, y, anchor)) left--;
      while (y - top < 24 && is(x, top - 1, anchor)) top--;
      while (right - left < 25 && is(right, y, anchor)) right++;
      while (bottom - top < 25 && is(x, bottom, anchor)) bottom++;
      const w = right - left, h = bottom - top;
      if (w < 4 || h < 4 || w > 24 || h > 24 || Math.abs(w - h) > 3) continue;
      const cy = top + Math.floor(h / 2);
      // The lossy source can erode a pixel from the first cell without changing
      // the pitch. Locate the third cell near its predicted center.
      const expected = left + Math.floor(2.5 * h);
      const center = [0, 1, -1, 2, -2, 3, -3, 4, -4].map((shift) => expected + shift).find((at) => is(at, cy, other));
      if (center === undefined) continue;
      const middle = Math.round((left + w / 2 + center) / 2);
      const id = VIDEO_TAG.colors.findIndex((color) => is(middle, cy, color));
      if (id < 0) continue;
      let edge = center + 1;
      while (edge - center < 24 && is(edge, cy, other)) edge++;
      if (start) starts[id] = { x: 2 * edge, y: 2 * bottom };
      else ends[id] = { x: 2 * left, y: 2 * top };
    }
  }
  return VIEWPORTS.map((v, i) => {
    const a = starts[i], b = ends[i];
    if (!a || !b) return;
    // Color conversion at the edges can hide one sample. Stay inside the app by one
    // sample and reject mismatches (e.g. a window partially covering a tile).
    const x = b.x + 2, y = a.y + 2, w = a.x - x - 2, h = b.y - y - 2;
    if (w < 16 || h < 16 || Math.abs(w - h * v.width / v.height) > 12) return;
    return { x, y, w, h };
  });
}

export interface VideoTile { id: string; w: number; h: number }

/** Analyze the same 5 fps and seek window used by the FFmpeg filters. A frame with no two
 * corners is dropped from that tile's video, such as when the tester switches tabs. */
export async function trackMirrorVideo(raw: string, prefix: string, from: string, length: string, width: number, height: number, tiles: VideoTile[]): Promise<void> {
  const w = Math.floor(width / 2), h = Math.floor(height / 2);
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 32 || h < 32 || w > 4096 || h > 4096) throw new Error("Unsupported mirror recording dimensions");
  const frameBytes = w * h * 3;
  const frame = Buffer.allocUnsafe(frameBytes);
  const spans: Span[][] = VIEWPORTS.map(() => []);
  for (const { id } of tiles) {
    rmSync(`${prefix}-${id}.filter`, { force: true });
  }
  const scan = spawn("ffmpeg", [
    "-nostdin", "-v", "error", "-ss", from, ...(length === "-" ? [] : ["-t", length]), "-i", raw, "-an",
    "-vf", `fps=${FPS},scale=${w}:${h}:flags=area`, "-pix_fmt", "rgb24", "-f", "rawvideo", "-threads", "1", "-",
  ], { stdio: ["ignore", "pipe", "inherit"] });
  const closed = once(scan, "close");
  let used = 0, n = 0;
  try {
    for await (const chunk of scan.stdout as AsyncIterable<Buffer>) {
      let offset = 0;
      while (offset < chunk.length) {
        const copied = chunk.copy(frame, used, offset, offset + frameBytes - used);
        used += copied;
        offset += copied;
        if (used !== frameBytes) continue;
        regions(frame, w, h).forEach((rect, i) => {
          if (!rect) return;
          const timeline = spans[i]!;
          const last = timeline.at(-1);
          if (last?.end === n && last.rect.x === rect.x && last.rect.y === rect.y && last.rect.w === rect.w && last.rect.h === rect.h) last.end++;
          else timeline.push({ first: n, end: n + 1, rect });
        });
        used = 0;
        n++;
      }
    }
    if ((await closed)[0] !== 0 || used !== 0) throw new Error("FFmpeg could not read the mirror recording");
  } finally {
    if (scan.exitCode === null) scan.kill();
  }

  for (const tile of tiles) {
    const track = spans[VIEWPORTS.findIndex((v) => v.id === tile.id)] ?? [];
    if (!track.length) continue;
    const labels = track.map((_, i) => `[${tile.id}-raw-${i}]`);
    const segments = track.map(({ first, end, rect }, i) =>
      `${labels[i]}trim=start_frame=${first}:end_frame=${end},crop=${rect.w}:${rect.h}:${rect.x}:${rect.y}:exact=1,scale=${tile.w}:${tile.h},setsar=1,setpts=PTS-STARTPTS[${tile.id}-cut-${i}]`);
    const cuts = track.map((_, i) => `[${tile.id}-cut-${i}]`).join("");
    // Each segment uses a fixed-size crop. Changing a crop filter's output size at
    // runtime can stall the following scale filter on FFmpeg 5.1.
    writeFileSync(`${prefix}-${tile.id}.filter`, [
      `[${tile.id}-in]fps=${FPS},split=${track.length}${labels.join("")}`,
      ...segments,
      `${cuts}concat=n=${track.length}:v=1:a=0,setpts=N/(${FPS}*TB)[${tile.id}-out]`,
    ].join(";"));
  }
}
