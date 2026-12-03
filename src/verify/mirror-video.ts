import { readFileSync, writeFileSync } from "node:fs";
import { MIRROR_LAYOUT_HEARTBEAT_MS, type DisplayLayout, type LayoutEvent } from "./mirror.ts";

const FPS = 5;
// Many consecutive layouts (e.g. continuous window dragging) can make the
// FFmpeg graph expensive. Keep the overview for such a track.
const MAX_SEGMENTS = 48;

export interface VideoTile { id: string; w: number; h: number }
interface Segment { first: number; crop: string | null }

function timeline(file: string): LayoutEvent[] {
  try {
    return readFileSync(file, "utf8").trim().split("\n").map((row) => {
      const event = JSON.parse(row) as LayoutEvent;
      if (!Number.isFinite(event.at)) throw new Error("Invalid layout timestamp");
      return event;
    }).sort((a, b) => a.at - b.at);
  } catch {
    // A missing or broken timeline cannot establish which geometry was valid.
    return [];
  }
}

function recordedCrop(display: DisplayLayout | null, id: string, width: number, height: number): string | null {
  const sw = display?.screen?.w, sh = display?.screen?.h;
  if (!sw || !sh || !Number.isFinite(sw) || !Number.isFinite(sh) || sw < 16 || sh < 16 || !Array.isArray(display?.frames)) return null;
  const rect = display.frames.find((frame) => frame?.id === id);
  if (!rect || ![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite)) return null;
  const scaleX = width / sw, scaleY = height / sh;
  const left = Math.round(rect.x * scaleX), right = Math.round((rect.x + rect.w) * scaleX);
  const top = Math.round(rect.y * scaleY), bottom = Math.round((rect.y + rect.h) * scaleY);
  if (left < 0 || top < 0 || right > width || bottom > height || right - left < 2 || bottom - top < 2) return null;
  return `crop=${right - left}:${bottom - top}:${left}:${top}:exact=1,`;
}

function filterGraph({ id, w, h }: VideoTile, track: Segment[]): string {
  const fit = (crop: string | null) => crop
    ? `${crop}scale=${w}:${h},setsar=1`
    : `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
  const input = `[${id}-in]fps=${FPS}:start_time=0:round=up`;
  if (track.length === 1) return `${input},${fit(track[0]!.crop)}[${id}-out]`;
  const labels = track.map((_, i) => `[${id}-raw-${i}]`);
  const cuts = track.map((_, i) => `[${id}-cut-${i}]`);
  return [
    `${input},split=${track.length}${labels.join("")}`,
    ...track.map(({ first, crop }, i) => {
      const next = track[i + 1];
      return `${labels[i]}trim=start_frame=${first}${next ? `:end_frame=${next.first}` : ""},${fit(crop)},setpts=PTS-STARTPTS${cuts[i]}`;
    }),
    `${cuts.join("")}concat=n=${track.length}:v=1:a=0,setpts=N/(${FPS}*TB)[${id}-out]`,
  ].join(";");
}

/** Plan the cut from metadata only. The recorder's epoch is the first input frame, in seconds. */
export function trackMirrorVideo(timelineFile: string, clockFile: string, prefix: string, from: number, length: number, width: number, height: number, tiles: VideoTile[]): void {
  if (![width, height].every((n) => Number.isInteger(n) && n >= 2)) throw new Error("Missing recording dimensions");
  let epoch = NaN;
  try { epoch = Number(readFileSync(clockFile, "utf8").trim()); } catch { /* older recorders have no clock */ }
  const events = epoch > 0 && Number.isFinite(epoch) ? timeline(timelineFile) : [];
  const end = Math.ceil(length * FPS);
  for (const tile of tiles) {
    const changes = new Map<number, string | null>([[0, null]]);
    const index = (at: number) => Math.max(0, Math.ceil((at / 1000 - epoch - from) * FPS));
    for (const [i, event] of events.entries()) {
      const first = index(event.at);
      if (first >= end) break;
      changes.set(first, recordedCrop(event.display, tile.id, width, height));
      // A closed or crashed browser may never send a visibility event.
      const until = event.at + 2 * MIRROR_LAYOUT_HEARTBEAT_MS;
      if (until < (events[i + 1]?.at ?? Infinity) && index(until) < end) changes.set(index(until), null);
    }
    let track: Segment[] = [];
    for (const [first, crop] of changes) {
      if (!track.length || track.at(-1)?.crop !== crop) track.push({ first, crop });
    }
    if (track.length > MAX_SEGMENTS) track = [{ first: 0, crop: null }];
    writeFileSync(`${prefix}-${tile.id}.filter`, filterGraph(tile, track));
    if (track.some(({ crop }) => crop === null)) writeFileSync(`${prefix}-${tile.id}.overview`, "");
  }
}
