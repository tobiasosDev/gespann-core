import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { commentBadges, faviconSvg, MARK_PATH } from "../web/src/brand.ts";

test("brand assets stay in sync with web/src/brand.ts", () => {
  const favicon = readFileSync("web/public/favicon.svg", "utf8");
  assert.equal(favicon, faviconSvg(), "web/public/favicon.svg drifted; run node scripts/render-brand.ts");
  assert.ok(favicon.includes(MARK_PATH));
  for (const [name, svg] of Object.entries(commentBadges())) {
    assert.equal(readFileSync(`web/public/badges/${name}.svg`, "utf8"), svg, `web/public/badges/${name}.svg drifted; run node scripts/render-brand.ts`);
  }
  assert.ok(commentBadges().view?.includes(MARK_PATH), "the View in gespann button carries the mark");
});
