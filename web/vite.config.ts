import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
// eslint-disable-next-line no-restricted-imports -- Vite reads the notices at build time.
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "gespann-asset-licenses",
      apply: "build",
      generateBundle() {
        const licenses = {
          "LICENSE.txt": "../LICENSE",
          "Archivo.txt": "../node_modules/@fontsource-variable/archivo/LICENSE",
          "Geist-Pixel.txt": "../node_modules/@fontsource-variable/geist-pixel/LICENSE",
          "Fragment-Mono.txt": "../node_modules/@fontsource/fragment-mono/LICENSE",
          "Chariot-Race-art.txt": "./src/assets/chariot-race.txt",
          "Tailwind-CSS.txt": "../node_modules/tailwindcss/LICENSE",
        };
        // Vite's bundle license report covers JS modules, so ship the CSS and font notices too.
        for (const [name, path] of Object.entries(licenses)) {
          this.emitFile({
            type: "asset",
            fileName: `licenses/${name}`,
            source: readFileSync(new URL(path, import.meta.url), "utf8"),
          });
        }
      },
    },
    {
      // The Latin files of the three fonts load with the HTML, not after the CSS, so the first paint
      // already has them and text does not move when they arrive (index.css also sizes the fallbacks).
      name: "gespann-preload-fonts",
      apply: "build",
      transformIndexHtml(html, ctx) {
        const fonts = Object.keys(ctx.bundle ?? {}).filter((f) => /(archivo-latin-wght-normal|geist-pixel-latin-elsh-normal|fragment-mono-latin-400-normal)-[\w-]+\.woff2$/.test(f));
        return fonts.map((f) => ({ tag: "link", attrs: { rel: "preload", href: `/${f}`, as: "font", type: "font/woff2", crossorigin: "" }, injectTo: "head" as const }));
      },
    },
  ],
  build: {
    // Fonts stay files: the app's CSP (font-src 'self') blocks fonts inlined as data: URLs.
    assetsInlineLimit: (file) => (/\.woff2?$/.test(file) ? false : undefined),
    outDir: "../dist/web",
    emptyOutDir: true,
    license: { fileName: "licenses/third-party.md" },
  },
  server: { proxy: { "/api": "http://localhost:3000", "/auth": "http://localhost:3000", "/proof": "http://localhost:3000" } },
});
