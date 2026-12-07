// Guards the design system (web/DESIGN.md): pages use tokens and the primitives in
// web/src/components/ui/, not their own colours, font sizes, arbitrary values or controls.
//
//   node scripts/ui-lint.ts            fails on new violations or a stale allowlist
//   node scripts/ui-lint.ts --update   rewrites the list to the listed violations still there (never adds one)
//
// The allowlist holds each violation that existed when the check came in: its file, rule, the
// offending text and the source line it sits on. A violation is matched by what it is, not only by
// where it is, so splitting or moving a file keeps its allowance:
//   1. the same rule, text and line in the same file (moved within it, or untouched);
//   2. the same rule and text in the same file (a line edited around the violation);
//   3. the same rule, text and line in another file (a line moved there, as when a page is split);
//   4. the same rule and text in another file (a line moved and edited).
// Each entry allows one hit. Everything left over fails. The list may only shrink: fix a page, run
// --update, commit the smaller list. A new violation means using a token or a primitive, or adding
// one to components/ui/.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export type Rule = "colour" | "font-size" | "arbitrary" | "control" | "media";

const PALETTE = "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|black|white";
const UTIL = "bg|text|border|border-[trblxy]|from|via|to|fill|stroke|ring|ring-offset|outline|divide|shadow|decoration|accent|caret|placeholder";

export const RULES: Record<Rule, { patterns: RegExp[]; fix: string }> = {
  colour: {
    patterns: [
      // A hex colour: with a letter in it (so "PR #412" is not one), or written as a Tailwind arbitrary value.
      /(?<![\w&])#(?=[0-9a-f]*[a-f])(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])|\[#[0-9a-f]{3,8}\]/gi,
      /(?<![a-z-])(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(/g,
      new RegExp(`(?<![\\w-])(?:${UTIL})-(?:${PALETTE})(?:-\\d{2,3})?(?:/\\d+)?(?![\\w-])`, "g"),
    ],
    fix: "use a colour token (bg-card, text-muted-foreground, text-bad, border-border …) from web/src/index.css",
  },
  "font-size": {
    patterns: [/(?<![\w-])text-(?:xs|sm|base|lg|[2-9]?xl)(?![\w-])/g, /(?<![\w-])text-\[\d[^\]]*\]/g, /\bfontSize\s*:/g],
    fix: "use the type scale: text-display, text-title, text-body, text-small or text-label",
  },
  arbitrary: {
    // Grid templates and container-query breakpoints are layout, which pages own; every other arbitrary value is not.
    // Arbitrary font sizes and hex colours count under their own rule, not twice.
    patterns: [
      /(?<![\w@:/.-])(?![\w:]*(?:grid-cols|grid-rows|@min|@max)-\[|[\w@:/.-]*?(?:text-\[\d|-\[#))[\w@:/.-]*?-\[[^\]\s"'`]+\]/g,
      /(?<![\w-])[\w@:.-]+\/\[[^\]\s"'`]+\]/g,
      // An arbitrary property, with or without a variant: [overflow-wrap:anywhere], sm:[mask-type:luminance].
      /(?<![\w\]-])\[-{0,2}[a-z][a-z-]*:(?!\/\/)[^\]\s"'`]+\]/g,
    ],
    fix: "an arbitrary size, spacing, radius, property or colour belongs in a primitive in web/src/components/ui/, not in a page (grid templates are fine)",
  },
  control: {
    patterns: [/<(?:button|input|select|textarea|dialog)\b/g, /\brole=["'](?:tab|tablist|radio|radiogroup|switch|checkbox|dialog)["']/g],
    fix: "use Button, Input, Select, Textarea, Switch, Checkbox, Segmented, Chip, RadioList, Tabs or Dialog from components/ui.tsx",
  },
  media: {
    patterns: [/<(?:img|video)\b/g],
    fix: "show customer media with MediaImage or MediaVideo (in a MediaFrame when the frame is a button or link), so it sits on the neutral mat; gespann's own art and avatars use Artwork",
  },
};

/** Files the rules do not apply to, each with the reason. */
export const EXEMPT: Record<string, string> = {
  "src/brand.ts": "draws the favicon and the PR comment's SVG badges, which live outside the app's CSS",
  "src/gallery.tsx": "dev-only gallery of the primitives",
};

export interface Hit {
  file: string;
  line: number;
  rule: Rule;
  text: string;
  /** The whole source line, trimmed and with runs of spaces collapsed, so re-indenting does not change it. */
  source: string;
}

const normalise = (line: string) => line.trim().replace(/\s+/g, " ");

/** Every violation in one file's source. `file` is relative to web/. */
export function scanSource(file: string, source: string): Hit[] {
  const hits: Hit[] = [];
  const lines = source.split("\n");
  lines.forEach((text, i) => {
    // Comments explain, they do not style.
    if (/^\s*(\/\/|\*|\/\*)/.test(text)) return;
    for (const [rule, { patterns }] of Object.entries(RULES) as [Rule, (typeof RULES)[Rule]][]) {
      for (const re of patterns) for (const m of text.matchAll(re)) hits.push({ file, line: i + 1, rule, text: m[0], source: normalise(text) });
    }
  });
  return hits;
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [join(dir, e.name)] : []));
}

/** All violations under web/src, outside the primitives and the exempt files. */
export function scan(web: string): Hit[] {
  return walk(join(web, "src"))
    .map((f) => relative(web, f).split(sep).join("/"))
    .sort()
    .filter((f) => !f.startsWith("src/components/ui/") && !(f in EXEMPT))
    .flatMap((f) => scanSource(f, readFileSync(join(web, f), "utf8")));
}

/** One allowed violation: `[rule, text, source line]`, grouped by file in web/ui-lint-allow.json. */
export type Entry = [rule: Rule, text: string, source: string];
export type Allow = Record<string, Entry[]>;

export interface Matched {
  /** Hits the list allows, each with the entry it used up. */
  allowed: { hit: Hit; file: string; entry: Entry }[];
  /** Hits no entry is left for: new violations. */
  fresh: Hit[];
  /** Entries no hit used: violations that were fixed. `--update` drops them. */
  unused: { file: string; entry: Entry }[];
}

/** Matches the hits to the allowlist in the four passes described at the top. */
export function match(hits: Hit[], allow: Allow): Matched {
  const pool = Object.entries(allow).flatMap(([file, entries]) => entries.map((entry) => ({ file, entry, used: false })));
  const allowed: Matched["allowed"] = [];
  let left = hits;
  // Same file before other files, so a new violation on a common line ("<button") never takes another file's entry.
  const passes: ((h: Hit, p: (typeof pool)[number]) => boolean)[] = [
    (h, p) => p.file === h.file && p.entry[2] === h.source,
    (h, p) => p.file === h.file,
    (h, p) => p.entry[2] === h.source,
    () => true,
  ];
  for (const same of passes) {
    const next: Hit[] = [];
    for (const h of left) {
      const p = pool.find((c) => !c.used && c.entry[0] === h.rule && c.entry[1] === h.text && same(h, c));
      if (p) {
        p.used = true;
        allowed.push({ hit: h, file: p.file, entry: p.entry });
      } else next.push(h);
    }
    left = next;
  }
  return { allowed, fresh: left, unused: pool.filter((p) => !p.used).map(({ file, entry }) => ({ file, entry })) };
}

/**
 * The allowlist after --update: one entry per allowed hit, at the place and on the line where it is now,
 * so the list follows a split or move. Fresh hits are never added, so no rule and no text ever gets more.
 */
export function updated(m: Matched): Allow {
  const next: Allow = {};
  for (const { hit } of [...m.allowed].sort((a, b) => a.hit.file.localeCompare(b.hit.file) || a.hit.line - b.hit.line)) (next[hit.file] ??= []).push([hit.rule, hit.text, hit.source]);
  return next;
}

/** The list for a fresh start: every hit. Only for bringing the check in, never to get a page through. */
export function baseline(hits: Hit[]): Allow {
  return updated({ allowed: hits.map((hit) => ({ hit, file: hit.file, entry: [hit.rule, hit.text, hit.source] })), fresh: [], unused: [] });
}

/** JSON with one entry per line, so a diff of the list shows exactly which violations went away. */
export function serialise(allow: Allow): string {
  const files = Object.keys(allow).sort();
  if (!files.length) return "{}\n";
  const body = files.map((f) => `  ${JSON.stringify(f)}: [\n${(allow[f] ?? []).map((e) => `    ${JSON.stringify(e)}`).join(",\n")}\n  ]`).join(",\n");
  return `{\n${body}\n}\n`;
}

/** Allowed violations per rule, for the summary and the never-rises check. */
export function totals(allow: Allow): Record<Rule, number> {
  const t = { colour: 0, "font-size": 0, arbitrary: 0, control: 0, media: 0 };
  for (const entries of Object.values(allow)) for (const [rule] of entries) t[rule]++;
  return t;
}

function main(): void {
  const web = resolve(dirname(fileURLToPath(import.meta.url)), "../web");
  const listFile = join(web, "ui-lint-allow.json");
  const allow = JSON.parse(readFileSync(listFile, "utf8")) as Allow;
  const hits = scan(web);
  const m = match(hits, allow);
  const update = process.argv.includes("--update");
  if (update) writeFileSync(listFile, serialise(updated(m)));
  for (const h of m.fresh) console.error(`web/${h.file}:${h.line}  ${h.rule}: ${h.text}\n  Fix: ${RULES[h.rule].fix}.`);
  const moved = m.allowed.filter((a) => a.file !== a.hit.file || a.entry[2] !== a.hit.source).length;
  const stale = !update && (m.unused.length > 0 || moved > 0);
  if (stale)
    console.error(`ui-lint: ${m.unused.length} listed violation(s) are gone and ${moved} moved. Run \`npm run ui-lint -- --update\` and commit the list.`);
  if (m.fresh.length) {
    console.error(`\n${m.fresh.length} new violation(s). The rules: web/DESIGN.md. Do not add to web/ui-lint-allow.json; use a token or a primitive instead.`);
  }
  if (stale || m.fresh.length) process.exit(1);
  console.log(`ui-lint: ok (${m.allowed.length} known violations left in web/ui-lint-allow.json).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
