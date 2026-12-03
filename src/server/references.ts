import { mkdirSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { isPrivate, publicFetch } from "./jira.ts";

/**
 * Images in the PR text and the linked issues. One may show the intended result (a mockup, a design,
 * "should look like this"): gespann saves them all next to the run, the tester decides which are
 * targets and compares the copy with them (src/verify/prompt.ts, referenceRules).
 */

/** An image link as found, before it is read. Carries no credentials: `ImageNet.auth` adds them per URL. */
export interface ImageLink {
  url: string;
  alt: string;
  /** `PR`, or the issue's ref (`#12`, `ENG-123`). */
  from: string;
  /**
   * The tracker whose own upload or attachment this is: only that tracker's credentials (and, for a
   * self-hosted Jira, its private network) go with it. Any other link, also one in a tracker's issue,
   * is read anonymously, so a PR cannot point the owner's key at another file.
   */
  tracker?: Tracker;
  /** From a Linear or Jira issue, which may be private: never published with the run of a public repository. */
  private?: boolean;
}

export const TRACKER_INPUTS = ".tracker-inputs";

export type Tracker = "linear" | "jira";

/** A saved image, as the tester and the orchestrator get it. */
export interface SavedImage {
  /** `reference-1.png` in the run's directory. */
  file: string;
  from: string;
  alt: string;
}

/** How images are read. */
export interface ImageNet {
  fetchImpl?: typeof fetch | undefined;
  /** That tracker's credentials for this URL, when it is in their scope; asked only for the tracker's own link. */
  auth?: (url: URL, tracker: Tracker) => Record<string, string> | undefined;
  /** This URL of that tracker may be in a private network (a self-hosted Jira with JIRA_ALLOW_PRIVATE=1). */
  privateOk?: (url: URL, tracker: Tracker) => boolean;
}

export const MAX_IMAGES = 8;
const MAX_BYTES = 5 << 20;
const MAX_HOPS = 3;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", "#x27": "'" };
const unescape = (s: string) => s.replace(/&(amp|lt|gt|quot|#39|#x27);/g, (_, e: string) => ENTITIES[e] ?? "");
const attr = (tag: string, name: string) => new RegExp(String.raw`\s${name}\s*=\s*("([^"]*)"|'([^']*)')`, "i").exec(tag);

/** `<img>` tags of rendered HTML (GitHub's `body_html`, where private uploads carry a short-lived signed URL). */
export function imagesInHtml(html: string, from: string): ImageLink[] {
  const out: ImageLink[] = [];
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    // GitHub's own emoji and avatars are images too.
    if (/\sclass\s*=\s*["'][^"']*\bemoji\b/i.test(tag)) continue;
    const src = attr(tag, "src");
    const alt = attr(tag, "alt");
    const url = unescape(src?.[2] ?? src?.[3] ?? "");
    if (url) out.push({ url, alt: unescape(alt?.[2] ?? alt?.[3] ?? ""), from });
  }
  return out;
}

/** Markdown images (`![alt](url "title")`) and `<img>` tags in Markdown text (Linear descriptions). */
export function imagesInMarkdown(md: string, from: string): ImageLink[] {
  const out: ImageLink[] = [];
  for (const m of md.matchAll(/!\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\(\s*<?(https?:\/\/[^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/g)) out.push({ url: m[2] as string, alt: m[1] as string, from });
  out.push(...imagesInHtml(md, from));
  return out;
}

/** Read, but no picture the tester can open: an SVG badge, an HTML page. Left out without a word. */
class NoPicture extends Error {}

/** What an image is, from its first bytes; null for anything else (an SVG, an HTML sign-in page). */
export function imageType(head: Uint8Array): "png" | "jpg" | "gif" | "webp" | null {
  const b = Buffer.from(head.subarray(0, 12));
  const text = b.toString("latin1");
  if (b.toString("hex").startsWith("89504e470d0a1a0a")) return "png";
  if (b.toString("hex").startsWith("ffd8ff")) return "jpg";
  if (text.startsWith("GIF87a") || text.startsWith("GIF89a")) return "gif";
  if (b.length === 12 && text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "webp";
  return null;
}

/**
 * Reads one image: https only, public addresses only (unless `privateOk`), redirects checked hop by hop,
 * at most MAX_BYTES. For a `tracker`'s own link its credentials and network exception hold while the
 * redirects stay on the same origin and in their scope; after the first hop elsewhere (a signed
 * download) never again.
 */
export async function readImage(raw: string, net: ImageNet = {}, tracker?: Tracker): Promise<{ type: NonNullable<ReturnType<typeof imageType>>; data: Buffer }> {
  let url = new URL(raw);
  let source = tracker;
  for (let hop = 0; ; hop++) {
    const headers = (source && net.auth?.(url, source)) || {};
    const privateOk = (source && net.privateOk?.(url, source)) || false;
    if (url.protocol !== "https:" && !(privateOk && url.protocol === "http:")) throw new Error(`${url.protocol} is no https address`);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    // A name is checked when the connection resolves it (publicFetch); an address is checked here.
    if (!privateOk && isIP(host) && isPrivate(host)) throw new Error(`${host} is in a private network`);
    const res = await (net.fetchImpl ?? (privateOk ? fetch : publicFetch))(url.toString(), {
      headers: { Accept: "image/*", "User-Agent": "gespann", ...headers },
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const next = res.headers.get("location");
      if (!next || hop >= MAX_HOPS) throw new Error(`${res.status} without a usable redirect`);
      const to = new URL(next, url);
      // A signed redirect target needs no credentials, and a host that redirects elsewhere gets none back.
      if (to.origin !== url.origin) source = undefined;
      url = to;
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`answered ${res.status}`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = res.body?.getReader();
    for (;;) {
      const { done, value } = (await reader?.read()) ?? { done: true, value: undefined };
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader?.cancel();
        throw new Error(`larger than ${MAX_BYTES >> 20} MB`);
      }
      chunks.push(value);
    }
    const data = Buffer.concat(chunks);
    const type = imageType(data);
    if (!type) throw new NoPicture("not a PNG, JPEG, GIF or WebP image");
    return { type, data };
  }
}

/**
 * Reads the images and saves them in `dir` as `reference-<n>.<type>`, at most MAX_IMAGES, each address
 * once. An image that cannot be read is left out; `failed` says how many and why, for the run's log.
 * `skip` leaves out addresses that are no reference, e.g. this gespann's own screenshots in an earlier comment.
 * On a public repository, a tracker's image is saved as `private-reference-<n>`: the tester gets it, but
 * it never becomes a run file, whose links in the PR comment anyone can open.
 */
export async function saveImages(dir: string, links: ImageLink[], net: ImageNet = {}, skip: (url: URL) => boolean = () => false, publicRepo = false): Promise<{ images: SavedImage[]; failed: string[] }> {
  const seen = new Map<string, ImageLink & { parsed: URL }>();
  const wanted: (ImageLink & { parsed: URL })[] = [];
  for (const l of links) {
    let parsed: URL;
    try {
      parsed = new URL(l.url);
    } catch {
      continue;
    }
    // A fragment never reaches the server: `a.png#x` and `a.png` are the same image.
    parsed.hash = "";
    const known = seen.get(parsed.toString());
    // The same image in a GitHub issue and a tracker's issue: the tracker's privacy and credentials hold.
    if (known) {
      if (l.private) known.private = true;
      known.tracker ??= l.tracker;
      continue;
    }
    if (skip(parsed)) continue;
    const entry = { ...l, parsed };
    seen.set(parsed.toString(), entry);
    wanted.push(entry);
  }
  const read = await Promise.all(
    wanted.slice(0, MAX_IMAGES).map((l) =>
      readImage(l.parsed.toString(), net, l.tracker).then(
        (r) => ({ l, r, err: null }),
        (err: Error) => ({ l, r: null, err }),
      ),
    ),
  );
  const images: SavedImage[] = [];
  const failed: string[] = [];
  for (const { l, r, err } of read) {
    if (err instanceof NoPicture) continue;
    if (!r) {
      // The address may carry a signature; the host and where it was say enough.
      failed.push(`an image of ${l.from === "PR" ? "the PR text" : l.from} from ${l.parsed.host}: ${(err?.message ?? "").slice(0, 120)}`);
      continue;
    }
    const privateInput = l.private && publicRepo;
    const file = `${privateInput ? "private-" : ""}reference-${images.length + 1}.${r.type}`;
    const dest = privateInput ? join(dir, TRACKER_INPUTS) : dir;
    mkdirSync(dest, { recursive: true, mode: privateInput ? 0o700 : 0o755 });
    writeFileSync(join(dest, file), r.data, { mode: privateInput ? 0o600 : 0o644 });
    images.push({ file, from: l.from, alt: l.alt.replace(/\s+/g, " ").trim().slice(0, 200) });
  }
  if (wanted.length > MAX_IMAGES) failed.push(`${wanted.length - MAX_IMAGES} more images left out (at most ${MAX_IMAGES})`);
  return { images, failed };
}
