import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * The look of the pages the server renders itself (published release notes, the agent sign-in, instance
 * setup): the web app's tokens from web/src/index.css, light or dark as the system says. These pages have
 * no theme switch and no script. test/page-style.test.ts checks that the values match index.css.
 */
export const PAGE_TOKENS = {
  light: { background: "#eeefe9", foreground: "#17162b", card: "#f8f8f4", "muted-foreground": "#4c4b61", border: "#d2d3c9", input: "#85867b", primary: "#3a27e8", "primary-foreground": "#ffffff", bad: "#b3204a", mat: "#ffffff", stage: "#0c0b1c" },
  dark: { background: "#121126", foreground: "#ecebf5", card: "#1b1a33", "muted-foreground": "#a9a8c3", border: "#2d2b4d", input: "#6e6c9a", primary: "#a597ff", "primary-foreground": "#0c0b1c", bad: "#ff8fab", mat: "#222222", stage: "#08070f" },
} as const;

/** The built app's font files (hashed names), so server pages use the same self-hosted fonts. */
export interface PageFonts {
  text?: string;
  display?: string;
}

/** Finds the Latin Archivo and Geist Pixel files in the built web app's assets; none in a dev checkout without a build. */
export function pageFonts(webDir: string | undefined): PageFonts {
  const dir = webDir && join(webDir, "assets");
  if (!dir || !existsSync(dir)) return {};
  const files = readdirSync(dir);
  const find = (prefix: string) => {
    const f = files.find((name) => name.startsWith(prefix) && name.endsWith(".woff2"));
    return f && `/assets/${f}`;
  };
  return { text: find("archivo-latin-wght-normal-"), display: find("geist-pixel-latin-elsh-normal-") };
}

const vars = (t: Record<string, string>) => Object.entries(t).map(([k, v]) => `--${k}:${v}`).join(";");

/** The shared CSS: tokens for both themes, the fonts, and the base of body, links and focus. */
export function pageCss(fonts: PageFonts = {}): string {
  const face = (family: string, url: string | undefined, weight: string) =>
    url ? `@font-face{font-family:"${family}";src:url("${url}") format("woff2");font-weight:${weight};font-display:swap}` : "";
  return [
    face("Archivo", fonts.text, "100 900"),
    face("Geist Pixel", fonts.display, "400"),
    `:root{color-scheme:light dark;${vars(PAGE_TOKENS.light)}}`,
    `@media (prefers-color-scheme:dark){:root{${vars(PAGE_TOKENS.dark)}}}`,
    `body{margin:0;background:var(--background);color:var(--foreground);font:16px/1.55 Archivo,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}`,
    `.display{font-family:"Geist Pixel",ui-monospace,monospace;font-weight:400;letter-spacing:0}`,
    `a{color:inherit}:focus-visible{outline:2px solid var(--primary);outline-offset:2px}`,
  ].join("\n");
}
