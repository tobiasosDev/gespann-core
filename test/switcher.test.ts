import assert from "node:assert/strict";
import { test } from "node:test";
import { isShortcut, listing, score } from "../web/src/switcher.ts";

const p = (id: number, repo: string) => ({ id, repo });
const names = (l: ReturnType<typeof listing<{ id: number; repo: string }>>) => l.groups.flatMap((g) => g.projects.map((x) => x.repo));

test("a search ranks the repository name first, then a word in it, then owner/name, then letters in order", () => {
  assert.equal(score("acme/checkout-web", "check"), 0);
  assert.equal(score("acme/checkout-web", "web"), 1);
  assert.equal(score("acme/checkout-web", "acme/c"), 2);
  assert.equal(score("acme/checkout-web", "kout"), 3);
  assert.equal(score("acme/checkout-web", "chw"), 4);
  assert.equal(score("acme/checkout-web", "xyz"), null);
  const all = [p(1, "acme/web-shop"), p(2, "acme/checkout-web"), p(3, "labs/web"), p(4, "acme/wallet-backend")];
  assert.deepEqual(names(listing(all, " Web ", [], null)), ["labs/web", "acme/web-shop", "acme/checkout-web"], "letters in order (w…e…b in wallet-backend) only when nothing has the text itself");
  assert.deepEqual(names(listing(all, "wbk", [], null)), ["acme/wallet-backend"]);
});

test("without a search: recent first (not the open one), then every project by owner; at most `shown` rows", () => {
  const all = Array.from({ length: 80 }, (_, i) => p(i + 1, `${i % 2 ? "labs" : "acme"}/svc-${String(i + 1).padStart(2, "0")}`));
  const l = listing(all, "", [5, 3, 999, 7], 3, 50);
  assert.deepEqual(l.groups.map((g) => g.title), ["Recent", "acme", "labs"]);
  assert.deepEqual(l.groups[0]?.projects.map((x) => x.id), [5, 7], "the open project and a deleted one are not recent");
  assert.equal(names(l).length, 50);
  assert.deepEqual([l.shown, l.matches], [50, 80]);
  assert.ok(!l.groups.slice(1).some((g) => g.projects.some((x) => x.id === 5)), "a recent project is listed once");
  const one = listing([p(1, "acme/a"), p(2, "acme/b")], "", [], null);
  assert.deepEqual(one.groups.map((g) => g.title), [null], "one owner: no heading");
});

test("2000 projects: a keystroke's listing takes a few milliseconds", () => {
  const all = Array.from({ length: 2000 }, (_, i) => p(i, `org-${i % 40}/service-${i}`));
  const t = performance.now();
  for (const q of ["s", "se", "ser", "serv", "service-1", "s1x"]) listing(all, q, [1, 2], 3);
  const each = (performance.now() - t) / 6;
  assert.ok(each < 25, `${each.toFixed(1)} ms per keystroke`);
});

test("the shortcut is ⌘K on Apple devices and Ctrl+K elsewhere, and nothing else", () => {
  const k = (o: Partial<KeyboardEvent>, apple: boolean) => isShortcut({ key: "k", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o }, apple);
  assert.ok(k({ metaKey: true }, true));
  // On a Mac, Ctrl+K deletes to the end of the line in a text field: it stays the field's.
  assert.ok(!k({ ctrlKey: true }, true));
  assert.ok(k({ ctrlKey: true, key: "K" }, false));
  assert.ok(!k({ metaKey: true }, false), "the Windows key is not Ctrl");
  for (const apple of [true, false]) {
    assert.ok(!k({}, apple));
    assert.ok(!k({ ctrlKey: true, metaKey: true }, apple));
    assert.ok(!k({ ctrlKey: true, shiftKey: true }, apple));
    assert.ok(!k({ metaKey: true, key: "j" }, apple));
  }
});
