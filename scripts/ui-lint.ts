// Guards the design system (web/DESIGN.md): pages use tokens and the primitives in
// web/src/components/ui/, not their own colours, font sizes, arbitrary values or controls.
//
//   node scripts/ui-lint.ts            fails when a file has more violations than web/ui-lint-allow.json allows
//   node scripts/ui-lint.ts --update   lowers the allowance to what is left after you fixed some (never raises it)
//
// The allowlist holds today's violations per file and rule. It may only shrink: fix a page, run --update,
// commit the smaller list. A new violation means using a token or a primitive, or adding one to components/ui/.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export type Rule = "colour" | "font-size" | "arbitrary" | "control";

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
    fix: "use the type scale: text-title, text-body, text-small or text-label",
  },
  arbitrary: {
    // Grid templates and container-query breakpoints are layout, which pages own; every other arbitrary value is not.
    // Arbitrary font sizes and hex colours count under their own rule, not twice.
    patterns: [/(?<![\w@:/.-])(?![\w:]*(?:grid-cols|grid-rows|@min|@max)-\[|[\w@:/.-]*?(?:text-\[\d|-\[#))[\w@:/.-]*?-\[[^\]\s"'`]+\]/g, /(?<![\w-])[\w@:.-]+\/\[[^\]\s"'`]+\]/g],
    fix: "an arbitrary size, spacing, radius or colour belongs in a primitive in web/src/components/ui/, not in a page (grid templates are fine)",
  },
  control: {
    patterns: [/<(?:button|input|select|textarea|dialog)\b/g, /\brole=["'](?:tab|tablist|radio|radiogroup|switch|checkbox|dialog)["']/g],
    fix: "use Button, Input, Select, Textarea, Switch, Checkbox, Segmented, Chip, RadioList, Tabs or Dialog from components/ui.tsx",
  },
};

/** Files the rules do not apply to, each with the reason. */
export const EXEMPT: Record<string, string> = {
  "src/brand.ts": "draws the PR comment's SVG badges with GitHub's own colours",
  "src/gallery.tsx": "dev-only gallery of the primitives",
};

export interface Hit {
  file: string;
  line: number;
  rule: Rule;
  text: string;
}

/** Every violation in one file's source. `file` is relative to web/. */
export function scanSource(file: string, source: string): Hit[] {
  const hits: Hit[] = [];
  const lines = source.split("\n");
  lines.forEach((text, i) => {
    // Comments explain, they do not style.
    if (/^\s*(\/\/|\*|\/\*)/.test(text)) return;
    for (const [rule, { patterns }] of Object.entries(RULES) as [Rule, (typeof RULES)[Rule]][]) {
      for (const re of patterns) for (const m of text.matchAll(re)) hits.push({ file, line: i + 1, rule, text: m[0] });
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
    .filter((f) => !f.startsWith("src/components/ui/") && !(f in EXEMPT))
    .flatMap((f) => scanSource(f, readFileSync(join(web, f), "utf8")));
}

export type Allow = Record<string, Partial<Record<Rule, number>>>;

export function count(hits: Hit[]): Allow {
  const c: Allow = {};
  for (const h of hits) {
    const f = (c[h.file] ??= {});
    f[h.rule] = (f[h.rule] ?? 0) + 1;
  }
  return c;
}

/** Files and rules over their allowance, and those now under it. */
export function compare(found: Allow, allow: Allow): { over: { file: string; rule: Rule; found: number; allowed: number }[]; under: { file: string; rule: Rule; found: number; allowed: number }[] } {
  const over = [];
  const under = [];
  const files = new Set([...Object.keys(found), ...Object.keys(allow)]);
  for (const file of [...files].sort()) {
    for (const rule of Object.keys(RULES) as Rule[]) {
      const n = found[file]?.[rule] ?? 0;
      const a = allow[file]?.[rule] ?? 0;
      if (n > a) over.push({ file, rule, found: n, allowed: a });
      else if (n < a) under.push({ file, rule, found: n, allowed: a });
    }
  }
  return { over, under };
}

/** The allowance lowered to what was found; never higher than before. */
export function lowered(found: Allow, allow: Allow): Allow {
  const next: Allow = {};
  for (const file of Object.keys(allow).sort()) {
    for (const rule of Object.keys(RULES) as Rule[]) {
      const n = Math.min(found[file]?.[rule] ?? 0, allow[file]?.[rule] ?? 0);
      if (n > 0) (next[file] ??= {})[rule] = n;
    }
  }
  return next;
}

function main(): void {
  const web = resolve(dirname(fileURLToPath(import.meta.url)), "../web");
  const listFile = join(web, "ui-lint-allow.json");
  const allow = JSON.parse(readFileSync(listFile, "utf8")) as Allow;
  const hits = scan(web);
  const found = count(hits);
  if (process.argv.includes("--update")) {
    writeFileSync(listFile, `${JSON.stringify(lowered(found, allow), null, 2)}\n`);
  }
  const { over, under } = compare(found, process.argv.includes("--update") ? lowered(found, allow) : allow);
  for (const o of over) {
    console.error(`web/${o.file}: ${o.found} ${o.rule} violation(s), ${o.allowed} allowed. Fix: ${RULES[o.rule].fix}.`);
    for (const h of hits.filter((h) => h.file === o.file && h.rule === o.rule)) console.error(`  web/${h.file}:${h.line}  ${h.text}`);
  }
  if (under.length) console.log(`ui-lint: ${under.length} allowance(s) in web/ui-lint-allow.json are higher than needed. Run \`npm run ui-lint -- --update\` and commit the smaller list.`);
  if (over.length) {
    console.error("\nThe rules: web/DESIGN.md. Do not raise web/ui-lint-allow.json; use a token or a primitive instead.");
    process.exit(1);
  }
  console.log(`ui-lint: ok (${hits.length} known violations left in web/ui-lint-allow.json).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
