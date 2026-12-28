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

type Schema = "run" | "judged" | "verdict" | "finish" | "progress" | "metadata" | "values";

const JUDGED_KEYS = new Set(["decision", "verdict", "outcome", "problems", "notes", "flagNotes", "access", "data", "pdd", "measured", "measure"]);
const VERDICT_KEYS = new Set(["verdict", "summary", "headline", "lead", "changes", "checks", "goals", "references", "flags", "untestedFlags", "proof", "decision"]);
const CHECK_KEYS = new Set(["id", "expect", "observed", "result", "proof", "fix", "gap", "pre_existing", "focus", "same", "change_failure", "inconclusive", "compare", "before", "flag", "state", "pdd", "area"]);
const BEFORE_KEYS = new Set(["observed", "proof"]);
const CHANGE_KEYS = new Set(["title", "detail", "checks"]);
const GOAL_KEYS = new Set(["issue", "url", "goal", "observed", "result", "proof"]);
const REF_KEYS = new Set(["image", "from", "target", "why", "observed", "result", "proof"]);
const FLAG_KEYS = new Set(["flag", "tested", "how", "exception", "why"]);
const ACCESS_KEYS = new Set(["name", "about", "real", "recorded", "withheld", "block", "why"]);
const DATA_KEYS = new Set(["what", "source"]);
const PDD_KEYS = new Set(["state", "file", "origin", "usable", "ignored"]);
const MEASURED_KEYS = new Set(["what", "expect", "method", "url", "path", "headers", "data", "requests", "concurrency", "p50", "p99", "ok", "total", "statuses", "otherOrigin"]);
const MEASURE_KEYS = new Set(["what", "expect", "method", "path", "requests", "concurrency", "pr", "base", "why", "supported", "line"]);
const SIDE_KEYS = new Set(["p50", "p99", "ok", "total"]);
const DECISION_KEYS = new Set(["v", "row", "confirmed", "outcome", "headline", "fix", "lines", "changed", "proof", "attempts"]);
const ATTEMPT_KEYS = new Set(["n", "tester", "finish", "doc", "counts", "partial"]);
const PARTIAL_KEYS = new Set([...CHECK_KEYS, ...GOAL_KEYS, ...REF_KEYS]);
const PROGRESS_KEYS = new Set(["at", "attempt", "sandboxDone", "checks", "now", "chapters"]);
const STAGE_KEYS = new Set(["sandbox", "copy", "read", "checks", "verdict"]);
const LIVE_CHECK_KEYS = new Set(["id", "expect", "result", "active", "observed", "at", "started", "focus", "state"]);
const NOW_KEYS = new Set(["at", "text"]);
const CHAPTER_KEYS = new Set(["id", "expect", "ms"]);
const FINISH_KEYS = new Set(["ok", "judged", "outcome", "verdict_written", "alongside", "teardownErrors", "prepareFailure", "timing", "receipt"]);
const ALONGSIDE_KEYS = new Set(["name", "exit", "required", "ok", "log", "error"]);
const TIMING_KEYS = new Set(["events", "complete", "spans"]);

function isStructuredKey(kind: "judged" | "verdict" | "progress", rel: string, key: string): boolean {
  if (kind === "progress") {
    if (rel === "") return PROGRESS_KEYS.has(key);
    if (rel === "at") return STAGE_KEYS.has(key);
    if (rel === "checks[]") return LIVE_CHECK_KEYS.has(key);
    if (rel === "now[]") return NOW_KEYS.has(key);
    if (rel === "chapters[]") return CHAPTER_KEYS.has(key);
    return false;
  }
  if (kind === "judged") {
    if (rel === "") return JUDGED_KEYS.has(key);
    if (rel === "verdict") return VERDICT_KEYS.has(key);
    if (rel.startsWith("verdict.")) return isStructuredKey("verdict", rel.slice("verdict.".length), key);
    if (rel === "access[]") return ACCESS_KEYS.has(key);
    if (rel === "data[]") return DATA_KEYS.has(key);
    if (rel === "pdd") return PDD_KEYS.has(key);
    if (rel === "measured") return MEASURED_KEYS.has(key);
    if (rel === "measured.statuses") return /^\d{3}$/.test(key);
    if (rel === "measure") return MEASURE_KEYS.has(key);
    if (rel === "measure.pr" || rel === "measure.base") return SIDE_KEYS.has(key);
    if (rel === "decision") return DECISION_KEYS.has(key);
    if (rel === "decision.attempts[]") return ATTEMPT_KEYS.has(key);
    if (rel === "decision.attempts[].partial[]") return PARTIAL_KEYS.has(key);
    return false;
  }
  if (rel === "") return VERDICT_KEYS.has(key);
  if (rel === "checks[]") return CHECK_KEYS.has(key);
  if (rel === "checks[].before") return BEFORE_KEYS.has(key);
  if (rel === "changes[]") return CHANGE_KEYS.has(key);
  if (rel === "goals[]") return GOAL_KEYS.has(key);
  if (rel === "references[]") return REF_KEYS.has(key);
  if (rel === "flags[]") return FLAG_KEYS.has(key);
  if (rel === "decision") return DECISION_KEYS.has(key);
  if (rel === "decision.attempts[]") return ATTEMPT_KEYS.has(key);
  if (rel === "decision.attempts[].partial[]") return PARTIAL_KEYS.has(key);
  return false;
}

function isSchemaKey(schema: Schema, path: string, key: string): boolean {
  if (schema === "values") return true;
  if (schema === "metadata") return false;
  if (schema === "verdict" || schema === "judged" || schema === "progress") return isStructuredKey(schema, path, key);
  if (schema === "finish") {
    if (path === "") return FINISH_KEYS.has(key);
    if (path === "judged") return isStructuredKey("judged", "", key);
    if (path.startsWith("judged.")) return isStructuredKey("judged", path.slice("judged.".length), key);
    if (path === "alongside[]") return ALONGSIDE_KEYS.has(key);
    if (path === "timing") return TIMING_KEYS.has(key);
    return false;
  }
  // `run`: server-constructed DTO outer keys stay intact, while nested untrusted verdict/progress trees enforce schema keys.
  if (path === "verdict") return isStructuredKey("judged", "", key);
  if (path.startsWith("verdict.")) return isStructuredKey("judged", path.slice("verdict.".length), key);
  if (path === "progress") return isStructuredKey("progress", "", key);
  if (path.startsWith("progress.")) return isStructuredKey("progress", path.slice("progress.".length), key);
  return true;
}

/** Only the caller knows whether a JSON object is a protocol response or arbitrary evidence. */
export function filterEvidence<T>(value: T, filter: (text: string) => string, schema: Schema = "run"): T {
  const visit = (field: unknown, path: string | null): unknown => {
    // An untrusted field name must never reset its descendants to the trusted outer DTO.
    if (path === null) return filterEvidence(field, filter, "metadata");
    if (Array.isArray(field)) return field.map(entry => visit(entry, path + "[]"));
    if (field && typeof field === "object") {
      return Object.fromEntries(Object.entries(field).map(([key, entry]) => [
        isSchemaKey(schema, path, key) ? key : filter(key),
        visit(entry, schema !== "values" && /[.\[\]]/.test(key) ? null : path ? path + "." + key : key),
      ]));
    }
    if (typeof field !== "string") return field;
    const verdict = /^(PASS|FAIL|BLOCKED|SKIP)$/;
    if (schema !== "metadata" && schema !== "values") {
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
    try { return JSON.stringify(filterEvidence(JSON.parse(line), filter, file === "verdict.json" || file === "tester-verdict.json" ? "verdict" : "metadata")); }
    catch { return filter(line); }
  };
  if (file.endsWith(".json")) return json(text);
  if (file.endsWith(".jsonl")) return text.split("\n").map(json).join("\n");
  return filter(text);
}
