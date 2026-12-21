import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isValidPddCheckApp, isValidPddCheckName, isValidPddCiFile, isValidPddReportPath, parseRecipe, RECIPE_PATH, type PddConfig } from "./recipe.ts";
import type { PddSource, PddState } from "./verdict.ts";

const WHYS = ["pending", "missing", "other app", "ambiguous", "unreadable", "cancelled", "timed out", "skipped", "neutral", "stale", "inconclusive"] as const;
/** Bounded reason why a configured `pdd.check` did not report a usable proof outcome. */
export type ProofStopWhy = (typeof WHYS)[number];
export const PROOF_STOP_WHYS = new Set<ProofStopWhy>(WHYS);

export function isProofStopWhy(value: unknown): value is ProofStopWhy {
  return typeof value === "string" && PROOF_STOP_WHYS.has(value as ProofStopWhy);
}

/** Server-derived proof-check stop state parsed solely from the validated typed marker in `ci_failed`. */
export interface ProofStop {
  check: string;
  app: string;
  state: "failed" | "inconclusive";
  why?: ProofStopWhy;
}

/** A queued run waits for the configured proof check; `why` is its state at the last poll. */
export interface ProofWait {
  check: string;
  app: string;
  why: ProofStopWhy;
}

/**
 * Derives a proof-check stop from a run's persisted `outcome`, `verdict`, and typed `ci_failed` marker.
 * Never parses untrusted check names from prose; returns null when no browser-free proof stop applies.
 */
export function proofStop(run: { outcome?: string | null; verdict?: string | null; ci_failed?: string | null }): ProofStop | null {
  if (run.outcome !== "SKIP" || run.verdict || !run.ci_failed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(run.ci_failed);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) return null;
  const e = parsed[0] as Record<string, unknown> | null;
  if (!e || typeof e !== "object" || e.source !== "check" || (e.producer !== null && typeof e.producer !== "string")) return null;
  if (typeof e.name !== "string" || !isValidPddCheckName(e.name) || typeof e.app !== "string" || !isValidPddCheckApp(e.app)) return null;
  if (e.proof === "failed" && e.why === undefined) return { check: e.name, app: e.app, state: "failed" };
  if (e.proof === "inconclusive" && isProofStopWhy(e.why)) return { check: e.name, app: e.app, state: "inconclusive", why: e.why };
  return null;
}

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
  work?: string;
}

const SHA40_RE = /^[0-9a-f]{40}$/i;
const PDD_STATES = new Set<PddState>(["used", "missing", "unreadable", "stale", "changed"]);
const INLINE_LABEL_RE = /^\s*(?:[-*]\s+)?\*\*(Conditions and security|Trust boundary|Assumptions?|Limits?)\s*:?\*\*\s*:?\s*(.+)$/i;
const HINT_SECTION_RE = /^(limits?|evidence and limits|assumptions?|open assumptions?|trusted computing base|trust boundar(?:y|ies)|conditions and security|flagged ambiguities|open)$/i;
const PDD_SIGNAL_RE =
  /(?:^Status:\s+\S|\*\*(?:Conditions and security|Trust boundary|Assumptions?|Limits?)\s*:?\*\*|^#{1,3}\s+(?:Summary|Entrypoints|Formal Spec|Invariants|Glossary|Evidence|Proof strategy|Intent review|Limits|Assumptions|Trusted Computing Base|Flagged ambiguities)\b|^#[^\n]*\b(?:Specification|evidence and limits|scope and limits)\b|\|\s*Trusted\s*\|)/im;
const CI_TREE_HEADER_RE = /^\s*<!--\s*(?:gespann-)?pdd-tree:\s*([0-9a-f]{40})\s*-->\s*$/i;
const NONE_CELL_RE = /^(none|n\/a|-+|—|–|false|no|\*none\*)$/i;
const GATE_OR_RULE_RE =
  /(?:^\.github\/pdd-kit\/|^\.pdd\/|(?:^|\/)[^/]*trust[-_]gate[^/]*$|(?:^|\/)[^/]*proof[-_]gate[^/]*$|(?:^|\/)pdd(?:-kit)?[^/]*\.(?:json|toml|ya?ml)$|\.(?:lean|tla)$)/i;
const CI_WORKFLOW_RE = /^(?:\.github\/workflows\/|\.buildkite\/|\.gitlab-ci)/i;
const CI_PROOF_DIFF_RE = /\b(pdd|trust[-_ ]?gate|proof[-_ ]?gate|lemmascript|verus|lean|tlc)\b|\btla\+(?!\w)/i;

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
export function codeSpan(file: string): string {
  const flat = file.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  const fence = "`".repeat(Math.max(0, ...(flat.match(/`+/g) ?? []).map((r) => r.length)) + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}

const NO_TEST = " No browser test ran, and this is not a failed proof.";

/** Who may report the proof check, in words: the default app by its product name, any other by its slug. */
const fromOf = (app: string) => (app === "github-actions" ? "GitHub Actions" : `the GitHub App ${app}`);

/** Where the proof check itself is rerun: upstream, never gespann's own Rerun. */
const rerunAt = (app: string) => (app === "github-actions" ? "Rerun the job in GitHub Actions or push again." : `Rerun the check in ${app} or push again.`);

/**
 * What every surface says about a proof-check stop: a plain `title`, the fact as the words before and after the
 * check's name (`[lead, tail]`), and the next step, which does not repeat the name. Mirrored word for word in
 * web/src/pdd.ts. It never quotes the check's output; the name comes from the saved recipe.
 */
export function proofCopy(s: ProofStop): { title: string; fact: [string, string]; fix: string } {
  const from = fromOf(s.app);
  if (s.state === "failed") return { title: `proof check ${s.check} failed`, fact: ["", " failed on this commit, so no browser test ran."], fix: "Fix what it reports and push. gespann tests once the check passes." };
  const title = `proof check ${s.check} gave no result`;
  const why = s.why ?? "inconclusive";
  const rerun = `${rerunAt(s.app)} gespann tests once it passes.`;
  const at = (lead: string, tail: string, fix: string) => ({ title, fact: [lead, `${tail}${NO_TEST}`] as [string, string], fix });
  switch (why) {
    case "pending":
      return at("", " was still running after 60 minutes.", s.app === "github-actions" ? "gespann tests once it passes. If the job is stuck, rerun it in GitHub Actions." : `gespann tests once it passes. If the check is stuck, rerun it in ${s.app}.`);
    case "missing":
      return at(`No check from ${from} named `, " ran on this commit.", s.app === "github-actions"
        ? "Make sure a GitHub Actions job with exactly this name runs on pull requests, then push again."
        : `Make sure ${s.app} reports a check with exactly this name on pull requests, then push again.`);
    case "other app":
      return at("", ` came only from a commit status or another app, not from ${from}.`, "A commit status never counts. If another GitHub App runs the proof, set pdd.check.app to its slug and run setup again.");
    case "ambiguous":
      return at(`More than one check from ${from} is named `, " on this commit.", "Keep one check with this name, then push again.");
    case "unreadable":
      return at("gespann could not read the checks of this commit, so ", " has no result.", "Rerun this gespann run. If this repeats, check that the gespann GitHub App can read checks.");
    case "cancelled":
      return at("", " was cancelled.", rerun);
    case "timed out":
      return at("", " timed out.", rerun);
    case "skipped":
      return at("", " was skipped.", rerun);
    case "neutral":
      return at("", " ended as neutral.", rerun);
    case "stale":
      return at("GitHub marked ", " as stale.", rerun);
    default:
      return at("", " gave no clear result.", rerun);
  }
}

/** Where a run that waits for the proof check stands: the wait in words around the check's name, then the check's state now. */
export function proofWaitCopy(w: ProofWait): { lead: [string, string]; now: string } {
  const from = fromOf(w.app);
  const again = rerunAt(w.app);
  const now: Record<ProofStopWhy, string> = {
    pending: "The check is still running.",
    missing: `No matching check from ${from} yet.`,
    "other app": `Only a commit status or another app used this name, not ${from}.`,
    ambiguous: `More than one check from ${from} has this name.`,
    unreadable: "gespann cannot read the checks yet. It keeps trying.",
    cancelled: `It was cancelled. ${again}`,
    "timed out": `It timed out. ${again}`,
    skipped: `It was skipped. ${again}`,
    neutral: `It ended as neutral. ${again}`,
    stale: `GitHub marked it as stale. ${again}`,
    inconclusive: "It has no clear result yet.",
  };
  return { lead: ["This run starts once the proof check ", " passes. It holds no sandbox meanwhile."], now: now[w.why] };
}

/** The fact and the next step as Markdown, the check's name in code: the GitHub check and MCP `get_run`. */
export function proofNote(s: ProofStop): { text: string; fix: string } {
  const { fact, fix } = proofCopy(s);
  const name = codeSpan(s.check);
  return { text: `${fact[0]}${name}${fact[1]}`, fix };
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
    // Strip HTML comments/tags without eating comparison operators like `< 50 && x > 0`.
    .replace(HTML_TAG_RE, " ")
    // Strip *(assumed)* noise and Markdown code/emphasis wrappers while keeping operators and underscores.
    .replace(/\*\(\s*assumed\s*\)\*/gi, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*\s](?:[^*]*?[^*\s])?)\*\*/g, "$1")
    .replace(/~~([^~\s](?:[^~]*?[^~\s])?)~~/g, "$1")
    // Strip control characters.
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    // Unwrap Markdown first: formatting can hide a URL or the prompt delimiter.
    .replace(/\b(?:https?|file|ftp|mailto):\/\/\S+|\bmailto:\S+/gi, " ")
    .replace(/(?:BEGIN|END)\s+UNTRUSTED\s+ASSUMPTION\s+DATA/gi, " ")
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

/** Adds the hints of the table whose header is at `start` (separator already checked); returns its last line. */
function readTable(lines: string[], start: number, hints: string[]): number {
  const header = splitTableRow(lines[start] ?? "");
  if (!header) return start;
  const trustedCol = header.findIndex((h) => /^(trusted|assumed|untested|limits?|assumptions?)$/i.test(h));
  const statusCol = trustedCol < 0 ? header.findIndex((h) => /^(status|scope|evidence|kind|level)$/i.test(h)) : -1;
  let i = start + 1;
  let row;
  while ((row = splitTableRow(lines[++i] ?? ""))) {
    if (trustedCol >= 0) {
      const value = row[trustedCol] ?? "";
      if (!value || NONE_CELL_RE.test(value)) continue;
      const label = trustedCol > 0 && row[0] ? `${header[trustedCol]} (${row[0]})` : header[trustedCol];
      hints.push(`${label}: ${value}`);
    } else if (statusCol >= 0) {
      const status = row[statusCol] ?? "";
      if (!/^(trusted|assumed)$/i.test(status)) continue;
      const other = row.filter((c, idx) => idx !== statusCol && c && !NONE_CELL_RE.test(c));
      if (other.length) hints.push(`${status}: ${other.join(" — ")}`);
    }
  }
  return i - 1;
}

interface Entry {
  /** Sanitized full hint, the exact key compared against base. */
  exact: string;
  /** The same hint, truncated for the prompt. */
  hint: string;
}

/** Hint lines from report sections, tables and labels, before sanitizing. */
function collectHints(lines: string[]): string[] {
  const hints: string[] = [];
  let fence = "";
  let section: string | null = null;
  let sectionLevel = 0;
  let title: string | null = null;
  let paragraph: string[] = [];

  const flush = (clearTitle = false) => {
    if (paragraph.length && section) {
      hints.push(`${section}${title ? ` (${title})` : ""}: ${paragraph.join(" ")}`);
      title = null;
    }
    paragraph = [];
    if (clearTitle) title = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (/^(?:```|~~~)/.test(line)) {
      if (!fence) {
        flush();
        fence = line.charAt(0);
      } else if (line.charAt(0) === fence) fence = "";
      continue;
    }
    if (fence) continue;

    // Keep the Markdown inside <details> but drop its wrapper tags.
    if (/^<\/?details\b[^>]*>$/i.test(line) || /^<summary\b[^>]*>.*<\/summary>$/i.test(line)) {
      flush(true);
      continue;
    }

    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush(true);
      const [, hashes = "", name = ""] = heading;
      if (hashes.length >= 2 && hashes.length <= 3 && HINT_SECTION_RE.test(name)) {
        section = name;
        sectionLevel = hashes.length;
      } else if (section && hashes.length <= sectionLevel) section = null;
      continue;
    }

    if (line.startsWith("|") && isTableSeparator(lines[i + 1] ?? "")) {
      flush(true);
      i = readTable(lines, i, hints);
      continue;
    }

    // Labeled lines such as **Conditions and security:** or **Trust boundary:**.
    const inline = INLINE_LABEL_RE.exec(line);
    if (inline) {
      flush(true);
      hints.push(`${inline[1]}: ${inline[2]}`);
      continue;
    }

    if (!section) continue;
    if (!line) {
      flush();
      continue;
    }

    // A bold title such as `**Clock and inputs** *(assumed)*:` with its text on this or the next lines.
    const bold = /^\*\*([^*]+)\*\*\s*(?:\*\([^)]*\)\*\s*)?:\s*(.*)$/.exec(line);
    if (bold) {
      flush();
      const [, name = "", rest] = bold;
      title = name.trim();
      if (rest) paragraph.push(rest);
      continue;
    }

    const item = /^[-*]\s+(.+)$/.exec(line)?.[1];
    if (item) {
      flush(true);
      paragraph.push(item);
      continue;
    }

    // Skip navigation lines made only of links, e.g. `[Module](__plan__.md) · [Source](...)`.
    if (!/^(?:\[[^\]]+\]\([^)]*\)\s*·?\s*)+$/.test(line)) paragraph.push(line);
  }
  flush();
  return hints;
}

function parseEntries(raw: string): Entry[] | null {
  if (!raw || raw.length > PDD_MAX_BYTES * 2 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) return null;
  const lines = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  if (CI_TREE_HEADER_RE.test(lines[0] ?? "")) lines.shift();
  const body = lines.join("\n").trim();
  if (!body) return null;
  const hasSignal = PDD_SIGNAL_RE.test(body);
  if (!hasSignal && !/^#{1,6}\s+\S/m.test(body)) return null;

  const entries: Entry[] = [];
  for (const hint of collectHints(lines)) {
    const exact = sanitizeHintText(hint);
    if (exact.length < 6 || entries.some((e) => e.exact === exact)) continue;
    entries.push({ exact, hint: truncateHint(exact) });
    if (entries.length >= PDD_MAX_HINTS) break;
  }
  return hasSignal || entries.length ? entries : null;
}

/**
 * Parses one bounded Markdown PDD Kit report/plan and returns sanitized, deduplicated open-assumption hints.
 * Returns `{ ok: false }` when the input is empty, binary/invalid, or does not look like a PDD Kit Markdown report.
 */
export function parsePddReport(raw: string): { ok: true; hints: string[] } | { ok: false } {
  const entries = parseEntries(raw);
  return entries ? { ok: true, hints: entries.map((e) => e.hint) } : { ok: false };
}

/** Git output, or undefined when the command fails, times out or exceeds `maxBuffer`. */
function git(repoDir: string, args: string[], maxBuffer = 4 * 1024 * 1024): Buffer | undefined {
  const r = spawnSync("git", ["-C", repoDir, ...args], { maxBuffer, timeout: 15_000 });
  return !r.error && r.status === 0 ? r.stdout : undefined;
}

function gitRev(repoDir: string, rev: string): string | null {
  const sha = git(repoDir, ["rev-parse", "--verify", "--quiet", rev], 4096)?.toString("utf8").trim().toLowerCase();
  return sha && SHA40_RE.test(sha) ? sha : null;
}

const MISSING = { state: "missing" } as const;
const UNREADABLE = { state: "unreadable" } as const;
/** The file's text, or why it has none. */
type FileRead = string | typeof MISSING | typeof UNREADABLE;

function decodeUtf8Bounded(buf: Buffer): FileRead {
  if (buf.length === 0 || buf.length > PDD_MAX_BYTES || buf.includes(0)) return UNREADABLE;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return UNREADABLE;
  }
}

/** Reads a single committed regular-file blob from `rev` without touching the working tree or following symlinks. */
function readGitBlob(repoDir: string, rev: string, repoPath: string): FileRead {
  const listing = git(repoDir, ["ls-tree", "-z", "--full-tree", rev, "--", repoPath], 64 * 1024)?.toString("utf8");
  if (listing === undefined) return UNREADABLE;
  if (!listing) return MISSING;
  const [entry = "", ...more] = listing.split("\0").filter(Boolean);
  // Only regular files: no symlinks (120000), submodules (160000) or trees (040000).
  const [, oid, path] = /^(?:100644|100755) blob ([0-9a-fA-F]{40})\t(.*)$/s.exec(entry) ?? [];
  if (more.length || !oid || path !== repoPath) return UNREADABLE;
  const size = Number(git(repoDir, ["cat-file", "-s", oid], 4096)?.toString("utf8").trim());
  if (!Number.isSafeInteger(size) || size <= 0 || size > PDD_MAX_BYTES) return UNREADABLE;
  const blob = git(repoDir, ["cat-file", "blob", oid], PDD_MAX_BYTES + 1024);
  return blob ? decodeUtf8Bounded(blob) : UNREADABLE;
}

/** Opens and reads a regular file with O_NOFOLLOW | O_NONBLOCK (never follows symlinks, never blocks on FIFOs, never reads devices/oversized files). */
function readLocalFileNoFollow(filePath: string, maxBytes: number): FileRead {
  if (!filePath || Buffer.byteLength(filePath, "utf8") > MAX_LOCAL_PATH_BYTES) return UNREADABLE;
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? MISSING : UNREADABLE;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return UNREADABLE;
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return decodeUtf8Bounded(buf.subarray(0, offset));
  } catch {
    return UNREADABLE;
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
  const diff = git(repoDir, ["diff", "--no-color", baseRev, headRev, "--", file], 256 * 1024);
  // Fail closed when the diff cannot be inspected.
  return !diff || CI_PROOF_DIFF_RE.test(diff.toString("utf8"));
}

function recipePddDiffersFromBase(repoDir: string, baseRev: string, current: PddConfig): boolean {
  const baseRecipe = readGitBlob(repoDir, baseRev, RECIPE_PATH);
  if (typeof baseRecipe !== "string") return true;
  try {
    return !isDeepStrictEqual(parseRecipe(baseRecipe).pdd, current);
  } catch {
    return true;
  }
}

/** `gate`: the PR changes rules, proof gate or trusted scope; `reportBase`: only the report itself changed. */
type BaseDiff = "unchanged" | "gate" | { reportBase: string };

function diffAgainstBase(repoDir: string, base: string, config: PddConfig): BaseDiff {
  const baseRev = gitRev(repoDir, `${base}^{commit}`);
  const headRev = gitRev(repoDir, "HEAD^{commit}");
  if (!baseRev || !headRev) return "gate";
  if (baseRev === headRev) return "unchanged";
  const names = git(repoDir, ["diff", "--name-only", "--no-renames", "-z", baseRev, headRev], 16 * 1024 * 1024);
  if (!names) return "gate";
  const changed = names.toString("utf8").split("\0").filter(Boolean);
  const touchesGate = (file: string) =>
    (file === RECIPE_PATH && recipePddDiffersFromBase(repoDir, baseRev, config)) ||
    GATE_OR_RULE_RE.test(file) ||
    (CI_WORKFLOW_RE.test(file) && ciWorkflowTouchesProof(repoDir, baseRev, headRev, file)) ||
    (!!config.report && isRelatedScopeDoc(file, config.report));
  if (changed.some(touchesGate)) return "gate";
  const formalRuleDiff = git(
    repoDir,
    ["diff", "--name-only", "-G", "//(@[[:space:]]*(requires|ensures|invariant|decreases|trusted)([^A-Za-z0-9_]|$)|[[:space:]]*TRUSTED:)", baseRev, headRev],
    64 * 1024,
  );
  if (!formalRuleDiff || formalRuleDiff.toString("utf8").trim()) return "gate";
  return config.report && changed.includes(config.report) ? { reportBase: baseRev } : "unchanged";
}

/**
 * Loads an opted-in PDD Kit report safely (from Git HEAD blob or tree-bound `$GESPANN_WORK` file),
 * validates revision/tree pins and checks against `base` for rule/report/proof-gate changes.
 */
export function loadPdd(config: PddConfig, opts: LoadPddOptions): PddLoaded {
  const origin = config.ci ? "ci" : "commit";
  const file = pddConfigFile(config);
  const loaded = (state: PddState, hints: string[] = [], ignored = 0): PddLoaded => ({
    source: { state, file, origin, usable: hints.length, ignored },
    hints,
  });
  const { repoDir, base, work } = opts;

  if (!config.ci) {
    if (!config.report || !isValidPddReportPath(config.report) || !repoDir) return loaded("unreadable");
    const text = readGitBlob(repoDir, "HEAD", config.report);
    if (typeof text !== "string") return loaded(text.state);
    const entries = parseEntries(text);
    if (!entries) return loaded("unreadable");
    if (config.tree && gitRev(repoDir, "HEAD^{tree}") !== config.tree.toLowerCase()) return loaded("stale");
    const diff = base ? diffAgainstBase(repoDir, base, config) : "unchanged";
    if (diff === "unchanged") return loaded("used", entries.map((e) => e.hint));
    const baseText = diff === "gate" ? null : readGitBlob(repoDir, diff.reportBase, config.report);
    const baseEntries = typeof baseText === "string" ? parseEntries(baseText) : null;
    if (!baseEntries) return loaded("changed", [], entries.length);
    const baseExact = new Set(baseEntries.map((e) => e.exact));
    const kept = entries.filter((e) => baseExact.has(e.exact)).map((e) => e.hint);
    return loaded("changed", kept, entries.length - kept.length);
  }

  // CI file in $GESPANN_WORK bound to the exact tested Git tree.
  if (!isValidPddCiFile(config.ci) || !work) return loaded("unreadable");
  const text = readLocalFileNoFollow(join(work, config.ci), PDD_MAX_BYTES);
  if (typeof text !== "string") return loaded(text.state);
  const hints = parseEntries(text)?.map((e) => e.hint);
  if (!hints) return loaded("unreadable");

  const pins: string[] = [];
  if (config.tree) pins.push(config.tree.toLowerCase());
  const headerPin = CI_TREE_HEADER_RE.exec(text.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0] ?? "")?.[1];
  if (headerPin) pins.push(headerPin.toLowerCase());
  const sidecar = readLocalFileNoFollow(join(work, `${config.ci}.tree`), 128);
  if (sidecar === UNREADABLE) return loaded("unreadable");
  if (typeof sidecar === "string") {
    const sha = sidecar.trim().toLowerCase();
    if (!SHA40_RE.test(sha)) return loaded("stale");
    pins.push(sha);
  }
  const headTree = repoDir ? gitRev(repoDir, "HEAD^{tree}") : null;
  if (!headTree || !pins.length || pins.some((p) => p !== headTree)) return loaded("stale");
  if (repoDir && base && diffAgainstBase(repoDir, base, config) === "gate") return loaded("changed", [], hints.length);
  return loaded("used", hints);
}

/** Saves metadata-only PDD status to `$GESPANN_WORK/pdd.json` (never raw report text or hints). */
export function writePddState(work: string, { state, file, origin, usable, ignored }: PddSource): void {
  writeFileSync(join(work, PDD_FILE), `${JSON.stringify({ state, file, origin, usable, ignored }, null, 2)}\n`);
}

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

/** Reads and validates metadata-only PDD status from `$GESPANN_WORK/pdd.json`. */
export function readPddState(work: string): PddSource | undefined {
  const text = readLocalFileNoFollow(join(work, PDD_FILE), 4096);
  if (typeof text !== "string") return undefined;
  try {
    const { state, file, origin, usable, ignored } = (JSON.parse(text) as Partial<PddSource> | null) ?? {};
    if (
      !state ||
      !PDD_STATES.has(state) ||
      typeof file !== "string" ||
      (origin !== "commit" && origin !== "ci") ||
      !(origin === "commit" ? isValidPddReportPath(file) : isValidPddCiFile(file)) ||
      !isCount(usable) ||
      !isCount(ignored)
    ) {
      return undefined;
    }
    return { state, file, origin, usable, ignored };
  } catch {
    return undefined;
  }
}
