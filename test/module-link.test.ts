import assert from "node:assert/strict";
import { test } from "node:test";
import { moduleLink } from "../web/src/module-link.ts";

test("a module's link on the Settings page opens only https: and mailto:", () => {
  assert.equal(moduleLink("mailto:hello@gespann.app?subject=Enterprise"), "mailto:hello@gespann.app?subject=Enterprise");
  assert.equal(moduleLink("https://gespann.app/#pricing"), "https://gespann.app/#pricing");
  assert.equal(moduleLink("javascript:alert(1)"), null);
  assert.equal(moduleLink("JavaScript:alert(1)"), null);
  assert.equal(moduleLink("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(moduleLink("http://gespann.app"), null);
  assert.equal(moduleLink("/settings"), null);
  assert.equal(moduleLink(undefined), null);
});
