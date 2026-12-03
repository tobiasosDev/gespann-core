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
          "Geist.txt": "../node_modules/@fontsource-variable/geist/LICENSE",
          "Geist-Mono.txt": "../node_modules/@fontsource-variable/geist-mono/LICENSE",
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
  ],
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
    license: { fileName: "licenses/third-party.md" },
  },
  server: { proxy: { "/api": "http://localhost:3000", "/auth": "http://localhost:3000", "/proof": "http://localhost:3000" } },
});
