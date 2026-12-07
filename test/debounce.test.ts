import assert from "node:assert/strict";
import { test } from "node:test";
import { debounce } from "../web/src/live.ts";

test("a search sends one request when typing pauses, not one per key", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent: string[] = [];
  const search = debounce((q: string) => sent.push(q), 250);
  for (const q of ["O", "Ol", "Old", "Olde", "Older"]) {
    search(q);
    t.mock.timers.tick(80);
  }
  assert.deepEqual(sent, [], "nothing while the keys come faster than the pause");
  t.mock.timers.tick(250);
  assert.deepEqual(sent, ["Older"]);

  search("Older c");
  search.now();
  assert.deepEqual(sent, ["Older", "Older c"], "Enter sends at once");
  t.mock.timers.tick(500);
  assert.equal(sent.length, 2, "and not again afterwards");

  search("x");
  search.cancel();
  t.mock.timers.tick(500);
  assert.equal(sent.length, 2, "a cleared field drops what was waiting");
});
