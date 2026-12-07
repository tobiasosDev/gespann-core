// The Setup page's key list (web/src/components/Access.tsx) rendered to HTML: who sees the approve buttons.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

let vite: ViteDevServer;
// Loaded through Vite at runtime; the root tsconfig does not compile JSX, so the component stays untyped here.
let AccessCard: any;

before(async () => {
  vite = await createServer({ configFile: false, root: "web", logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] } });
  ({ AccessCard } = await vite.ssrLoadModule("/src/components/Access.tsx"));
});
after(() => vite?.close());

const entry = { name: "STRIPE_KEY", about: "payments", paths: ["billing/**"], hosts: [] };
const policy = (carried: boolean) => ({
  origin: carried ? "carried" : "manager", by: null, at: null, repair: false, entries: [entry],
  confirm: carried ? { token: "c" } : null,
  proposed: carried ? null : { token: "p", entries: [entry, { ...entry, name: "MAPS_KEY", about: "maps" }] },
  first_setup: false, legacy_worker: null,
});
const card = (carried: boolean, approves: boolean) =>
  renderToStaticMarkup(h(AccessCard, { projectId: 1, entries: [], policy: policy(carried), branch: "main", own: true, approves, focus: null, onChange: async () => {} }));

test("only the person who added the project sees the approve buttons; a repository admin is told who approves", () => {
  for (const carried of [false, true]) {
    const button = carried ? "Confirm this list" : "Approve proposed list";
    // A repository admin manages the project (own) but the server answers 403 to their approval.
    const admin = card(carried, false);
    assert.ok(!admin.includes(button), `${button}: no button that can only fail`);
    assert.ok(admin.includes("Only the person who added this project can approve it."), "says who approves");
    const creator = card(carried, true);
    assert.ok(creator.includes(button), `${button}: the creator approves`);
    assert.ok(!creator.includes("Only the person who added this project"));
  }
});
