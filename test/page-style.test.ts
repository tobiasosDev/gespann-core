import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { PAGE_TOKENS, pageCss, pageFonts } from "../src/server/page-style.ts";
import { releasePage } from "../src/server/releases.ts";

const css = readFileSync(new URL("../web/src/index.css", import.meta.url), "utf8");
function block(selector: string): Record<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  assert.ok(start >= 0, `index.css has a ${selector} block`);
  const body = css.slice(start, css.indexOf("\n}", start));
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], (m[2] ?? "").trim()]));
}

test("server pages use the web app's colour tokens in both themes", () => {
  for (const [theme, selector] of [["light", ":root"], ["dark", ".dark"]] as const) {
    const app = block(selector);
    for (const [name, value] of Object.entries(PAGE_TOKENS[theme])) assert.equal(value, app[name], `${theme} --${name}`);
  }
});

test("server pages follow the system theme and load only the app's own fonts", () => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-page-style-"));
  try {
    assert.deepEqual(pageFonts(dir), {});
    mkdirSync(join(dir, "assets"));
    for (const f of ["archivo-latin-wght-normal-AbC1.woff2", "archivo-latin-ext-wght-normal-x.woff2", "geist-pixel-latin-elsh-normal-Zz9.woff2", "index-1.css"]) writeFileSync(join(dir, "assets", f), "");
    const fonts = pageFonts(dir);
    assert.deepEqual(fonts, { text: "/assets/archivo-latin-wght-normal-AbC1.woff2", display: "/assets/geist-pixel-latin-elsh-normal-Zz9.woff2" });
    const out = pageCss(fonts);
    assert.match(out, /@media \(prefers-color-scheme:dark\)\{:root\{--background:#121126/);
    assert.match(out, /src:url\("\/assets\/archivo-latin-wght-normal-AbC1\.woff2"\)/);
    assert.doesNotMatch(out, /https?:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Every page or snippet of HTML the server writes itself takes its colours from PAGE_TOKENS through
 * var(--…): a hard-coded colour (an inline style left from the old always-dark pages) reads in one
 * theme and vanishes in the other. The mirror is the tester's own frame around the copy, never shown
 * to a user, so it keeps its fixed colours.
 */
test("server-rendered pages hold no colour of their own outside the tokens", () => {
  const root = new URL("../src/", import.meta.url);
  const exempt = new Set(["server/page-style.ts", "verify/mirror.ts"]);
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts") && !exempt.has(f.split(sep).join("/")));
  assert.ok(files.length > 20, "the scan sees the server");
  const found: string[] = [];
  for (const f of files) {
    readFileSync(new URL(f, root), "utf8").split("\n").forEach((line, i) => {
      const at = `src/${f}:${i + 1}`;
      if (/\sstyle="/.test(line)) found.push(`${at} inline style attribute`);
      if (/(?:^|[{;"\s])(?:color|background(?:-color)?|border(?:-[a-z]+)?|outline|fill|stroke)\s*:[^;"}]*(?:#[0-9a-f]{3,8}\b|rgba?\(|hsla?\()/i.test(line)) found.push(`${at} colour value`);
    });
  }
  assert.deepEqual(found, [], "use var(--token) from page-style.ts; add a missing token to PAGE_TOKENS and index.css");
});

test("server pages use only token colours once the token block is set", () => {
  const css = pageCss();
  const tokensEnd = css.indexOf("}}", css.indexOf("@media (prefers-color-scheme:dark)")) + 2;
  assert.doesNotMatch(css.slice(tokensEnd), /#[0-9a-f]{3,8}\b|rgba?\(/i);
  const notes = releasePage({ title: "November", intro: "", features: [], others: [] }, "2026-11", (f) => f, "/n.md");
  const body = notes.slice(notes.indexOf(css) + css.length);
  assert.doesNotMatch(body, /#[0-9a-f]{3,8}\b|rgba?\(|style="/i);
});
