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

type Schema = "run" | "judged" | "verdict" | "finish" | "progress" | "metadata";

/** Only the caller knows whether a JSON object is a protocol response or arbitrary evidence. */
export function filterEvidence<T>(value: T, filter: (text: string) => string, schema: Schema = "run"): T {
  const visit = (field: unknown, path: string): unknown => {
    if (Array.isArray(field)) return field.map(entry => visit(entry, path + "[]"));
    if (field && typeof field === "object") {
      return Object.fromEntries(Object.entries(field).map(([key, entry]) => [key, visit(entry, /[.\[\]]/.test(key) ? "metadata." : path ? path + "." + key : key)]));
    }
    if (typeof field !== "string") return field;
    const verdict = /^(PASS|FAIL|BLOCKED|SKIP)$/;
    if (schema !== "metadata") {
      if (schema === "run" && ((path === "token" && /^[0-9a-f]{32}$/.test(field)) ||
        (["head", "base"].includes(path) && /^[0-9a-f]{40,64}$/.test(field)) ||
        (path === "kind" && /^(login|setup|run|suggest|release)$/.test(field)) ||
        (path === "status" && /^(queued|running|done|failed|cancelled)$/.test(field)))) return field;
      if (schema === "progress" || (schema === "run" && path.startsWith("progress."))) {
        const key = schema === "progress" ? path : path.slice("progress.".length);
        if (key === "checks[].result" && /^(pass|fail|blocked|not_applicable)$/.test(field)) return field;
        if (key === "checks[].state" && /^(on|off)$/.test(field)) return field;
        return filter(field);
      }
      const outcome = schema === "finish" ? path === "outcome" || path === "judged.outcome"
        : schema === "judged" ? path === "outcome"
        : schema === "run" && ["outcome", "verdict.outcome", "verdict_written"].includes(path);
      if (outcome && verdict.test(field)) return field;
      const prefix = schema === "finish" ? "judged.verdict." : schema === "judged" ? "verdict."
        : schema === "run" && path.startsWith("verdict.verdict.") ? "verdict.verdict." : "";
      if (path.startsWith(prefix)) {
        const key = path.slice(prefix.length);
        if (key === "verdict" && verdict.test(field)) return field;
        if (key === "checks[].result" && /^(pass|fail|blocked|not_applicable)$/.test(field)) return field;
        if (/^(goals|references)\[\]\.result$/.test(key) && /^(met|missed|blocked)$/.test(field)) return field;
        if ((key === "checks[].gap" && /^(setup|data)$/.test(field)) || (key === "checks[].state" && /^(on|off)$/.test(field))) return field;
        if (schema === "finish" && key === "checks[].id" && field.trim()) return field;
        // The worker reads these references and the corresponding guest filenames together.
        if (schema === "finish" && /^(?:(?:checks|goals|references)\[\]\.)?proof\[\]$/.test(key) && /^[a-zA-Z0-9_.-]+$/.test(field)) return field;
      }
    }
    return filter(field);
  };
  return visit(value, "") as T;
}

export function filterArtifact(file: string, text: string, filter: (s: string) => string): string {
  const json = (line: string) => {
    try { return JSON.stringify(filterEvidence(JSON.parse(line), filter, file === "verdict.json" ? "verdict" : "metadata")); }
    catch { return filter(line); }
  };
  if (file.endsWith(".json")) return json(text);
  if (file.endsWith(".jsonl")) return text.split("\n").map(json).join("\n");
  return filter(text);
}
