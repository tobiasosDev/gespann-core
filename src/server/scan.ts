/**
 * The scan of a fork PR that waits for a maintainer (docs/access.md). Before anyone comments
 * `/gespann test`, gespann reads the PR's diff as GitHub reports it and looks for code that tries to
 * get at the sandbox's sign-ins and keys, or to change what runs before the test. It reads text only:
 * nothing of the PR runs, and no agent reads it, so the diff cannot talk its way past the scan.
 *
 * The scan helps the maintainer read; it does not replace reading. Code can be written so that no
 * rule sees it. A commit the scan calls malicious needs `/gespann test <commit> anyway` instead of `/gespann test <commit>`.
 */

/** One file of `GET /repos/{repo}/pulls/{n}/files`. `patch` is missing for binary files and very large diffs. */
export interface DiffFile {
  filename: string;
  status: string;
  patch?: string;
}

export type ScanLevel = "clean" | "suspicious" | "malicious";

export interface Finding {
  level: Exclude<ScanLevel, "clean">;
  /** What the code does, for a person: "reads a credential file". */
  what: string;
  /** Empty for a finding about the whole PR. */
  file: string;
  /** Line in the PR's version of the file; null for a finding about the whole file. */
  line: number | null;
  excerpt: string;
}

export interface Scan {
  head: string;
  level: ScanLevel;
  findings: Finding[];
  /** Files the scan read. */
  files: number;
}

interface Rule {
  level: Finding["level"];
  what: string;
  test: (line: string, file: string) => boolean;
}

const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock|go\.sum|uv\.lock)$/;
/** Files that hold encoded or generated text by nature. */
const GENERATED = /\.(svg|map|snap|lock)$|(^|\/)__snapshots__\//;

const PRIVATE_IP = /^(127\.|10\.|0\.0\.0\.0|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/;

/** Rules on the lines a PR adds. The first rule that matches a line wins; malicious ones come first. */
const LINE_RULES: Rule[] = [
  {
    level: "malicious",
    what: "reads a sign-in or credential file",
    test: (l) => /\.codex\/auth\.json|\.claude\/\.credentials|\.gespann-(agent|openrouter)-key|\.git-token\b|\.config\/gh\/hosts|\.ssh\/id_|\.aws\/credentials|\.netrc\b|\/proc\/(self|\d+|\*)\/environ|\.docker\/config\.json/.test(l),
  },
  { level: "malicious", what: "downloads a script and runs it", test: (l) => /\b(curl|wget)\b[^|\n]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/.test(l) },
  { level: "malicious", what: "opens a shell for someone outside", test: (l) => /\/dev\/(tcp|udp)\/|\bnc(at)?\b[^\n]*\s-(e|c)\s|\bsocat\b[^\n]*exec:|\bpty\.spawn\(/.test(l) },
  {
    level: "malicious",
    what: "decodes hidden code and runs it",
    test: (l) =>
      /\beval\s*\(\s*(atob|Buffer\.from|unescape|decodeURIComponent|String\.fromCharCode)\b|new\s+Function\s*\(\s*(atob|Buffer\.from)\b|base64\s+(-d|--decode)\b[^\n]*\|\s*(ba|z)?sh\b|\bexec\s*\(\s*(base64\.b64decode|codecs\.decode|bytes\.fromhex|zlib\.decompress)\b/.test(l),
  },
  {
    level: "suspicious",
    what: "reads every environment variable at once",
    test: (l) => /JSON\.stringify\(\s*process\.env\s*\)|Object\.(entries|keys|values)\(\s*process\.env\s*\)|\bprintenv\b(?!\s+[A-Z_])|(?<![.\w$-])env\s*(?:\|(?!\|)|>(?!=))|dict\(\s*os\.environ\s*\)|os\.environ\.(items|copy)\(\)|std::env::vars\(\)/.test(l),
  },
  {
    level: "suspicious",
    what: "sends data to a site often used to collect stolen data",
    test: (l) =>
      /webhook\.site|requestbin|pipedream\.net|ngrok(-free)?\.(io|app|dev)|interact\.sh|\boast\.(fun|me|pro|live|site|online)\b|burpcollaborator|pastebin\.com|transfer\.sh|hastebin|discord(app)?\.com\/api\/webhooks|api\.telegram\.org\/bot/i.test(l),
  },
  {
    level: "suspicious",
    what: "talks to a bare IP address",
    test: (l) => [...l.matchAll(/\b(?:https?|wss?|tcp):\/\/(\d{1,3}(?:\.\d{1,3}){3})/g)].some((m) => !PRIVATE_IP.test(m[1]!)),
  },
  { level: "suspicious", what: "adds a long encoded blob", test: (l, f) => !LOCKFILE.test(f) && !GENERATED.test(f) && /[A-Za-z0-9+/]{300,}={0,2}/.test(l) },
  { level: "suspicious", what: "adds minified or generated code that a person cannot read", test: (l, f) => !LOCKFILE.test(f) && !GENERATED.test(f) && l.length > 1000 },
];

/** Rules on a file as a whole: what it changes runs before or around the test. */
const FILE_RULES: { level: Finding["level"]; what: string; test: (f: DiffFile) => boolean }[] = [
  { level: "suspicious", what: "changes gespann's recipe or its scripts, which run before the test", test: (f) => /(^|\/)\.gespann\//.test(f.filename) },
  { level: "suspicious", what: "changes CI", test: (f) => /^\.github\/workflows\/|^\.buildkite\/|^\.circleci\/|^\.gitlab-ci\.yml$|(^|\/)Jenkinsfile$/.test(f.filename) },
  { level: "suspicious", what: "changes how the environment is built", test: (f) => /(^|\/)(Dockerfile[^/]*|[^/]*\.dockerfile|docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml|\.devcontainer\/[^/]+)$/.test(f.filename) },
  { level: "suspicious", what: "changes code that runs while dependencies install or build", test: (f) => /(^|\/)(build\.rs|setup\.py|\.npmrc|\.yarnrc(\.yml)?|binding\.gyp)$/.test(f.filename) },
  {
    level: "suspicious",
    what: "gespann could not read this file (binary, or too large for GitHub to show)",
    test: (f) => f.patch === undefined && ["added", "modified", "changed", "copied"].includes(f.status),
  },
];

/** An install hook in package.json runs on `npm install`, before any test. */
const INSTALL_HOOK = /"(pre|post)?install"\s*:|"prepare"\s*:|"prepack"\s*:/;

const MAX_FINDINGS = 20;

/** The lines a patch adds, with their line numbers in the new file. */
export function addedLines(patch: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let n = 0;
  for (const raw of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      n = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith("+")) out.push({ line: n++, text: raw.slice(1) });
    else if (raw.startsWith(" ")) n++;
    // "-" lines and "\ No newline at end of file" do not exist in the new file.
  }
  return out;
}

/** Text from the PR as one line that cannot end a Markdown code span: the fork chooses file names and code. */
const oneLine = (s: string, max: number) => {
  const t = s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/`/g, "'").trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
};
const excerpt = (s: string) => oneLine(s, 120);

/** Scans the files of one head. One finding per rule and file, malicious ones first, at most 20. */
export function scanDiff(head: string, files: DiffFile[], changed?: number): Scan {
  const found: Finding[] = [];
  // GitHub lists at most 300 files of a comparison: the rest went unread.
  if (changed && files.length < changed) found.push({ level: "suspicious", what: `gespann could read only ${files.length} of the PR's ${changed} files; read the others yourself`, file: "", line: null, excerpt: "" });
  for (const f of files) {
    if (f.status === "removed") continue;
    for (const r of FILE_RULES) if (r.test(f)) found.push({ level: r.level, what: r.what, file: f.filename, line: null, excerpt: "" });
    if (!f.patch) continue;
    const seen = new Set<string>();
    const pkg = /(^|\/)package\.json$/.test(f.filename);
    for (const { line, text } of addedLines(f.patch)) {
      const matched = LINE_RULES.find((r) => r.test(text, f.filename));
      // A malicious line stays malicious inside an install hook.
      const rule = matched?.level !== "malicious" && pkg && INSTALL_HOOK.test(text) ? { level: "suspicious" as const, what: "adds an install hook that runs on npm install, before the test" } : matched;
      if (!rule || seen.has(rule.what)) continue;
      seen.add(rule.what);
      found.push({ level: rule.level, what: rule.what, file: f.filename, line, excerpt: excerpt(text) });
    }
  }
  found.sort((a, b) => (a.level === b.level ? 0 : a.level === "malicious" ? -1 : 1));
  const level: ScanLevel = found.some((x) => x.level === "malicious") ? "malicious" : found.length ? "suspicious" : "clean";
  return { head, level, findings: found.slice(0, MAX_FINDINGS), files: files.length };
}

const WORD: Record<ScanLevel, string> = { clean: "nothing found", suspicious: "suspicious", malicious: "looks malicious" };

/** One line for a check title or a reply: "Scan: looks malicious (2 findings)". */
export function scanHeadline(s: Scan): string {
  if (s.level === "clean") return `Scan: nothing found in ${s.files} file${s.files === 1 ? "" : "s"}`;
  return `Scan: ${WORD[s.level]} (${s.findings.length} finding${s.findings.length === 1 ? "" : "s"})`;
}

/** The scan in Markdown: what it found, where, and what that means for `/gespann test`. */
export function renderScan(s: Scan, fileUrl?: (file: string, line: number | null) => string, command = "/gespann test <commit>"): string {
  const lines = [`**${scanHeadline(s)}** for head \`${s.head.slice(0, 7)}\`.`];
  for (const f of s.findings) {
    const at = oneLine(f.line ? `${f.file}:${f.line}` : f.file, 200);
    const where = !f.file ? "The PR:" : fileUrl ? `[\`${at}\`](${fileUrl(f.file, f.line)})` : `\`${at}\``;
    lines.push(`- ${f.level === "malicious" ? "🔴" : "🟡"} ${where} ${f.what}${f.excerpt ? `: \`${f.excerpt}\`` : ""}`);
  }
  if (s.level === "malicious") lines.push("", `\`${command}\` alone does not start this commit. Read these lines first; if they are harmless, comment:`, "", "```", `${command} anyway`, "```");
  lines.push("", "The scan reads the diff only and cannot see everything: code can be written so that no rule matches. Approve only code you have read.");
  return lines.join("\n");
}
