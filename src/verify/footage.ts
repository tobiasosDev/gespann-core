import { appendFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What was on the tester's screen and when, one JSON line per event, in milliseconds of the sandbox's clock:
 * every time a check ran, and when a batch's browser opened, showed its first page and closed. The clip of
 * the change is cut from it (clip-plan.ts). `progress.json` keeps only the last time a check ran.
 */
export const FOOTAGE = "footage.jsonl";

export type FootageEvent =
  | { kind: "check"; id?: string; expect: string; state?: string; focus?: boolean; start: number; end: number }
  /** `hidden`: a headless browser, which the recording never shows. */
  | { kind: "browser"; at: number; hidden?: boolean }
  /** The browser's first page has loaded, or failed to; until then it shows about:blank. */
  | { kind: "page"; at: number }
  /** Where the app's page is on a screen of `screen` pixels, from this moment until the browser closes. The videos show only that. `since`: when the page began to change to this size. */
  | { kind: "view"; at: number; since?: number; x: number; y: number; w: number; h: number; screen: { w: number; h: number } }
  | { kind: "closed"; at: number };

export function noteFootage(work: string, event: FootageEvent): void {
  try {
    appendFileSync(join(work, FOOTAGE), `${JSON.stringify(event)}\n`);
  } catch {
    // Without the events the clip is cut by the check times alone.
  }
}
