import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { PNG } from "pngjs";

type Observation = { id?: unknown; expect?: unknown; flag?: unknown; state?: unknown; result?: unknown };

function digest(path: string): string | undefined {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) return undefined;
  const bytes = readFileSync(path);
  if (bytes.length < 33 || bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 32_000_000) return undefined;
  PNG.sync.read(bytes, { checkCRC: true });
  return createHash("sha256").update(bytes).digest("hex");
}

/** Record only screenshots made by the capture command while a single check was active. */
export function recordCapture(work: string, file: string): void {
  try {
    const ctx = JSON.parse(readFileSync(join(work, "context.json"), "utf8"));
    const progress = JSON.parse(readFileSync(join(work, "progress.json"), "utf8"));
    const active = (progress.checks as Observation[]).filter((c) => c.result === "running");
    if (active.length !== 1 || !active[0]?.expect) return;
    if (active[0].flag && existsSync(join(work, "capture-flags.jsonl"))) {
      const switches = readFileSync(join(work, "capture-flags.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const last = switches.reverse().find((entry) => entry.key === active[0]?.flag);
      if (last && last.state !== active[0].state) return;
    }
    const bytes = digest(file);
    if (!bytes) return;
    const dir = join(work, "captures");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, basename(file) + ".json"), JSON.stringify({ run: ctx.run, check: active[0], bytes }));
  } catch {
    // Ordinary screenshot delivery is independent of comparison evidence.
  }
}

export function capturedFor(work: string, out: string, run: string, check: Observation, file: string): boolean {
  if (basename(file) !== file || !file.toLowerCase().endsWith(".png")) return false;
  try {
    const record = join(work, "captures", file + ".json");
    if (!existsSync(record)) return false;
    const saved = JSON.parse(readFileSync(record, "utf8"));
    const before = saved.check;
    return saved.run === run && sameCheck(before, check) && (before.flag ?? null) === (check.flag ?? null) && (before.state ?? null) === (check.state ?? null) &&
      typeof saved.bytes === "string" && saved.bytes === digest(join(out, file));
  } catch {
    return false;
  }
}

/** A check's stable ID as a string: `7` and `"7"` are one ID (docs/recipe.md). */
function idOf(c: Observation): string | undefined {
  if (typeof c.id === "number" && Number.isFinite(c.id)) return String(c.id);
  if (typeof c.id === "string" && c.id.trim()) return c.id.trim();
  return undefined;
}

const words = (v: unknown) => (typeof v === "string" ? v.trim().split(/\s+/).join(" ").toLowerCase() : "");

/** The same check: by its stable ID when both have one (the verdict may reword it), else by its text. */
function sameCheck(before: Observation, check: Observation): boolean {
  const [a, b] = [idOf(before), idOf(check)];
  // The screen size leads the text ("[Small phone 375x667] ..."): a reworded check keeps it.
  const size = (v: unknown) => /^\[([^\]]+)\]/.exec(words(v))?.[1];
  if (a !== undefined || b !== undefined) return a === b && size(before.expect) === size(check.expect);
  return words(before.expect) !== "" && words(before.expect) === words(check.expect);
}
