import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { commentBadges, faviconSvg } from "../web/src/brand.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
writeFileSync(resolve(root, "web/public/favicon.svg"), faviconSvg(), "utf8");
mkdirSync(resolve(root, "web/public/badges"), { recursive: true });
for (const [name, svg] of Object.entries(commentBadges())) writeFileSync(resolve(root, `web/public/badges/${name}.svg`), svg, "utf8");
