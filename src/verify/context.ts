import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Pre-computed PR context packet embedded into the tester prompt so the agent starts Turn 1
 * with PR text, diff summary (or full small diff), and CI e2e coverage already in hand instead
 * of spending 1-2 extra shell turns reading files and grepping git.
 */

export const DIFF_PATCH_FILE = "diff.patch";
export const DIFF_STAT_FILE = "diff-stat.txt";
export const PR_INLINE_MAX = 3000;
export const ISSUES_INLINE_MAX = 2500;
export const DIFF_INLINE_MAX = 10_000;
const MAX_CI_FILES = 60;
const MAX_STAT_LINES = 60;

export interface ContextPacket {
  prText?: string;
  prTruncated?: boolean;
  issuesText?: string;
  issuesTruncated?: boolean;
  diffStat?: string;
  diffInline?: string;
  diffFile?: string;
  ciFiles?: string[];
  /** Whether the PR title/body/diff appears to make a speed/performance claim. */
  speedClaim: boolean;
}

const CI_FILE_RE = /(e2e|playwright|cypress|integration|\.github\/workflows|\.buildkite|\.gitlab-ci)/i;
const SPEED_CLAIM_RE =
  /\b(faster|slower|latency|p50|p95|p99|speedup|speed[- ]?up|fewer queries|less memory|caching|batching|benchmark|throughput|reduce[ds]?\s+(?:time|latency|duration)|cut\s+(?:active\s+)?run\s+(?:time|duration))\b/i;

export function hasSpeedClaim(prText?: string, diff?: string | null): boolean {
  if (prText && SPEED_CLAIM_RE.test(prText)) return true;
  if (!diff) return false;
  // Check only added/modified diff lines or headers up to 32 KB so huge diffs stay fast.
  return SPEED_CLAIM_RE.test(diff.slice(0, 32_768));
}

function readClipped(file: string, max: number): { text: string; truncated: boolean } | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const raw = readFileSync(file, "utf8").trim();
    if (!raw) return undefined;
    if (raw.length <= max) return { text: raw, truncated: false };
    return { text: `${raw.slice(0, max).trimEnd()}\n…`, truncated: true };
  } catch {
    return undefined;
  }
}

export function listCiFiles(repoDir: string): string[] {
  const r = spawnSync("git", ["-C", repoDir, "ls-files"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 15_000 });
  if (r.status !== 0) return [];
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && CI_FILE_RE.test(l))
    .slice(0, MAX_CI_FILES);
}

export function diffStat(repoDir: string, base: string, head: string): string | undefined {
  const r = spawnSync("git", ["-C", repoDir, "diff", "--stat", "--no-color", `${base}...${head}`, "--"], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    timeout: 30_000,
  });
  if (r.status !== 0) return undefined;
  const lines = r.stdout.trim().split("\n");
  if (!lines.length || !lines[0]) return undefined;
  if (lines.length <= MAX_STAT_LINES) return lines.join("\n");
  return [...lines.slice(0, MAX_STAT_LINES - 1), `… (${lines.length - MAX_STAT_LINES + 1} more lines in ${DIFF_STAT_FILE})`].join("\n");
}

/** Collects and writes the run's context packet inside `work` from the merged checkout `repoDir`. */
export function buildContextPacket(repoDir: string, base: string, head: string, work: string, diff: string | null | undefined): ContextPacket {
  mkdirSync(work, { recursive: true });
  const pr = readClipped(join(work, "pr.md"), PR_INLINE_MAX);
  const issues = readClipped(join(work, "issues.md"), ISSUES_INLINE_MAX);
  const stat = diffStat(repoDir, base, head);
  if (stat) writeFileSync(join(work, DIFF_STAT_FILE), `${stat}\n`);
  let diffFile: string | undefined;
  let diffInline: string | undefined;
  if (typeof diff === "string") {
    diffFile = join(work, DIFF_PATCH_FILE);
    writeFileSync(diffFile, diff);
    if (diff.length <= DIFF_INLINE_MAX) diffInline = diff.trim();
  }
  const ciFiles = listCiFiles(repoDir);
  return {
    ...(pr ? { prText: pr.text, prTruncated: pr.truncated } : {}),
    ...(issues ? { issuesText: issues.text, issuesTruncated: issues.truncated } : {}),
    ...(stat ? { diffStat: stat } : {}),
    ...(diffInline ? { diffInline } : {}),
    ...(diffFile ? { diffFile } : {}),
    ciFiles,
    speedClaim: hasSpeedClaim(pr?.text, diff),
  };
}

/** Formats a pre-computed context packet for inclusion at the end of the tester prompt. */
export function formatContextPacket(ctx: ContextPacket, work: string): string[] {
  const lines: string[] = ["", "Pre-collected PR context (already read for you — do not re-run `cat pr.md`, `git diff` or `git ls-files` unless you need lines beyond what is shown):"];
  if (ctx.prText) {
    lines.push("", `PR text${ctx.prTruncated ? ` (truncated; full in ${work}/pr.md)` : ""}:`, ctx.prText);
  }
  if (ctx.issuesText) {
    lines.push("", `Linked issues${ctx.issuesTruncated ? ` (truncated; full in ${work}/issues.md)` : ""}:`, ctx.issuesText);
  }
  if (ctx.ciFiles) {
    lines.push("", `Repo e2e/CI files (${ctx.ciFiles.length}): ${ctx.ciFiles.length ? ctx.ciFiles.join(", ") : "none"}`);
  }
  if (ctx.diffStat) {
    lines.push("", "Diff stat:", ctx.diffStat);
  }
  if (ctx.diffInline) {
    lines.push("", "Full PR diff:", "```diff", ctx.diffInline, "```");
  } else if (ctx.diffFile) {
    lines.push("", `Full PR diff is saved at ${ctx.diffFile}. Read only the changed files you need.`);
  }
  return lines;
}
