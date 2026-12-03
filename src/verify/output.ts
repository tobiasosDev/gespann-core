import { createHmac } from "node:crypto";
import patterns from "./output-patterns.json" with { type: "json" };

const formats = Object.entries(patterns).map(([kind, pattern]) => [kind, new RegExp(pattern, "g")] as const);
const escape = (literal: string) => literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Ignore terminal color changes and line wraps only for matching. Keep untouched source bytes in output.
const decoration = /\x1b\[[0-?]*[ -/]*[@-~]|[\r\n]/g;

export function outputFilter(values: Iterable<string> = [], seed?: string): (text: string) => string {
  const markers = new Map<string, string>();
  for (const value of values) {
    if (!value) continue;
    const bytes = Buffer.from(value);
    const form = new URLSearchParams([["", value]]).toString().slice(1);
    const marker = seed ? `[redacted run credential ${createHmac("sha256", seed).update(value).digest("hex").slice(0, 12)}]` : "[redacted run credential]";
    for (const encoded of [value, JSON.stringify(value).slice(1, -1), form, form.replaceAll("+", "%20"),
      bytes.toString("base64"), bytes.toString("base64url"), ...value.split(/\r?\n/)]) {
      const plain = encoded.replace(decoration, "");
      if (plain && !markers.has(plain)) markers.set(plain, marker);
    }
  }
  const alternatives = [...markers.keys()].sort((a, b) => b.length - a.length);
  const stored = alternatives.length ? new RegExp(alternatives.map(escape).join("|"), "g") : undefined;
  return (source) => {
    if (stored) {
      const offsets: [number, number][] = [];
      let removed = 0;
      const normalized = source.replace(decoration, (s, index: number) => {
        removed += s.length;
        offsets.push([index + s.length - removed, removed]);
        return "";
      });
      let index = 0;
      let last = 0;
      let output = "";
      for (const match of normalized.matchAll(stored)) {
        const start = match.index;
        const end = start + match[0].length;
        while (index < offsets.length && offsets[index]![0] <= start) index++;
        const left = start + (offsets[index - 1]?.[1] ?? 0);
        while (index < offsets.length && offsets[index]![0] < end) index++;
        const right = end + (offsets[index - 1]?.[1] ?? 0);
        if (match[0].length < 8 && /[A-Za-z0-9_]/.test((source[left - 1] ?? "") + (source[right] ?? ""))) continue;
        output += source.slice(last, left) + markers.get(match[0])!;
        last = right;
      }
      if (last) source = output + source.slice(last);
    }
    for (const [kind, format] of formats) source = source.replace(format, `[redacted ${kind}]`);
    return source;
  };
}

const enums = new Set(["PASS", "FAIL", "BLOCKED", "SKIP", "pass", "fail", "blocked", "not_applicable", "met", "missed", "on", "off", "data", "setup", "queued", "running", "done", "failed", "cancelled", "ok", "error"]);
/** Preserve routing fields and typed state while filtering human-readable evidence. */
export function filterEvidence<T>(value: T, filter: (text: string) => string): T {
  return JSON.parse(JSON.stringify(value, (key, field: unknown) => {
    if (typeof field !== "string") return field;
    if (["id", "head", "base", "token", "created", "finished", "started"].includes(key)) return field;
    if (["result", "verdict", "verdict_written", "status", "outcome", "state", "gap"].includes(key) && enums.has(field)) return field;
    return filter(field);
  })) as T;
}

export function filterArtifact(file: string, text: string, filter: (s: string) => string): string {
  const json = (line: string) => {
    try { return JSON.stringify(filterEvidence(JSON.parse(line), filter)); }
    catch { return filter(line); }
  };
  if (file.endsWith(".json")) return json(text);
  if (file.endsWith(".jsonl")) return text.split("\n").map(json).join("\n");
  return filter(text);
}
