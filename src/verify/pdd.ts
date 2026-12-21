import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isValidPddCiFile, isValidPddReportPath, parseRecipe, RECIPE_PATH, type PddConfig } from "./recipe.ts";
import type { PddSource, PddState } from "./verdict.ts";

/** Metadata-only PDD status saved in `$GESPANN_WORK`; never holds raw report text or raw hints. */
export const PDD_FILE = "pdd.json";
/** Upper bound on a single PDD Kit report file (256 KiB). */
export const PDD_MAX_BYTES = 256 * 1024;
/** Maximum usable open assumptions forwarded to the tester prompt. */
export const PDD_MAX_HINTS = 8;
/** Maximum characters per sanitized assumption hint. */
export const PDD_MAX_HINT_CHARS = 240;

export interface PddLoaded {
  source: PddSource;
  /** Sanitized, bounded, unchanged-only hints for the tester prompt; never persisted to verdict/MCP. */
  hints: string[];
}

export interface LoadPddOptions {
  repoDir?: string;
  base?: string;
  head?: string;
  work?: string;
}

const SHA40_RE = /^[0-9a-f]{40}$/i;
const PDD_STATES = new Set<PddState>(["used", "missing", "unreadable", "stale", "changed"]);
const INLINE_LABEL_RE = /^\s*(?:[-*]\s+)?\*\*(Conditions and security|Trust boundary|Assumptions?|Limits?)\s*:?\*\*\s*:?\s*(.+)$/i;
const SECTION_RE = /^(#{2,3})\s+(.+?)\s*#*\s*$/;
const HINT_SECTION_RE = /^(limits?|evidence and limits|assumptions?|open assumptions?|trusted computing base|trust boundar(?:y|ies)|conditions and security|flagged ambiguities|open)$/i;
const PDD_SIGNAL_RE =
  /(?:^Status:\s+\S|\*\*(?:Conditions and security|Trust boundary|Assumptions?|Limits?)\s*:?\*\*|^#{1,3}\s+(?:Summary|Entrypoints|Formal Spec|Invariants|Glossary|Evidence|Proof strategy|Intent review|Limits|Assumptions|Trusted Computing Base|Flagged ambiguities)\b|^#[^\n]*\b(?:Specification|evidence and limits|scope and limits)\b|\|\s*Trusted\s*\|)/im;
const CI_TREE_HEADER_RE = /^\s*<!--\s*(?:gespann-)?pdd-tree:\s*([0-9a-f]{40})\s*-->\s*$/i;
const NONE_CELL_RE = /^(none|n\/a|-+|—|–|false|no|\*none\*)$/i;
const GATE_OR_RULE_RE =
  /(?:^\.github\/pdd-kit\/|^\.pdd\/|(?:^|\/)[^/]*trust[-_]gate[^/]*$|(?:^|\/)[^/]*proof[-_]gate[^/]*$|(?:^|\/)pdd(?:-kit)?[^/]*\.(?:json|toml|ya?ml)$|\.(?:lean|tla)$)/i;
const CI_WORKFLOW_RE = /^(?:\.github\/workflows\/|\.buildkite\/|\.gitlab-ci)/i;
const CI_PROOF_DIFF_RE = /\b(pdd|trust[-_ ]?gate|proof[-_ ]?gate|lemmascript|verus|lean|tlc|tla\+)\b/i;

/** The display file label from a PDD recipe config (never report text). */
export function pddConfigFile(config: PddConfig): string {
  return config.report ?? config.ci ?? "";
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const AS_USUAL = " The regular checks ran as usual.";

/**
 * What the run page, the PR comment and MCP say about the report: a short count and one note around the
 * file name (`lead` + file + `tail`). Mirrored word for word in web/src/pdd.ts. It never quotes the report
 * and never claims it is right; `related` is the number of checks marked as added from it.
 */
export function pddCopy(p: PddSource, related: number): { count: string; lead: string; tail: string } {
  const counts = related === 1 ? "It counts like any other check." : "They count like any other check.";
  const none = ` No additional check from it was recorded.${AS_USUAL}`;
  switch (p.state) {
    case "used":
      return related > 0
        ? { count: `${plural(related, "check")} from it`, lead: "gespann read ", tail: `, and the tester added ${plural(related, "browser check")} for assumptions it leaves open. ${counts}` }
        : { count: "no check from it", lead: "gespann read ", tail: `.${none}` };
    case "changed": {
      const held = p.ignored > 0 ? `held back ${plural(p.ignored, "hint")} from it` : "held back its changed hints";
      const kept = p.usable > 0 ? ` and passed on only ${plural(p.usable, "unchanged hint")}` : "";
      const after = related > 0 ? ` The tester added ${plural(related, "browser check")} from those. ${counts}` : none;
      return { count: related > 0 ? `changed in this PR, ${plural(related, "check")} from it` : "changed in this PR", lead: "This PR changes ", tail: ` or the rules, proof gate or trusted scope behind it, so gespann ${held}${kept}.${after}` };
    }
    case "stale":
      return { count: "not for this commit", lead: "", tail: ` does not match the tested commit, so gespann did not use it.${AS_USUAL}` };
    case "missing":
      return { count: "not found", lead: "No report at ", tail: ` for the tested commit.${AS_USUAL}` };
    case "unreadable":
      return { count: "unreadable", lead: "", tail: ` could not be read as a PDD Kit report.${AS_USUAL}` };
  }
}

/** A path from the recipe as an inline code span that no backtick in it can close early. */
function codeSpan(file: string): string {
  const flat = file.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  const fence = "`".repeat(Math.max(0, ...(flat.match(/`+/g) ?? []).map((r) => r.length)) + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}

/** The note as Markdown, the same sentence for the PR comment and MCP `get_run`. */
export function pddNote(p: PddSource, related: number): string {
  const { lead, tail } = pddCopy(p, related);
  return `${lead}${codeSpan(p.file)}${tail}`;
}

const HTML_TAG_RE =
  /<!--[\s\S]*?-->|<\/[a-zA-Z][a-zA-Z0-9-]*\s*>|<[a-zA-Z][a-zA-Z0-9-]*(?:\s+[a-zA-Z_:][a-zA-Z0-9_.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/g;
const MAX_LOCAL_PATH_BYTES = 4096;

/**
 * Normalizes and sanitizes one hint while preserving operators, case, and Unicode.
 * Used as the exact comparison key so semantic edits (e.g. `>= 50` -> `> 50`) never collapse.
 */
function sanitizeHintText(raw: string): string {
  return raw
    .normalize("NFC")
    // Drop trailing source citation arrows like `→ [name](url)` or `-> [name](url)`.
    .replace(/\s*(?:→|->)\s*\[[^\]]*\]\([^)]*\)\s*/g, " ")
    // Unwrap Markdown links `[label](url)` to label only (never keep URLs or relative paths).
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    // Remove bare URLs and file links.
    .replace(/\b(?:https?|file|ftp|mailto):\/\/\S+|\bmailto:\S+/gi, " ")
    // Strip HTML comments/tags without eating comparison operators like `< 50 && x > 0`.
    .replace(HTML_TAG_RE, " ")
    // Prevent untrusted text from forging the prompt's untrusted-data delimiter.
    .replace(/(?:BEGIN|END)\s+UNTRUSTED\s+ASSUMPTION\s+DATA/gi, " ")
    // Strip *(assumed)* noise and Markdown code/emphasis wrappers while keeping operators and underscores.
    .replace(/\*\(\s*assumed\s*\)\*/gi, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*\s](?:[^*]*?[^*\s])?)\*\*/g, "$1")
    .replace(/~~([^~\s](?:[^~]*?[^~\s])?)~~/g, "$1")
    // Strip control characters.
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateHint(s: string): string {
  if (s.length <= PDD_MAX_HINT_CHARS) return s;
  const cut = s.slice(0, PDD_MAX_HINT_CHARS - 1);
  const space = cut.lastIndexOf(" ");
  return `${cut.slice(0, space > PDD_MAX_HINT_CHARS * 0.6 ? space : cut.length).trimEnd()}…`;
}

function splitTableRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return null;
  const cells = trimmed.slice(1, -1).split("|").map((c) => c.trim());
  return cells.length >= 2 ? cells : null;
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line);
  return Boolean(cells && cells.every((c) => /^:?-{3,}:?$/.test(c)));
}

function parseTableHints(lines: string[], start: number): { next: number; hints: string[] } {
  const header = splitTableRow(lines[start] ?? "");
  if (!header || !isTableSeparator(lines[start + 1] ?? "")) return { next: start, hints: [] };
  const trustedCol = header.findIndex((h) => /^(trusted|assumed|untested|limits?|assumptions?)$/i.test(h.trim()));
  const statusCol = trustedCol < 0 ? header.findIndex((h) => /^(status|scope|evidence|kind|level)$/i.test(h.trim())) : -1;
  const hints: string[] = [];
  let i = start + 2;
  for (; i < lines.length; i++) {
    const row = splitTableRow(lines[i] ?? "");
    if (!row) break;
    if (trustedCol >= 0) {
      const value = (row[trustedCol] ?? "").trim();
      if (!value || NONE_CELL_RE.test(value)) continue;
      const subject = trustedCol > 0 ? (row[0] ?? "").trim() : "";
      const colLabel = (header[trustedCol] ?? "Trusted").trim();
      hints.push(subject ? `${colLabel} (${subject}): ${value}` : `${colLabel}: ${value}`);
    } else if (statusCol >= 0) {
      const status = (row[statusCol] ?? "").trim();
      if (!/^(trusted|assumed)$/i.test(status)) continue;
      const other = row.filter((_, idx) => idx !== statusCol).map((c) => c.trim()).filter((c) => c && !NONE_CELL_RE.test(c));
      if (other.length) hints.push(`${status}: ${other.join(" — ")}`);
    }
  }
  return { next: i - 1, hints };
}

function parsePddEntries(raw: string): { ok: true; entries: Array<{ exact: string; hint: string }> } | { ok: false } {
  if (!raw || raw.length > PDD_MAX_BYTES * 2) return { ok: false };
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) return { ok: false };
  const stripped = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = stripped.split("\n");
  if (lines.length && CI_TREE_HEADER_RE.test(lines[0] ?? "")) lines.shift();
  const body = lines.join("\n").trim();
  if (!body) return { ok: false };

  const hasHeading = /^#{1,6}\s+\S/m.test(body);
  const hasSignal = PDD_SIGNAL_RE.test(body);
  if (!hasHeading && !hasSignal) return { ok: false };

  const rawHints: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let sectionName: string | null = null;
  let sectionLevel = 0;
  let pendingTitle: string | null = null;
  let paragraph: string[] = [];

  const flushParagraph = () => {
    if (!paragraph.length || !sectionName) {
      paragraph = [];
      return;
    }
    const text = paragraph.join(" ").trim();
    paragraph = [];
    if (!text) return;
    if (pendingTitle) {
      rawHints.push(`${sectionName} (${pendingTitle}): ${text}`);
      pendingTitle = null;
    } else {
      rawHints.push(`${sectionName}: ${text}`);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    const fence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fence) {
      const ch = (fence[1] as string)[0] as string;
      if (!inFence) {
        flushParagraph();
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (inFence) continue;

    // Preserve markdown inside <details> while stripping wrapper tags.
    if (/^<\/?details\b[^>]*>$/i.test(trimmed) || /^<summary\b[^>]*>.*<\/summary>$/i.test(trimmed)) {
      flushParagraph();
      pendingTitle = null;
      continue;
    }

    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (heading) {
      flushParagraph();
      pendingTitle = null;
      const level = (heading[1] as string).length;
      const title = (heading[2] as string).trim();
      const secMatch = SECTION_RE.exec(trimmed);
      if (secMatch && HINT_SECTION_RE.test(title)) {
        sectionName = title;
        sectionLevel = level;
      } else if (sectionName && level <= sectionLevel) {
        sectionName = null;
        sectionLevel = 0;
      }
      continue;
    }

    // Markdown table with Trusted / Assumed / Limits column or status rows.
    if (trimmed.startsWith("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? "")) {
      flushParagraph();
      pendingTitle = null;
      const table = parseTableHints(lines, i);
      rawHints.push(...table.hints);
      i = table.next;
      continue;
    }

    // Inline labeled lines (e.g. **Conditions and security:** ..., **Trust boundary:** ...).
    const inline = INLINE_LABEL_RE.exec(trimmed);
    if (inline) {
      flushParagraph();
      pendingTitle = null;
      rawHints.push(`${(inline[1] as string).trim()}: ${(inline[2] as string).trim()}`);
      continue;
    }

    if (!sectionName) continue;

    if (!trimmed) {
      flushParagraph();
      continue;
    }

    // Bold-titled TCB entry like `**Clock and inputs** *(assumed)*:` with body on next line(s) or same line.
    const boldEntry = /^\*\*([^*]+)\*\*\s*(?:\*\([^)]*\)\*\s*)?:\s*(.*)$/.exec(trimmed);
    if (boldEntry) {
      flushParagraph();
      pendingTitle = (boldEntry[1] as string).trim();
      const rest = (boldEntry[2] as string).trim();
      if (rest) paragraph.push(rest);
      continue;
    }

    // Bullet item inside a hint section.
    const bullet = /^[-*]\s+(.+)$/.exec(trimmed);
    if (bullet) {
      flushParagraph();
      pendingTitle = null;
      paragraph.push((bullet[1] as string).trim());
      continue;
    }

    // Skip lines that are only navigation links (e.g. `[Module](__plan__.md) · [Source](...)`).
    if (/^(?:\[[^\]]+\]\([^)]*\)\s*·?\s*)+$/.test(trimmed)) continue;

    paragraph.push(trimmed);
  }
  flushParagraph();

  const seen = new Set<string>();
  const entries: Array<{ exact: string; hint: string }> = [];
  for (const h of rawHints) {
    const exact = sanitizeHintText(h);
    if (exact.length < 6 || seen.has(exact)) continue;
    seen.add(exact);
    entries.push({ exact, hint: truncateHint(exact) });
    if (entries.length >= PDD_MAX_HINTS) break;
  }

  if (!hasSignal && entries.length === 0) return { ok: false };
  return { ok: true, entries };
}

/**
 * Parses one bounded Markdown PDD Kit report/plan and returns sanitized, deduplicated open-assumption hints.
 * Returns `{ ok: false }` when the input is empty, binary/invalid, or does not look like a PDD Kit Markdown report.
 */
export function parsePddReport(raw: string): { ok: true; hints: string[] } | { ok: false } {
  const parsed = parsePddEntries(raw);
  return parsed.ok ? { ok: true, hints: parsed.entries.map((e) => e.hint) } : parsed;
}

function gitRun(repoDir: string, args: string[], maxBuffer = 4 * 1024 * 1024): { ok: boolean; stdout: Buffer } {
  const r = spawnSync("git", ["-C", repoDir, ...args], { maxBuffer, timeout: 15_000 });
  return { ok: !r.error && r.status === 0, stdout: r.stdout ?? Buffer.alloc(0) };
}

function gitRev(repoDir: string, rev: string): string | null {
  const r = gitRun(repoDir, ["rev-parse", "--verify", "--quiet", rev], 4096);
  if (!r.ok) return null;
  const sha = r.stdout.toString("utf8").trim().toLowerCase();
  return SHA40_RE.test(sha) ? sha : null;
}

type BlobResult = { kind: "ok"; text: string } | { kind: "missing" } | { kind: "unreadable" };

function decodeUtf8Bounded(buf: Buffer): string | null {
  if (buf.length === 0 || buf.length > PDD_MAX_BYTES || buf.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

/** Reads a single committed regular-file blob from `rev` without touching the working tree or following symlinks. */
function readGitBlob(repoDir: string, rev: string, repoPath: string): BlobResult {
  const ls = gitRun(repoDir, ["ls-tree", "-z", "--full-tree", rev, "--", repoPath], 64 * 1024);
  if (!ls.ok) return { kind: "unreadable" };
  const raw = ls.stdout.toString("utf8");
  if (!raw) return { kind: "missing" };
  const entries = raw.split("\0").filter(Boolean);
  if (entries.length !== 1) return { kind: "unreadable" };
  const entry = entries[0] as string;
  const tab = entry.indexOf("\t");
  if (tab < 0) return { kind: "unreadable" };
  const meta = entry.slice(0, tab).split(" ");
  const file = entry.slice(tab + 1);
  if (meta.length !== 3 || file !== repoPath) return { kind: "unreadable" };
  const [mode, type, oid] = meta as [string, string, string];
  // Refuse symlinks (120000), submodules (160000) and trees (040000).
  if (type !== "blob" || (mode !== "100644" && mode !== "100755") || !SHA40_RE.test(oid)) return { kind: "unreadable" };
  const sizeRes = gitRun(repoDir, ["cat-file", "-s", oid], 4096);
  if (!sizeRes.ok) return { kind: "unreadable" };
  const size = Number(sizeRes.stdout.toString("utf8").trim());
  if (!Number.isSafeInteger(size) || size <= 0 || size > PDD_MAX_BYTES) return { kind: "unreadable" };
  const blob = gitRun(repoDir, ["cat-file", "blob", oid], PDD_MAX_BYTES + 1024);
  if (!blob.ok) return { kind: "unreadable" };
  const text = decodeUtf8Bounded(blob.stdout);
  return text === null ? { kind: "unreadable" } : { kind: "ok", text };
}

/** Opens and reads a regular file with O_NOFOLLOW | O_NONBLOCK (never follows symlinks, never blocks on FIFOs, never reads devices/oversized files). */
function readLocalFileNoFollow(filePath: string, maxBytes: number): BlobResult {
  if (!filePath || Buffer.byteLength(filePath, "utf8") > MAX_LOCAL_PATH_BYTES) return { kind: "unreadable" };
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return { kind: "unreadable" };
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const text = decodeUtf8Bounded(buf.subarray(0, offset));
    return text === null ? { kind: "unreadable" } : { kind: "ok", text };
  } catch {
    return { kind: "unreadable" };
  } finally {
    closeSync(fd);
  }
}

function isRelatedScopeDoc(changedPath: string, reportPath: string): boolean {
  if (changedPath === reportPath) return false;
  // PDD Kit pairs an operation's plan and research under the same relative path.
  if (!/^(plans|research)\//.test(changedPath)) return false;
  const relative = (path: string) => path.slice(path.indexOf("/") + 1);
  if (relative(changedPath) === relative(reportPath)) return true;
  const file = changedPath.slice(changedPath.lastIndexOf("/") + 1).toLowerCase();
  if (file !== "__plan__.md" && file !== "__research__.md" && !file.includes("glossary")) return false;
  const dir = dirname(relative(changedPath));
  const reportDir = dirname(relative(reportPath));
  return dir === "." || reportDir === dir || reportDir.startsWith(`${dir}/`);
}

function ciWorkflowTouchesProof(repoDir: string, baseRev: string, headRev: string, file: string): boolean {
  if (CI_PROOF_DIFF_RE.test(file)) return true;
  const diff = gitRun(repoDir, ["diff", "--no-color", baseRev, headRev, "--", file], 256 * 1024);
  if (!diff.ok) return true; // Fail closed when diff cannot be inspected.
  return CI_PROOF_DIFF_RE.test(diff.stdout.toString("utf8"));
}

function recipePddDiffersFromBase(repoDir: string, baseRev: string, current: PddConfig): boolean {
  const baseRecipe = readGitBlob(repoDir, baseRev, RECIPE_PATH);
  if (baseRecipe.kind !== "ok") return true;
  try {
    const parsed = parseRecipe(baseRecipe.text);
    return !isDeepStrictEqual(parsed.pdd, current);
  } catch {
    return true;
  }
}

function diffAgainstBase(
  repoDir: string,
  base: string,
  config: PddConfig,
): { kind: "unchanged" } | { kind: "gate_changed" } | { kind: "report_changed"; baseRev: string } {
  const baseRev = gitRev(repoDir, `${base}^{commit}`);
  const headRev = gitRev(repoDir, "HEAD^{commit}");
  if (!baseRev || !headRev) return { kind: "gate_changed" };
  if (baseRev === headRev) return { kind: "unchanged" };
  const diff = gitRun(repoDir, ["diff", "--name-only", "--no-renames", "-z", baseRev, headRev], 16 * 1024 * 1024);
  if (!diff.ok) return { kind: "gate_changed" };
  const changed = diff.stdout.toString("utf8").split("\0").filter(Boolean);
  for (const file of changed) {
    if (file === RECIPE_PATH && recipePddDiffersFromBase(repoDir, baseRev, config)) return { kind: "gate_changed" };
    if (GATE_OR_RULE_RE.test(file)) return { kind: "gate_changed" };
    if (CI_WORKFLOW_RE.test(file) && ciWorkflowTouchesProof(repoDir, baseRev, headRev, file)) return { kind: "gate_changed" };
    if (config.report && isRelatedScopeDoc(file, config.report)) return { kind: "gate_changed" };
  }
  const formalRuleDiff = gitRun(
    repoDir,
    ["diff", "--name-only", "-G", "//(@[[:space:]]*(requires|ensures|invariant|decreases|trusted)([^A-Za-z0-9_]|$)|[[:space:]]*TRUSTED:)", baseRev, headRev],
    64 * 1024,
  );
  if (!formalRuleDiff.ok || formalRuleDiff.stdout.toString("utf8").trim()) return { kind: "gate_changed" };
  if (config.report && changed.includes(config.report)) return { kind: "report_changed", baseRev };
  return { kind: "unchanged" };
}

/**
 * Loads an opted-in PDD Kit report safely (from Git HEAD blob or tree-bound `$GESPANN_WORK` file),
 * validates revision/tree pins and checks against `base` for rule/report/proof-gate changes.
 */
export function loadPdd(config: PddConfig, opts: LoadPddOptions): PddLoaded {
  const origin: "commit" | "ci" = config.ci ? "ci" : "commit";
  const file = pddConfigFile(config);
  const empty = (state: PddState, ignored = 0): PddLoaded => ({
    source: { state, file, origin, usable: 0, ignored },
    hints: [],
  });

  if (origin === "commit") {
    if (!config.report || !isValidPddReportPath(config.report) || !opts.repoDir) return empty("unreadable");
    const blob = readGitBlob(opts.repoDir, "HEAD", config.report);
    if (blob.kind === "missing") return empty("missing");
    if (blob.kind === "unreadable") return empty("unreadable");
    const parsed = parsePddEntries(blob.text);
    if (!parsed.ok) return empty("unreadable");
    if (config.tree) {
      const headTree = gitRev(opts.repoDir, "HEAD^{tree}");
      if (!headTree || headTree !== config.tree.toLowerCase()) return empty("stale");
    }
    if (opts.base) {
      const cmp = diffAgainstBase(opts.repoDir, opts.base, config);
      if (cmp.kind === "gate_changed") return empty("changed", parsed.entries.length);
      if (cmp.kind === "report_changed") {
        const baseBlob = readGitBlob(opts.repoDir, cmp.baseRev, config.report);
        if (baseBlob.kind !== "ok") return empty("changed", parsed.entries.length);
        const baseParsed = parsePddEntries(baseBlob.text);
        if (!baseParsed.ok) return empty("changed", parsed.entries.length);
        const baseExact = new Set(baseParsed.entries.map((e) => e.exact));
        const unchanged = parsed.entries.filter((e) => baseExact.has(e.exact));
        return {
          source: { state: "changed", file, origin, usable: unchanged.length, ignored: parsed.entries.length - unchanged.length },
          hints: unchanged.map((e) => e.hint),
        };
      }
    }
    return {
      source: { state: "used", file, origin, usable: parsed.entries.length, ignored: 0 },
      hints: parsed.entries.map((e) => e.hint),
    };
  }

  // CI file in $GESPANN_WORK bound to the exact tested Git tree.
  if (!config.ci || !isValidPddCiFile(config.ci) || !opts.work) return empty("unreadable");
  const ciPath = join(opts.work, config.ci);
  const local = readLocalFileNoFollow(ciPath, PDD_MAX_BYTES);
  if (local.kind === "missing") return empty("missing");
  if (local.kind === "unreadable") return empty("unreadable");
  const parsed = parsePddReport(local.text);
  if (!parsed.ok) return empty("unreadable");

  const pins: string[] = [];
  if (config.tree) pins.push(config.tree.toLowerCase());
  const firstLine = local.text.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0] ?? "";
  const headerPin = CI_TREE_HEADER_RE.exec(firstLine);
  if (headerPin?.[1]) pins.push(headerPin[1].toLowerCase());
  const sidecar = readLocalFileNoFollow(join(opts.work, `${config.ci}.tree`), 128);
  if (sidecar.kind === "unreadable") return empty("unreadable");
  if (sidecar.kind === "ok") {
    const sha = sidecar.text.trim().toLowerCase();
    if (!SHA40_RE.test(sha)) return empty("stale");
    pins.push(sha);
  }
  const headTree = opts.repoDir ? gitRev(opts.repoDir, "HEAD^{tree}") : null;
  if (!headTree || !pins.length || pins.some((p) => p !== headTree)) return empty("stale");

  if (opts.repoDir && opts.base) {
    const cmp = diffAgainstBase(opts.repoDir, opts.base, config);
    if (cmp.kind === "gate_changed") return empty("changed", parsed.hints.length);
  }
  return {
    source: { state: "used", file, origin, usable: parsed.hints.length, ignored: 0 },
    hints: parsed.hints,
  };
}

/** Saves metadata-only PDD status to `$GESPANN_WORK/pdd.json` (never raw report text or hints). */
export function writePddState(work: string, source: PddSource): void {
  const safe: PddSource = {
    state: source.state,
    file: source.file,
    origin: source.origin,
    usable: source.usable,
    ignored: source.ignored,
  };
  writeFileSync(join(work, PDD_FILE), `${JSON.stringify(safe, null, 2)}\n`);
}

/** Reads and validates metadata-only PDD status from `$GESPANN_WORK/pdd.json`. */
export function readPddState(work: string): PddSource | undefined {
  const res = readLocalFileNoFollow(join(work, PDD_FILE), 4096);
  if (res.kind !== "ok") return undefined;
  try {
    const v = JSON.parse(res.text) as Partial<PddSource>;
    if (
      typeof v !== "object" ||
      v === null ||
      typeof v.state !== "string" ||
      !PDD_STATES.has(v.state as PddState) ||
      (v.origin !== "commit" && v.origin !== "ci") ||
      typeof v.file !== "string" ||
      !(v.origin === "commit" ? isValidPddReportPath(v.file) : isValidPddCiFile(v.file)) ||
      typeof v.usable !== "number" ||
      !Number.isInteger(v.usable) ||
      v.usable < 0 ||
      typeof v.ignored !== "number" ||
      !Number.isInteger(v.ignored) ||
      v.ignored < 0
    ) {
      return undefined;
    }
    return { state: v.state as PddState, file: v.file, origin: v.origin, usable: v.usable, ignored: v.ignored };
  } catch {
    return undefined;
  }
}
