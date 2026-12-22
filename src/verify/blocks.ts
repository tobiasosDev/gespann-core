import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";

/**
 * Building blocks a host adds to gespann's own catalog (docs/kits.md#blocks-from-the-host): stand-ins
 * for outside HTTP services. The host describes each one as data with a small program. gespann runs the
 * program behind a server of its own, so one rule holds for all of them: a call the program does not
 * answer fails, is written down, and keeps the run from passing. A stand-in never pretends.
 */
export interface HostBlock {
  /** Its name in a recipe's `uses`: lower-case letters, digits and dashes. */
  name: string;
  /** What it stands in for, in a few words, as the Setup page and the report name it. */
  about: string;
  /** The variables it sets; `$URL` in a value is the block's address. */
  provides: Record<string, string>;
  /** One line for the tester: how to use it and what it cannot show. `$VAR` is filled in once it runs. */
  note: string;
  options?: Record<string, HostBlockOption>;
  /** An ES module without imports of its own files. Its default export is a `BlockFactory`. */
  program: string;
}

export interface HostBlockOption {
  about: string;
  /** `url`: an http address on the copy, which may use `$VAR` from $GESPANN_ENV. `text`: anything on one line. */
  kind: "url" | "text";
  default?: string;
}

/** What a block's program gets. */
export interface BlockContext {
  /** The block's own address, without a trailing slash. */
  url: string;
  /** An option as the recipe set it; variables are read at the time of the call, so `env.up` may set them. */
  option(name: string): string | undefined;
  /** A new id: `cus_` and 24 characters. */
  id(prefix: string): string;
  /** Answers a call the block supports only in part: it fails and counts as uncovered, with this reason. */
  uncovered(why: string): Response;
  /**
   * Sends a webhook to the copy. Only addresses on this machine are allowed: a block never reaches the
   * real service or anything else outside. Tries again for a few seconds while nothing answers. Never
   * throws: a webhook that could not be sent answers status 0 and counts as uncovered.
   */
  deliver(url: string, init: { headers: Record<string, string>; body: string }): Promise<{ status: number }>;
  /** One line in the block's log, which the tester can read. */
  log(line: string): void;
}

export type BlockHandler = (req: Request) => Response | undefined | Promise<Response | undefined>;
export type BlockFactory = (ctx: BlockContext) => BlockHandler;

/** The option every host block has: uncovered calls the recipe's author accepts. */
export const IGNORE_OPTION: HostBlockOption = {
  about: "uncovered calls the tests do not depend on, separated by commas (`POST /v1/usage`, `GET /v1/stats/*`): they still fail, but do not block the run",
  kind: "text",
};

const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const VARIABLE = /^[A-Z][A-Z0-9_]{1,63}$/;
const OPTION = /^[a-z][a-zA-Z0-9]{0,31}$/;
const MAX_PROGRAM = 4 * 1024 * 1024;
const line = (v: unknown, max: number): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= max && !/[\r\n]/.test(v);
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Why this is no usable block, or nothing. */
function problemOf(b: unknown): string | undefined {
  if (!record(b)) return "not an object";
  if (typeof b.name !== "string" || !NAME.test(b.name)) return "name: lower-case letters, digits and dashes";
  if (!line(b.about, 120)) return "about: one line";
  if (!line(b.note, 1000)) return "note: one line";
  if (!record(b.provides) || !Object.keys(b.provides).length) return "provides: at least one variable";
  for (const [k, v] of Object.entries(b.provides)) {
    if (!VARIABLE.test(k) || k.startsWith("GESPANN_")) return `provides.${k}: an environment variable in upper case, not starting with GESPANN_`;
    if (!line(v, 500)) return `provides.${k}: one line`;
  }
  if (b.options !== undefined && !record(b.options)) return "options: a mapping";
  for (const [k, o] of Object.entries(b.options ?? {})) {
    if (!OPTION.test(k) || k === "ignore") return `options.${k}: not a usable name`;
    if (!record(o) || !line(o.about, 300) || (o.kind !== "url" && o.kind !== "text") || (o.default !== undefined && !line(o.default, 500))) return `options.${k}: needs about and kind (url or text)`;
  }
  if (typeof b.program !== "string" || !b.program.trim() || b.program.length > MAX_PROGRAM) return "program: the source of an ES module, at most 4 MB";
  return undefined;
}

/** The usable blocks of a list; the others are left out and named in `problems`. */
export function readHostBlocks(list: unknown, taken: string[] = []): { blocks: HostBlock[]; problems: string[] } {
  if (list === undefined || list === null) return { blocks: [], problems: [] };
  if (!Array.isArray(list)) return { blocks: [], problems: ["blocks: must be a list"] };
  const blocks: HostBlock[] = [];
  const problems: string[] = [];
  const names = new Set(taken);
  for (const [i, b] of list.entries()) {
    const problem = problemOf(b) ?? (names.has((b as HostBlock).name) ? "the name is taken" : undefined);
    if (problem) problems.push(`blocks[${i}]${record(b) && typeof b.name === "string" ? ` ${b.name.slice(0, 32)}` : ""}: ${problem}`);
    else {
      names.add((b as HostBlock).name);
      blocks.push(b as HostBlock);
    }
  }
  return { blocks, problems };
}

/** The file the server leaves in its data directory and the orchestrator puts into each sandbox. */
export const BLOCKS_FILE = "blocks.json";

/** Writes the host's blocks for the orchestrator, or removes the file when there are none. */
export function publishBlocks(dataDir: string, blocks: HostBlock[]): void {
  const file = join(dataDir, BLOCKS_FILE);
  if (!blocks.length) return rmSync(file, { force: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(blocks));
  renameSync(`${file}.tmp`, file);
}

/** A call a block could not answer, as it left it in `$GESPANN_WORK/misses/<block>.jsonl`. */
export interface Uncovered {
  method: string;
  path: string;
  why: string;
  /** The recipe's `ignore` option covers it. */
  ignored?: boolean;
}

const missesFile = (work: string, block: string) => join(work, "misses", `${block}.jsonl`);

export function readUncovered(work: string, block: string): Uncovered[] {
  let text: string;
  try {
    text = readFileSync(missesFile(work, block), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Uncovered);
}

/**
 * A path as the log and the report show it: a segment that looks like an id or carries data becomes `*`,
 * and the query is left out. The report of a run can be public.
 */
export function plainPath(path: string): string {
  return path.split("?")[0]!.split("/").map((s) => (!s || /^(v\d{1,2}(beta\d{0,2}|alpha\d{0,2})?|[A-Za-z]{1,24}([_-][A-Za-z]{1,24}){0,3}|[A-Za-z]{1,24}:[A-Za-z]{1,24}|\d{4}-\d{2}-\d{2})$/.test(s) ? s : "*")).join("/");
}

/** Whether `ignore` ("POST /v1/usage, GET /v1/stats/*") names this call; a final `*` stands for the rest. */
export function ignores(list: string | undefined, method: string, path: string): boolean {
  return (list ?? "").split(",").some((entry) => {
    const [m, p] = entry.trim().split(/\s+/, 2);
    if (!m || !p || (m !== "*" && m.toUpperCase() !== method)) return false;
    return p.endsWith("*") ? path.startsWith(p.slice(0, -1)) : path === p;
  });
}

/** An address on this machine or in the copy's own container network; never anything outside. */
export function onCopy(url: string): boolean {
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    host = u.hostname.replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  return host === "localhost" || host.endsWith(".localhost") || host === "host.docker.internal" || host === "::1"
    || /^127\.\d+\.\d+\.\d+$/.test(host) || /^10\.\d+\.\d+\.\d+$/.test(host) || /^192\.168\.\d+\.\d+$/.test(host) || /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host);
}

/** The HTTP status and error type of an uncovered call: 400, so no SDK tries again (as in proxy.ts). */
export const UNCOVERED_TYPE = "gespann_uncovered_call";

export interface RunningBlock {
  url: string;
  close(): Promise<void>;
}

export interface BlockRun {
  block: HostBlock;
  options: Record<string, string>;
  work: string;
  /** Reads the copy's variables as they are now. */
  env(): Record<string, string | undefined>;
  log?(line: string): void;
}

/** Runs one block on 127.0.0.1 until closed. */
export async function startBlock(run: BlockRun): Promise<RunningBlock> {
  const { block, options, work } = run;
  const log = run.log ?? (() => {});
  mkdirSync(join(work, "misses"), { recursive: true });
  const file = join(work, `block-${block.name}.mjs`);
  writeFileSync(file, block.program);
  // The query makes a second start in one process (tests) load the program again.
  const factory = ((await import(`${pathToFileURL(file).href}?${randomBytes(4).toString("hex")}`)) as { default?: BlockFactory }).default;
  if (typeof factory !== "function") throw new Error(`building block "${block.name}" has no default export function`);

  const miss = (u: Uncovered) => appendFileSync(missesFile(work, block.name), `${JSON.stringify(u)}\n`);
  const refused = new WeakMap<Response, string>();
  const refuse = (why: string): Response => {
    const message = `gespann's stand-in for ${block.about} does not cover this call: ${why}. This is a gap of the test copy, not an answer of the real service.`;
    // `message` at the top as well: some SDKs only show that one.
    const res = Response.json({ type: "error", message, error: { type: UNCOVERED_TYPE, code: UNCOVERED_TYPE, message } }, { status: 400, headers: { "x-gespann-uncovered": "1", "x-should-retry": "false" } });
    refused.set(res, why);
    return res;
  };
  const option = (name: string): string | undefined => {
    const raw = options[name];
    if (raw === undefined) return undefined;
    const vars = run.env();
    return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, a?: string, b?: string) => vars[(a ?? b) as string] ?? "");
  };
  const ctx: BlockContext = {
    url: "",
    option,
    id: (prefix) => `${prefix}${randomBytes(12).toString("hex")}`,
    uncovered: refuse,
    async deliver(url, init) {
      const failed = (why: string) => {
        miss({ method: "WEBHOOK", path: onCopy(url) ? plainPath(new URL(url).pathname) : "*", why });
        log(`webhook not delivered: ${why}`);
        return { status: 0 };
      };
      if (!onCopy(url)) return failed("the recipe's webhook address is not on the copy");
      const until = Date.now() + 10_000;
      for (;;) {
        try {
          // No redirect: it could lead outside.
          const res = await fetch(url, { method: "POST", headers: init.headers, body: init.body, redirect: "manual", signal: AbortSignal.timeout(30_000) });
          await res.body?.cancel();
          log(`webhook to ${plainPath(new URL(url).pathname)}: ${res.status}`);
          return { status: res.status };
        } catch {
          if (Date.now() >= until) return failed("the app's webhook address did not answer");
          await new Promise((ok) => setTimeout(ok, 500));
        }
      }
    },
    log,
  };
  let handler: BlockHandler;
  const fetchHandler = async (req: Request): Promise<Response> => {
    const path = new URL(req.url).pathname;
    if (path === "/__gespann/health") return Response.json({ ok: true, block: block.name });
    // The browser asks for these by itself on a block's page; the app never does.
    if (req.method === "GET" && (path === "/favicon.ico" || path.startsWith("/.well-known/appspecific/"))) return new Response(null, { status: 404 });
    let res: Response;
    try {
      res = (await handler(req)) ?? refuse(`${req.method} ${plainPath(path)} is not in it`);
    } catch (err) {
      log(`${block.name} failed: ${(err as Error).stack ?? String(err)}`);
      res = refuse(`${req.method} ${plainPath(path)} failed inside the stand-in`);
    }
    const why = refused.get(res);
    if (why !== undefined) {
      miss({ method: req.method, path: plainPath(path), why, ...(ignores(options.ignore, req.method, path) ? { ignored: true } : {}) });
    }
    log(`${req.method} ${plainPath(path)} ${why === undefined ? res.status : `uncovered: ${why}`}`);
    return res;
  };
  return await new Promise<RunningBlock>((ok, fail) => {
    const server = serve({ fetch: fetchHandler, hostname: "127.0.0.1", port: 0 }, (info: AddressInfo) => {
      ctx.url = `http://127.0.0.1:${info.port}`;
      try {
        handler = factory(ctx);
      } catch (err) {
        server.close();
        return fail(err as Error);
      }
      ok({ url: ctx.url, close: () => new Promise((done) => server.close(() => done())) });
    });
    server.once("error", fail);
  });
}

/** The `KEY=value` lines the block adds to $GESPANN_ENV. */
export const blockEnv = (block: HostBlock, url: string): string =>
  Object.entries(block.provides).map(([k, v]) => `${k}=${v.replaceAll("$URL", url)}\n`).join("");
