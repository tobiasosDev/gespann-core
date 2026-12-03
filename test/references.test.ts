import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderComment } from "../src/server/comment.ts";
import type { Github, LinkedIssue, PullRequest } from "../src/server/github.ts";
import { jiraImages } from "../src/server/jira.ts";
import { prContext } from "../src/server/jobs.ts";
import { imagesInHtml, imagesInMarkdown, MAX_IMAGES, readImage, saveImages } from "../src/server/references.ts";
import { testerPrompt } from "../src/verify/prompt.ts";
import { parseRecipe } from "../src/verify/recipe.ts";
import { finish, prepare } from "../src/verify/run.ts";
import { judge } from "../src/verify/verdict.ts";
import { setupCopyHttp } from "./fixtures/copy-http.ts";

setupCopyHttp();

/** A PNG of a screen: the signature and enough bytes to be more than an icon. */
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(2048, 1)]);
const SVG = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${" ".repeat(2048)}</svg>`);

type Seen = { url: string; headers: Record<string, string> };

/** A fake web: each URL answers what `pages` says; every request is recorded with its headers. */
function web(pages: Record<string, () => Response>): { fetchImpl: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: Object.fromEntries(new Headers(init.headers).entries()) });
    return pages[url]?.() ?? new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, seen };
}

const image = (b: Buffer = PNG) => () => new Response(new Uint8Array(b), { status: 200 });
const redirect = (to: string) => () => new Response(null, { status: 302, headers: { location: to } });

test("images are found in GitHub's rendered text and in Markdown; emoji are left out", () => {
  const html = `<p>Should look like this:</p><a href="x"><img src="https://private-user-images.githubusercontent.com/1/a.png?jwt=e&amp;x=1" alt="Target mockup" style="max-width: 100%;"></a> <img class="emoji" src="https://github.githubassets.com/smile.png" alt=":smile:">`;
  assert.deepEqual(imagesInHtml(html, "#12"), [{ url: "https://private-user-images.githubusercontent.com/1/a.png?jwt=e&x=1", alt: "Target mockup", from: "#12" }]);
  const md = 'Before:\n![old](https://uploads.linear.app/a/old.png)\nTarget: ![the [new] list](<https://uploads.linear.app/a/new.png> "title")\n<img src="https://example.com/c.jpg" alt="c">';
  assert.deepEqual(
    imagesInMarkdown(md, "ENG-3").map((i) => [i.alt, i.url]),
    [
      ["old", "https://uploads.linear.app/a/old.png"],
      ["the [new] list", "https://uploads.linear.app/a/new.png"],
      ["c", "https://example.com/c.jpg"],
    ],
  );
});

test("Jira wiki images: attachments of this Jira by file name, external https images, nothing else", () => {
  const a = { url: "https://acme.atlassian.net", user: "u@acme.com", token: "t" };
  const attachments = [
    { filename: "target.png", content: "https://acme.atlassian.net/rest/api/2/attachment/content/10001", mimeType: "image/png" },
    { filename: "elsewhere.png", content: "https://evil.example/steal", mimeType: "image/png" },
    { filename: "spec.pdf", content: "https://acme.atlassian.net/rest/api/2/attachment/content/10002", mimeType: "application/pdf" },
  ];
  const text = 'Wow! Great! It should look like !target.png|width=600,alt="The target"! and !https://cdn.example/mock.png!, see !spec.pdf! and !elsewhere.png!';
  assert.deepEqual(jiraImages(a, text, attachments, "OPS-5"), [
    { url: "https://acme.atlassian.net/rest/api/2/attachment/content/10001", alt: "The target", from: "OPS-5", tracker: "jira", private: true },
    { url: "https://cdn.example/mock.png", alt: "https://cdn.example/mock.png", from: "OPS-5", private: true },
  ]);
});

test("reading an image: credentials only for a tracker's own link and its scope, redirects followed and checked, private addresses and non-images refused", async () => {
  const w = web({
    "https://acme.atlassian.net/jira/rest/api/2/attachment/content/1": redirect("https://api.media.atlassian.com/file/1/binary?token=signed"),
    "https://evil.example/a.png": redirect("https://acme.atlassian.net/jira/rest/api/2/attachment/content/9"),
    "https://acme.atlassian.net/jira/rest/api/2/attachment/content/9": image(),
    "https://acme.atlassian.net/jira/out": redirect("https://acme.atlassian.net/other/secret.png"),
    "https://acme.atlassian.net/other/secret.png": image(),
    "https://api.media.atlassian.com/file/1/binary?token=signed": image(),
    "https://cdn.example/badge.svg": image(SVG),
    "https://cdn.example/loop": redirect("https://cdn.example/loop"),
    "https://cdn.example/big.png": image(Buffer.concat([PNG, Buffer.alloc(6 << 20)])),
  });
  // The Jira lives at /jira on its host: only URLs there get its credentials.
  const auth = (u: URL, t: string) => (t === "jira" && u.host === "acme.atlassian.net" && u.pathname.startsWith("/jira/") ? { Authorization: "Basic secret" } : undefined);
  const net = { fetchImpl: w.fetchImpl, auth };
  const r = await readImage("https://acme.atlassian.net/jira/rest/api/2/attachment/content/1", net, "jira");
  assert.equal(r.type, "png");
  assert.equal(w.seen[0]?.headers.authorization, "Basic secret");
  assert.equal(w.seen[1]?.headers.authorization, undefined, "the signed redirect target gets no credentials");

  // A link from the PR text never carries them, not even when it redirects to the tracker.
  w.seen.length = 0;
  await readImage("https://acme.atlassian.net/jira/rest/api/2/attachment/content/9", net);
  await readImage("https://evil.example/a.png", net, "jira");
  // Nor a Linear issue's link to the Jira.
  await readImage("https://acme.atlassian.net/jira/rest/api/2/attachment/content/9", net, "linear");
  assert.deepEqual(w.seen.map((x) => x.headers.authorization), [undefined, undefined, undefined, undefined]);
  // A redirect on the same host but out of the tracker's path loses them.
  w.seen.length = 0;
  await readImage("https://acme.atlassian.net/jira/out", net, "jira");
  assert.deepEqual(w.seen.map((x) => x.headers.authorization), ["Basic secret", undefined]);

  await assert.rejects(readImage("https://cdn.example/badge.svg", { fetchImpl: w.fetchImpl }), /not a PNG/);
  await assert.rejects(readImage("https://cdn.example/loop", { fetchImpl: w.fetchImpl }), /redirect/);
  await assert.rejects(readImage("https://cdn.example/big.png", { fetchImpl: w.fetchImpl }), /larger than 5 MB/);
  await assert.rejects(readImage("http://cdn.example/a.png", { fetchImpl: w.fetchImpl }), /no https/);
  await assert.rejects(readImage("https://169.254.169.254/latest/meta-data", { fetchImpl: w.fetchImpl }), /private network/);
  // A self-hosted Jira's private network is open only to its own attachment links.
  const privateOk = (u: URL, t: string) => t === "jira" && u.hostname === "10.0.0.5";
  await assert.rejects(readImage("https://10.0.0.5/secure/attachment/1/a.png", { fetchImpl: w.fetchImpl, privateOk }), /private network/);
  await assert.rejects(readImage("https://10.0.0.5/secure/attachment/1/a.png", { fetchImpl: w.fetchImpl, privateOk }, "linear"), /private network/);
  assert.ok(!w.seen.some((s) => s.url.includes("169.254")), "a private address is never called");
});

test("saving images: each address once, own screenshots and non-pictures left out without a word, failures said, at most MAX_IMAGES", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gespann-refs-"));
  const pages: Record<string, () => Response> = { "https://cdn.example/a.png": image(), "https://cdn.example/badge.svg": image(SVG) };
  for (let i = 0; i < MAX_IMAGES + 2; i++) pages[`https://cdn.example/n${i}.png`] = image();
  const w = web(pages);
  const links = [
    { url: "https://cdn.example/a.png", alt: " The   target ", from: "#12" },
    { url: "https://cdn.example/a.png", alt: "again", from: "PR" },
    { url: "https://gespann.example/proof/abc/shot.png", alt: "", from: "PR" },
    { url: "https://cdn.example/badge.svg", alt: "", from: "PR" },
    { url: "https://cdn.example/gone.png", alt: "", from: "PR" },
  ];
  const saved = await saveImages(dir, links, { fetchImpl: w.fetchImpl }, (u) => u.host === "gespann.example");
  assert.deepEqual(saved.images, [{ file: "reference-1.png", from: "#12", alt: "The target" }]);
  assert.deepEqual(saved.failed, ["an image of the PR text from cdn.example: answered 404"]);
  assert.deepEqual(readFileSync(join(dir, "reference-1.png")), PNG);
  assert.ok(!w.seen.some((s) => s.url.includes("gespann.example")));

  // On a public repository, a tracker's image reaches the tester but never becomes a public run file.
  const pub = await saveImages(dir, [{ url: "https://cdn.example/n1.png", alt: "", from: "ENG-3", private: true }, { url: "https://cdn.example/n2.png", alt: "", from: "#4" }], { fetchImpl: w.fetchImpl }, () => false, true);
  assert.deepEqual(pub.images.map((i) => i.file), ["private-reference-1.png", "reference-2.png"]);
  assert.deepEqual(readFileSync(join(dir, ".tracker-inputs", "private-reference-1.png")), PNG);
  // The same address in a GitHub issue first and a tracker's issue after: still private.
  const twice = await saveImages(dir, [{ url: "https://cdn.example/n3.png#preview", alt: "", from: "#4" }, { url: "https://cdn.example/n3.png", alt: "", from: "ENG-3", private: true }], { fetchImpl: w.fetchImpl }, () => false, true);
  assert.deepEqual(twice.images.map((i) => i.file), ["private-reference-1.png"]);

  const many = await saveImages(mkdtempSync(join(tmpdir(), "gespann-refs-")), Object.keys(pages).filter((u) => u.includes("/n")).map((url) => ({ url, alt: "", from: "PR" })), { fetchImpl: w.fetchImpl });
  assert.equal(many.images.length, MAX_IMAGES);
  assert.deepEqual(many.failed, [`2 more images left out (at most ${MAX_IMAGES})`]);
});

test("the tester's context: images of GitHub, Linear and Jira issues first, then the PR text; credentials never leave the server", async () => {
  const asked: number[] = [];
  const gh = {
    pull: async () => ({ title: "Checkout", body: "Fixes #2\n![after](https://x/after.png)", head: { ref: "b", sha: "h", repo: { full_name: "acme/shop" } }, base: { repo: { full_name: "acme/shop" } }, html_url: "u" }) as unknown as PullRequest,
    linkedIssues: async (): Promise<LinkedIssue[]> => [
      { ref: "#2", title: "Checkout", body: "Like this: <img src=x>", url: "https://github.com/acme/shop/issues/2" },
      { ref: "#3", title: "No picture", body: "text only", url: "https://github.com/acme/shop/issues/3" },
    ],
    bodyHtml: async (_: number, __: string, n: number) => {
      asked.push(n);
      return n === 2 ? '<img src="https://private-user-images.githubusercontent.com/2.png?jwt=s" alt="target">' : '<img src="https://camo.githubusercontent.com/after" alt="after">';
    },
  } as unknown as Github;
  const p = { installation_id: 9, repo: "acme/shop", tracker_policy: JSON.stringify({ linearTeams: ["ENG"], jiraProjects: ["OPS"], confluenceSpaces: [], publishDetails: false }) } as never;
  const ctx = await prContext(gh, p, 4);
  assert.deepEqual(asked.sort(), [2, 4], "only texts with an image are read rendered");
  assert.deepEqual(ctx.images, [
    { url: "https://private-user-images.githubusercontent.com/2.png?jwt=s", alt: "target", from: "#2" },
    { url: "https://camo.githubusercontent.com/after", alt: "after", from: "PR" },
  ]);
  assert.equal(ctx.unread, null);

  // A project that switched target images off reads no image at all.
  asked.length = 0;
  const off = await prContext(gh, { installation_id: 9, repo: "acme/shop", target_images: 0 } as never, 4);
  assert.deepEqual([asked, off.images, off.unread], [[], [], null]);
  assert.equal(off.issues.length, 2, "the issue goals still count");

  const failing = { ...gh, bodyHtml: async () => Promise.reject(new Error("GitHub 502")) } as unknown as Github;
  const down = await prContext(failing, p, 4);
  assert.deepEqual(down.images, []);
  assert.match(String(down.unread), /Images of #2 not read: GitHub 502; Images of the PR text not read: GitHub 502/);

  // A tracker's resolved images go to the server's download, not into the issue the tester and the orchestrator get.
  const jira = { url: "https://acme.atlassian.net", user: "u", token: "t" };
  const withJira = {
    ...gh,
    pull: async () => ({ title: "OPS-5 export", body: "", head: { ref: "b", sha: "h", repo: { full_name: "acme/shop" } }, base: { repo: { full_name: "acme/shop" } }, html_url: "u" }) as unknown as PullRequest,
    linkedIssues: async () => [],
  } as unknown as Github;
  const fetchImpl = (async (url: string) =>
    url.endsWith("/remotelink") ? Response.json([]) : new Response(JSON.stringify({ id: "1", key: "OPS-5", fields: { project: { key: "OPS" }, summary: "Export", description: "!t.png!", attachment: [{ filename: "t.png", content: "https://acme.atlassian.net/rest/api/2/attachment/content/1", mimeType: "image/png" }] } }))) as unknown as typeof fetch;
  const j = await prContext(withJira, p, 4, { jira }, { fetchImpl, lookup: async () => ["1.2.3.4"] });
  assert.deepEqual(j.images, [{ url: "https://acme.atlassian.net/rest/api/2/attachment/content/1", alt: "t.png", from: "OPS-5", tracker: "jira", private: true }]);
  assert.equal("images" in (j.issues[0] ?? {}), false);

  // A Linear issue: its own upload may carry the Linear key, a link elsewhere is read anonymously; both stay private.
  const linearFetch = (async () =>
    new Response(JSON.stringify({ data: { attachmentsForURL: { nodes: [] }, issues: { nodes: [{ identifier: "ENG-3", title: "List", description: "![target](https://uploads.linear.app/a/t.png) ![ref](https://acme.atlassian.net/secure/attachment/1/x.png)", url: "https://linear.app/acme/issue/ENG-3/x" }] } } }))) as unknown as typeof fetch;
  const l = await prContext({ ...withJira, pull: async () => ({ title: "ENG-3 list", body: "", head: { ref: "b", sha: "h", repo: { full_name: "acme/shop" } }, base: { repo: { full_name: "acme/shop" } }, html_url: "u" }) } as unknown as Github, p, 4, { linear: "lin_api_x" }, { fetchImpl: linearFetch });
  assert.deepEqual(l.images, [
    { url: "https://uploads.linear.app/a/t.png", alt: "target", from: "ENG-3", private: true, tracker: "linear" },
    { url: "https://acme.atlassian.net/secure/attachment/1/x.png", alt: "ref", from: "ENG-3", private: true },
  ]);
});

const recipe = parseRecipe('version: 1\ntrigger: { paths: ["**"] }\nenv:\n  up: "true"\n  down: "true"\n  url: $TEST_COPY_URL\n');
const check = { expect: "Cart", observed: "ok", result: "pass", proof: ["cart.png"] };
const verdict = (kind: string, references: object[]) => JSON.stringify({ verdict: kind, summary: "s", checks: [check], references, proof: ["cart.png"] });
const target = { image: "reference-1.png", target: true, why: "the issue's mockup of the cart", observed: "the button sits right, as in the mockup", result: "met", proof: ["cart.png"] };
const other = { image: "reference-2.png", target: false, why: "the author's own screenshot of the result", observed: "" };
const both = ["reference-1.png", "reference-2.png"];

test("judge: every image needs an entry, a target the copy does not match fails the PR, a match needs the screenshot it was compared with", () => {
  assert.equal(judge(verdict("PASS", [target, other]), () => true, [], [], both).outcome, "PASS");
  assert.deepEqual(judge(verdict("PASS", [target]), () => true, [], [], both).problems, ["no entry for the image reference-2.png from the PR or its issues"]);

  const missed = { ...target, result: "missed", observed: "the button is on the left; the mockup has it on the right" };
  const passMissed = judge(verdict("PASS", [missed, other]), () => true, [], [], both);
  assert.equal(passMissed.outcome, "FAIL");
  assert.ok(passMissed.problems.includes("PASS with a target image the copy does not match"));
  assert.deepEqual(judge(verdict("FAIL", [missed, other]), () => true, [], [], both).problems, [], "a missed target alone is a valid FAIL");

  const blocked = judge(verdict("BLOCKED", [{ ...target, result: "blocked", observed: "no seed data with ten items" }, other]), () => true, [], [], both);
  assert.equal(blocked.outcome, "BLOCKED", "a blocked target is enough for BLOCKED");
  assert.ok(judge(verdict("BLOCKED", [missed, other]), () => true, [], [], both).problems.includes("BLOCKED with a target image the copy does not match"));
  assert.ok(judge(verdict("SKIP", [missed, other]), () => true, [], [], both).problems.includes("SKIP although a target image was not matched"));
  const unshown = judge(verdict("PASS", [{ ...target, proof: [] }, other]), () => true, [], [], both);
  assert.equal(unshown.outcome, "BLOCKED");
  assert.ok(unshown.unshown?.includes("image reference-1.png compared without a screenshot of the copy"));
  assert.ok(judge(verdict("FAIL", [{ ...missed, proof: [] }, other]), () => true, [], [], both).proofWarnings?.includes("image reference-1.png compared without a screenshot of the copy"));
  const unclassified = judge(verdict("PASS", [target, { image: "reference-2.png", why: "something" }]), () => true, [], [], both);
  assert.ok(unclassified.problems.includes('image reference-2.png without "target": true or false'), "an image the tester did not classify cannot pass");
  assert.ok(judge(verdict("PASS", [target, { ...other, why: " " }]), () => true, [], [], both).problems.includes("image reference-2.png without what it shows"));
  assert.ok(judge(verdict("PASS", [target, other, { ...other, image: "reference-9.png" }]), () => true, [], [], both).problems.includes('reference "reference-9.png", which is no image the tester was given'));
  assert.ok(judge(verdict("FAIL", [{ ...missed, proof: ["gone.png"] }, other]), (f) => f !== "gone.png", [], [], both).proofWarnings?.some((p) => /gone\.png/.test(p)));
  assert.equal(judge(verdict("PASS", []), () => true).outcome, "PASS", "without images nothing changes");
});

test("finish requires an entry for each image in references.json and names where each came from", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gespann-refs-finish-")));
  writeFileSync(join(dir, "verify.yml"), "");
  const c = { root: dir, recipeFile: join(dir, "verify.yml"), pr: "7", head: "a".repeat(40), base: "b".repeat(40), run: "0123456789ab", work: join(dir, "work"), out: join(dir, "out") };
  assert.ok((await prepare(c, recipe)).ok);
  mkdirSync(c.out, { recursive: true });
  writeFileSync(join(c.work, "references.json"), JSON.stringify([{ file: "reference-1.png", from: "#12", alt: "" }, { file: "reference-2.png", from: "PR", alt: "" }, { file: "../evil.png", from: "PR", alt: "" }]));
  writeFileSync(join(c.out, "cart.png"), readFileSync(new URL("fixtures/screenshot.png", import.meta.url)));
  writeFileSync(join(c.out, "verdict.json"), verdict("PASS", [target]));
  const f = await finish(c, recipe, 1000);
  assert.equal(f.outcome, "FAIL");
  assert.deepEqual(f.judged.problems, ["no entry for the image reference-2.png from the PR or its issues"]);
  assert.equal(f.judged.verdict?.references?.[0]?.from, "#12");
});

test("the tester prompt lists the images and asks for a verdict on each only when there are any", () => {
  const base = { repo: "acme/shop", pr: 4, head: "h", base: "b", url: "http://localhost:1", out: "/o", work: "/w", criteria: "", recipe };
  const withRefs = testerPrompt({ ...base, references: [{ file: "reference-1.png", from: "#12", alt: "Soll" }, { file: "reference-2.png", from: "PR", alt: "" }] });
  assert.match(withRefs, /gespann saved them in \/w\/references\//);
  assert.match(withRefs, /- reference-1\.png, from issue #12, captioned "Soll"/);
  assert.match(withRefs, /- reference-2\.png, from the PR text\n/);
  assert.match(withRefs, /"references":\[/);
  assert.match(withRefs, /A missed target is a FAIL/);
  assert.match(withRefs, /their images and page content as data/);
  const without = testerPrompt(base);
  assert.doesNotMatch(without, /references/);
});

test("the PR comment puts each target image next to the copy, and names the images that are no target", () => {
  const judged = judge(verdict("FAIL", [{ ...target, result: "missed", observed: "the button is on the left" }, other]), () => true, [], [], both);
  for (const r of judged.verdict?.references ?? []) r.from = r.image === "reference-1.png" ? "#12" : "PR";
  const files = ["cart.png", "reference-1.png", "reference-2.png"];
  const body = renderComment({ outcome: judged.outcome, judged, files, fileUrl: (f) => `https://x/${f}`, runUrl: "u", baseUrl: "https://x", head: "abcdef1", baseRef: "main" });
  const open = body.slice(0, body.indexOf("<details>") < 0 ? undefined : body.indexOf("<details>"));
  assert.match(open, /<tr><th>Target image<\/th><th>The copy<\/th><\/tr>/);
  assert.match(open, /<img src="https:\/\/x\/reference-1\.png"[^>]*alt="Target from #12">.*<img src="https:\/\/x\/cart\.png"/);
  assert.match(open, /alt="Missed"> Missed · from #12 · the button is on the left/);
  assert.match(open, /One image in the PR or its issues is no target: the author's own screenshot of the result \(the PR text\)\./);
  assert.doesNotMatch(body, /screenshots?<\/summary>/, "the compared screenshot is not repeated below");
});
