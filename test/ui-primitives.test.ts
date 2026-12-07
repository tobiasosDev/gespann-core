// The shared UI primitives (web/src/components/ui/) rendered to HTML, as a plain form would submit them.
// Vite compiles the .tsx files, so the test sees exactly what the app ships.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import { openModal } from "../web/src/components/ui/focus.ts";

let vite: ViteDevServer;
// Loaded through Vite at runtime; the root tsconfig does not compile JSX, so the components stay untyped here.
let ui: Record<string, any>;

before(async () => {
  vite = await createServer({ configFile: false, root: "web", logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] } });
  ui = await vite.ssrLoadModule("/src/components/ui.tsx");
});
after(() => vite?.close());

const html = (el: ReactElement) => renderToStaticMarkup(el);
/** The opening tag of the first `tag` element in `markup`. */
const tagOf = (markup: string, tag: string) => markup.match(new RegExp(`<${tag}\\b[^>]*>`))?.[0] ?? "";

test("a Checkbox works in a plain form: name, value and defaultChecked reach the input, no onChange needed", () => {
  const input = tagOf(html(h(ui.Checkbox, { label: "Publish details", name: "publishDetails", value: "yes", defaultChecked: true, form: "f" })), "input");
  assert.match(input, /type="checkbox"/);
  assert.match(input, /name="publishDetails"/);
  assert.match(input, /value="yes"/);
  assert.match(input, /form="f"/);
  assert.match(input, /checked=""/, "defaultChecked ticks the box");
});

test("a Switch is a native checkbox with the switch role, so a form submits it and it takes defaultChecked", () => {
  const input = tagOf(html(h(ui.Switch, { label: "Merge gate", name: "gate", defaultChecked: true, required: true })), "input");
  assert.match(input, /type="checkbox"/);
  assert.match(input, /role="switch"/);
  assert.match(input, /name="gate"/);
  assert.match(input, /checked=""/);
  assert.match(input, /required=""/);
  assert.doesNotMatch(html(h(ui.Switch, { label: "Merge gate", checked: false, onChange: () => {} })), /checked=""/);
});

test("Segmented, RadioList and Chip submit their value under a name and start from a default without onChange", () => {
  const options = [
    { value: "linux", label: "Web app" },
    { value: "macos", label: "iOS app" },
  ];
  const seg = html(h(ui.Segmented, { label: "Platform", name: "platform", defaultValue: "macos", options }));
  assert.match(seg, /<input type="hidden" name="platform" value="macos"\/>/);
  assert.match(tagOf(seg.slice(seg.indexOf('data-value="macos"') - 200), "button"), /aria-checked="true"/);

  const radios = html(h(ui.RadioList, { label: "Model", name: "model", defaultValue: "macos", options }));
  const radio = (v: string) => radios.match(new RegExp(`<input[^>]*value="${v}"[^>]*>`))?.[0] ?? "";
  assert.match(radio("macos"), /name="model"/);
  assert.match(radio("macos"), /checked=""/);
  assert.doesNotMatch(radio("linux"), /checked=""/);

  const chip = html(h(ui.Chip, { name: "branch", value: "main", defaultOn: true }, "main"));
  assert.match(chip, /aria-pressed="true"/);
  assert.match(chip, /<input type="hidden" name="branch" value="main"\/>/);
  assert.doesNotMatch(html(h(ui.Chip, { name: "branch", value: "main" }, "main")), /type="hidden"/, "an off chip submits nothing, like an unticked checkbox");
});

test("Select puts className on the <select>, so callers can size the control; layout goes on wrapperClassName", () => {
  const out = html(h(ui.Select, { className: "h-12 font-mono", wrapperClassName: "w-40", defaultValue: "a" }, h("option", { value: "a" }, "A")));
  assert.match(tagOf(out, "select"), /class="[^"]*\bh-12\b[^"]*\bfont-mono\b/);
  assert.doesNotMatch(tagOf(out, "select"), /\bh-11\b/, "the caller's height replaces the default one");
  assert.match(tagOf(out, "span"), /\bw-40\b/);
  assert.doesNotMatch(tagOf(out, "span"), /h-12/);
});

test("on phones every control is at least 44 px to touch: fields and buttons grow, small controls get a hit area", () => {
  for (const el of [h(ui.Input, {}), h(ui.Select, {}, h("option", {}, "A"))]) assert.match(html(el), /\bh-11 sm:h-9\b/);
  assert.match(html(h(ui.Button, {}, "Save")), /\bh-11 sm:h-9\b/);
  assert.match(html(h(ui.Button, { size: "icon", "aria-label": "Refresh" })), /\bsize-11 sm:size-9\b/);
  for (const el of [
    h(ui.Button, { size: "sm" }, "Rerun"),
    h(ui.Button, { size: "icon-sm", "aria-label": "Close" }),
    h(ui.Chip, {}, "main"),
    h(ui.Segmented, { label: "x", options: [{ value: "a", label: "A" }] }),
    h(ui.Checkbox, { label: "x" }),
    h(ui.Switch, { label: "x" }),
  ])
    assert.match(html(el), /\bui-hit\b/);
  assert.match(html(h(ui.Tabs, { label: "Proof", idBase: "p", value: "a", onChange: () => {}, items: [{ value: "a", label: "A" }] })), /\bh-11 sm:h-8\b/);
});

test("OutcomeBadge takes a className like every other primitive", () => {
  assert.match(html(h(ui.OutcomeBadge, { outcome: "pass", className: "ml-2" })), /\bml-2\b/);
});

/** A dialog and a document, enough for openModal: what has focus, what is inside the dialog. */
function fakePage() {
  const body = { isConnected: true, focus() {} };
  const doc: { activeElement: unknown; body: unknown } = { activeElement: body, body };
  const el = (name: string) => ({ name, isConnected: true, focus() { doc.activeElement = this; } });
  const opener = el("opener");
  const inside = el("inside");
  const dialog = {
    open: false,
    ownerDocument: doc,
    showModal() { this.open = true; inside.focus(); },
    close() { this.open = false; },
    contains: (x: unknown) => x === inside,
  };
  return { doc, body, opener, inside, dialog, el };
}

test("closing a Dialog puts focus back on what opened it, not on <body>", () => {
  const p = fakePage();
  p.opener.focus();
  const close = openModal(p.dialog as unknown as HTMLDialogElement);
  assert.equal(p.dialog.open, true);
  assert.equal(p.doc.activeElement, p.inside);
  close();
  assert.equal(p.dialog.open, false);
  assert.equal(p.doc.activeElement, p.opener);
});

test("closing a Dialog leaves focus alone when an action moved it elsewhere, or when the opener is gone", () => {
  const p = fakePage();
  p.opener.focus();
  const close = openModal(p.dialog as unknown as HTMLDialogElement);
  const field = p.el("new field");
  field.focus();
  close();
  assert.equal(p.doc.activeElement, field);

  const q = fakePage();
  q.opener.focus();
  const close2 = openModal(q.dialog as unknown as HTMLDialogElement);
  q.opener.isConnected = false;
  close2();
  assert.equal(q.doc.activeElement, q.inside, "a removed opener cannot take focus");
});

/** Classes that change how an image's own pixels look: never on customer media or the element around it. */
const DIMS = /\b(?:opacity-(?!100\b)\d+|grayscale|sepia|saturate-\d+|brightness-\d+|contrast-\d+|hue-rotate-\d+|invert|mix-blend-[a-z-]+)\b/;
/** Each <button>…<img> pair in `markup`: the button's and the image's class lists. */
// A thumbnail: its button, the media frame inside it when the button is not the frame itself, and the image.
const thumbs = (markup: string) =>
  [...markup.matchAll(/<button\b([^>]*)>\s*(?:<div\b([^>]*)>\s*)?<img\b[^>]*class="([^"]*)"/g)].map((m) => {
    const button = m[1] ?? "";
    const frame = m[2] ?? button;
    return { button: /class="([^"]*)"/.exec(button)?.[1] ?? "", frame: /class="([^"]*)"/.exec(frame)?.[1] ?? "", surface: /data-media-frame="(\w+)"/.exec(frame)?.[1], img: m[3] ?? "" };
  });

test("screenshot thumbnails keep the customer's colours: the selected one is outlined, none is dimmed or tinted", async () => {
  const { ProofStrip } = await vite.ssrLoadModule("/src/components/RunProof.tsx");
  const items = ["a", "b", "c"].map((key) => ({ key, label: `Check ${key}`, thumb: `/p/${key}.png` }));
  const strip = thumbs(html(h(ProofStrip, { items, selected: "b", onSelect: () => {} })));
  assert.equal(strip.length, 3);
  for (const t of strip) assert.doesNotMatch(`${t.button} ${t.frame} ${t.img}`, DIMS);
  for (const t of strip) assert.equal(t.surface, "mat", "each thumbnail sits on the mat");
  assert.match(strip[1]?.frame ?? "", /ring-2 ring-info/, "the selected thumbnail has a ring");
  assert.doesNotMatch(strip[0]?.frame ?? "", /ring-2/);

  const { ShotViewer } = await vite.ssrLoadModule("/src/components/Shots.tsx");
  const shots = ["a", "b", "c"].map((k) => ({ src: `/p/${k}.png`, caption: `Shot ${k}` }));
  const film = thumbs(html(h(ShotViewer, { shots, index: 1, onIndex: () => {}, onClose: () => {} })));
  assert.equal(film.length, 3);
  for (const t of film) assert.doesNotMatch(`${t.button} ${t.img}`, DIMS);
  for (const t of film) assert.equal(t.surface, "stage", "the viewer's strip stays on the dark stage");
  assert.match(film[1]?.button ?? "", /ring-2/, "the open screenshot is outlined in the strip");
});

test("a selected Segmented option carries the info ring, not only a fill", () => {
  const seg = html(h(ui.Segmented, { label: "Theme", value: "b", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] }));
  const [a, b] = [...seg.matchAll(/<button\b[^>]*>/g)].map((m) => m[0]);
  assert.match(b ?? "", /aria-checked="true"[^>]*class="[^"]*\bui-selected\b/);
  assert.doesNotMatch(a ?? "", /ui-selected/);
});
