import { VIEWPORTS } from "../verify/viewports.ts";

/** Turn the worker's recording results into notices for the proof files that reached the run. */
export function sizeVideoNotices(log: string, files: string[]): string[] {
  const states = new Map<string, string>();
  for (const line of log.split("\n")) {
    const match = /^\d\d:\d\d:\d\d size video ([a-z0-9.-]+) (expected|no-recording|overview|encode-failed)$/.exec(line);
    if (match) states.set(match[1]!, match[2]!);
  }
  const present = new Set(files);
  const hasChange = present.has("change.mp4");
  const hasWhole = present.has("recording.mp4");
  return VIEWPORTS.flatMap(({ id, name }) => {
    const state = states.get(id);
    if (!state) return [];
    const change = `change.size-${id}.mp4`;
    const whole = `recording.size-${id}.mp4`;
    const kept = [change, whole].filter((file) => present.has(file));
    if (kept.length) return kept.some((file) => states.get(file) === "overview")
      ? [`${name}: The video shows the full screen where the pane could not be cropped.`]
      : [];
    const encodeFailed = (hasChange ? [change] : hasWhole ? [whole] : [change, whole])
      .some((file) => states.get(file) === "encode-failed");
    const reason = encodeFailed ? "FFmpeg could not encode the video."
      : state === "no-recording" || (!hasChange && !hasWhole) ? "No usable screen recording was saved."
        : "The video could not be saved with the run.";
    return [`${name}: ${reason}`];
  });
}
