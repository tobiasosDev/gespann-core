import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MIRROR_LAYOUT_HEARTBEAT_MS, type DisplayLayout, type LayoutEvent } from "./mirror.ts";

// Match the worker's 10 fps cap. The selected frames retain their original PTS.
const CAP = "select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.099)'";

export interface VideoTile { id: string; w: number; h: number }
export type Crop = [w: number, h: number, x: number, y: number];
export interface Segment { at: number; crop: Crop | null }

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

function clock(file: string): number {
  try { return Number(readFileSync(file, "utf8").trim()) * 1000; } catch { return NaN; }
}

/** When the recording's first frame was taken, in ms: exact from the recorder's clock file, else the earliest and latest it can be. */
export function epochBounds(file: string, work: string, duration: number): [number, number] | null {
  const exact = clock(file);
  if (Number.isFinite(exact) && exact > 0) return [exact, exact];
  // The first frame is after the start request's sandbox-clock sample.
  // The last frame precedes the stop sample. Subtract the video duration,
  // with 250 ms for the last frame's duration, to bound the first frame above.
  const earliest = clock(join(work, "recording.before"));
  const latest = clock(join(work, "recording.after")) - duration * 1000 + 250;
  return duration > 0 && earliest > 0 && Number.isFinite(latest) && latest >= earliest ? [earliest, latest] : null;
}

function recordedCrop(display: DisplayLayout | null, id: string, width: number, height: number): Crop | null {
  const sw = display?.screen?.w, sh = display?.screen?.h;
  if (!sw || !sh || !Number.isFinite(sw) || !Number.isFinite(sh) || sw < 16 || sh < 16 || !Array.isArray(display?.frames)) return null;
  const rect = display.frames.find((frame) => frame?.id === id);
  if (!rect || ![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite)) return null;
  const scaleX = width / sw, scaleY = height / sh;
  const left = Math.round(rect.x * scaleX), right = Math.round((rect.x + rect.w) * scaleX);
  const top = Math.round(rect.y * scaleY), bottom = Math.round((rect.y + rect.h) * scaleY);
  if (left < 0 || top < 0 || right > width || bottom > height || right - left < 2 || bottom - top < 2) return null;
  return [right - left, bottom - top, left, top];
}

function segments(events: LayoutEvent[], tile: VideoTile, width: number, height: number): Segment[] {
  const track: Segment[] = [];
  function add(at: number, crop: Crop | null) {
    if (track.at(-1)?.crop?.join() !== crop?.join()) track.push({ at, crop });
  }
  for (const [i, event] of events.entries()) {
    add(event.at, recordedCrop(event.display, tile.id, width, height));
    // A closed or crashed browser may never send a visibility event.
    const until = event.at + 2 * MIRROR_LAYOUT_HEARTBEAT_MS;
    if (until < (events[i + 1]?.at ?? Infinity)) add(until, null);
  }
  return track;
}

/**
 * The filters that show `track`, one part of the screen after the other, as a `w` x `h` video. A mirror frame has
 * the video's shape and fills it; with `fit` each part keeps its own shape.
 */
export function cropFilters({ id, w, h }: VideoTile, track: Segment[], width: number, height: number, fit = false): string {
  const overview = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`;
  if (track.length === 1) {
    const crop = track[0]!.crop;
    return `${crop ? `crop=${crop.join(":")}:exact=1,${fit ? overview : `scale=${w}:${h}`}` : overview},setsar=1`;
  }

  // Update one crop at the original presentation time. No split/concat buffers,
  // artificial cadence, or per-frame scan for the panes.
  const cropTarget = `crop@${id}`;
  const scaleTarget = `scale@${id}`;
  const full: Crop = [width, height, 0, 0];
  // Send the scale dimensions explicitly: older filter links retain their initial
  // dimensions even when the crop emits a new frame size.
  const even = (n: number) => Math.max(2, 2 * Math.floor(n / 2));
  const size = (crop: Crop | null) => {
    if (crop && !fit) return [w, h];
    const [cw, ch] = crop ?? full;
    return [even(Math.min(w, h * cw / ch)), even(Math.min(h, w * ch / cw))];
  };
  const commands = track.slice(1).map(({ at, crop }) => {
    const [sw, sh] = size(crop);
    const cuts = (crop ?? full).map((value, i) => `${cropTarget} ${["w", "h", "x", "y"][i]} ${value}`);
    return `${at.toFixed(6)} ${[...cuts, `${scaleTarget} w ${sw}`, `${scaleTarget} h ${sh}`].join(",")}`;
  }).join(";");
  const initial = track[0]!.crop;
  const [sw, sh] = size(initial);
  const pad = `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:eval=frame`;
  return `sendcmd=c='${commands}',${cropTarget}=${(initial ?? full).join(":")}:exact=1,${scaleTarget}=w=${sw}:h=${sh}:eval=frame,${pad},setsar=1`;
}

/** Align the mirror's layout timeline with the video clock and plan each cut. */
export function trackMirrorVideo(timelineFile: string, clockFile: string, prefix: string, from: number, length: number, width: number, height: number, tiles: VideoTile[], duration = 0): void {
  if (![width, height].every((n) => Number.isInteger(n) && n >= 2)) throw new Error("Missing recording dimensions");
  const bounds = epochBounds(clockFile, dirname(timelineFile), duration);
  const events = bounds ? timeline(timelineFile) : [];
  for (const tile of tiles) {
    const track = new Map<number, Crop | null>([[0, null]]);
    if (bounds) {
      const [earliest, latest] = bounds;
      const layouts = segments(events, tile, width, height);
      for (const [i, { at, crop }] of layouts.entries()) {
        if (!crop) continue;
        // Only crop while the geometry is valid for every possible frame epoch.
        const start = Math.max(0, (at - earliest) / 1000 - from);
        const end = ((layouts[i + 1]?.at ?? Infinity) - latest) / 1000 - from;
        if (start >= length || start >= end) continue;
        track.set(start, crop);
        if (end < length) track.set(end, null);
      }
    }
    const planned = Array.from(track, ([at, crop]) => ({ at, crop }));
    writeFileSync(`${prefix}-${tile.id}.filter`, `[${tile.id}-in]${CAP},${cropFilters(tile, planned, width, height)}[${tile.id}-out]`);
    if (planned.some(({ crop }) => crop === null)) writeFileSync(`${prefix}-${tile.id}.overview`, "");
  }
}
