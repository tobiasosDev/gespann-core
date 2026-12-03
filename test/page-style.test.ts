import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PAGE_TOKENS, pageCss, pageFonts } from "../src/server/page-style.ts";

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
