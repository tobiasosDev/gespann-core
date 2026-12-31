import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { CLI_BIN } from "./kits.ts";
import { MARKER } from "./mirror.ts";
import { type Box, screenshot } from "./run.ts";
import { findMarker, grabScreen, sizeOfFile } from "./sizes.ts";
import { noteFootage } from "./footage.ts";
import { writeProgress } from "./timings.ts";

/**
 * Batched headed browser runner (`gespann batch`) for fast, low-token acceptance checks.
 *
 * Instead of 40-60 individual click/snapshot/progress LLM turns, the tester pipes one compact
 * JSON plan (setup + checks) to `gespann batch <work> <out>`. It drives a real Chromium window
 * on `$DISPLAY` (via Playwright when installed, or built-in Chrome DevTools Protocol over Node's
 * native WebSocket otherwise), updates `work/progress.json` at every check boundary, captures
 * proof screenshots via `gespann shot` (preserving mirror cutouts), records console/network
 * errors and assertions, and returns one compact JSON report.
 */

export interface BatchStep {
  action: "goto" | "click" | "fill" | "type" | "select" | "press" | "upload" | "hover" | "wait" | "scroll" | "dialog" | "resize" | "eval" | "flag" | "exec";
  url?: string;
  selector?: string;
  text?: string;
  label?: string;
  placeholder?: string;
  role?: string;
  name?: string;
  nth?: number;
  value?: string;
  delay?: number;
  key?: string;
  files?: string[];
  ms?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  accept?: boolean;
  dismiss?: boolean;
  promptText?: string;
  js?: string;
  expression?: string;
  code?: string;
  script?: string;
  state?: "on" | "off";
  cmd?: string;
  timeout?: number;
}

export interface BatchAssertion {
  visible?: string;
  hidden?: string;
  selector?: string;
  contains?: string;
  equals?: string;
  urlContains?: string;
  noConsoleErrors?: boolean;
  noFailedRequests?: boolean;
  noHorizontalOverflow?: boolean;
}

export interface BatchCheck {
  id: string;
  expect: string;
  focus?: boolean;
  flag?: string;
  state?: "off" | "on";
  steps?: BatchStep[];
  assert?: BatchAssertion[];
  shot?: string;
}

export interface BatchPlan {
  url?: string;
  viewport?: { width: number; height: number };
  timeoutMs?: number;
  setup?: BatchStep[];
  checks: BatchCheck[];
}

export interface ElementHint {
  tag: string;
  role?: string;
  text?: string;
  label?: string;
  name?: string;
  type?: string;
  href?: string;
}

export interface DialogRecord {
  type: string;
  message: string;
  accepted: boolean;
}

export interface CheckReport {
  id: string;
  expect: string;
  result: "pass" | "fail";
  observed: string;
  url: string;
  title: string;
  shot?: string;
  shotOk?: boolean;
  evals?: unknown[];
  dialogs?: DialogRecord[];
  assertions?: { ok: boolean; detail: string }[];
  consoleErrors?: string[];
  pageErrors?: string[];
  failedRequests?: string[];
  overflow?: { x: boolean; scrollWidth: number; innerWidth: number };
  mirrorWarnings?: string[];
  textExcerpt?: string;
  error?: string;
  elements?: ElementHint[];
  durationMs: number;
}

export interface BatchReport {
  ok: boolean;
  driver: "playwright" | "cdp";
  baseUrl: string;
  setupError?: string;
  setupElements?: ElementHint[];
  checks: CheckReport[];
  durationMs: number;
}

interface ProgressCheckEntry {
  id: string;
  expect: string;
  result: "running" | "pass" | "fail" | "blocked" | null;
  observed?: string;
  focus?: true;
  flag?: string;
  state?: "off" | "on";
}

const DEFAULT_TIMEOUT_MS = 8000;
const ASSERT_WAIT_MS = 4000;
const HIDDEN_WAIT_MS = 2000;
const SHOT_NAME_RE = /^[A-Za-z0-9._-]+\.(png|jpe?g|webp)$/i;
export const BATCH_PLAN_FILE = "batch-plan.json";

const CHROME_CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

export function findChromeBinary(): string | undefined {
  for (const p of [process.env.CHROME_PATH, process.env.CHROMIUM_PATH, ...CHROME_CANDIDATES]) {
    if (p && existsSync(p)) return p;
  }
  const which = spawnSync("sh", ["-c", "command -v google-chrome google-chrome-stable chromium chromium-browser 2>/dev/null | head -n 1"], {
    encoding: "utf8",
    timeout: 5000,
  });
  const found = which.stdout?.trim();
  return found && existsSync(found) ? found : undefined;
}

/** Validates a plain proof filename (no subdirectories or traversal). */
export function safeShotName(name: string): string {
  const trimmed = name.trim();
  if (!SHOT_NAME_RE.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`invalid screenshot file name "${name}" (expected a plain image name like "check.png")`);
  }
  return trimmed;
}

/** Reads the X11 display size via `xdpyinfo` when running headed on `$DISPLAY`. */
export function readDisplaySize(): { width: number; height: number } | null {
  if (!process.env.DISPLAY) return null;
  const r = spawnSync("xdpyinfo", [], { encoding: "utf8", timeout: 5000 });
  if (r.status !== 0) return null;
  const m = /dimensions:\s+(\d+)x(\d+) pixels/.exec(r.stdout ?? "");
  if (!m) return null;
  const width = Number(m[1]);
  const height = Number(m[2]);
  return Number.isFinite(width) && Number.isFinite(height) && width >= 320 && height >= 240 ? { width, height } : null;
}

function readPrepared(work: string): { mirror?: string; url?: string } {
  const file = join(work, "prepared.json");
  if (!existsSync(file)) return {};
  try {
    const p = JSON.parse(readFileSync(file, "utf8")) as { mirror?: string; url?: string };
    return { ...(p.mirror ? { mirror: p.mirror } : {}), ...(p.url ? { url: p.url } : {}) };
  } catch {
    return {};
  }
}

/** Resolves a step URL against the batch's base URL, keeping copy URLs inside the mirror when active. */
export function resolveStepUrl(raw: string, baseUrl: string, appUrl?: string): string {
  if (/^https?:\/\//i.test(raw)) {
    if (baseUrl && baseUrl.includes("/__gespann/mirror") && appUrl) {
      try {
        const target = new URL(raw);
        const app = new URL(appUrl);
        if (target.origin === app.origin) {
          const mirror = new URL(baseUrl);
          return `${mirror.origin}${target.pathname}${target.search}${target.hash}`;
        }
      } catch {
        // leave raw URL untouched
      }
    }
    return raw;
  }
  if (!baseUrl) throw new Error(`relative URL "${raw}" requires a base url`);
  return new URL(raw, baseUrl).toString();
}

function isMirrorBase(baseUrl: string, prepared: { mirror?: string }): boolean {
  if (baseUrl.includes("/__gespann/mirror")) return true;
  if (!baseUrl || !prepared.mirror) return false;
  try {
    return new URL(baseUrl).origin === new URL(prepared.mirror).origin;
  } catch {
    return false;
  }
}

function repoRootOf(work: string): string {
  const file = join(work, "context.json");
  if (existsSync(file)) {
    try {
      const c = JSON.parse(readFileSync(file, "utf8")) as { root?: string };
      if (c.root && existsSync(c.root)) return c.root;
    } catch {
      // fall through
    }
  }
  return process.cwd();
}

function parseViewport(spec?: string | { width: number; height: number }): { width: number; height: number } {
  if (spec && typeof spec === "object" && Number.isFinite(spec.width) && Number.isFinite(spec.height)) {
    return { width: Math.max(320, Math.round(spec.width)), height: Math.max(240, Math.round(spec.height)) };
  }
  if (typeof spec === "string") {
    const m = /^(\d{3,4})x(\d{3,4})$/i.exec(spec.trim());
    if (m) return { width: Number(m[1]), height: Number(m[2]) };
  }
  return { width: 1440, height: 900 };
}

/** Minimal driver interface implemented by both Playwright and direct CDP. */
interface BrowserDriver {
  kind: "playwright" | "cdp";
  setViewport(width: number, height: number): Promise<void>;
  goto(url: string, timeoutMs: number): Promise<void>;
  click(step: BatchStep, timeoutMs: number): Promise<void>;
  fill(step: BatchStep, timeoutMs: number): Promise<void>;
  type(step: BatchStep, timeoutMs: number): Promise<void>;
  select(step: BatchStep, timeoutMs: number): Promise<void>;
  press(step: BatchStep, timeoutMs: number): Promise<void>;
  upload(step: BatchStep, timeoutMs: number): Promise<void>;
  hover(step: BatchStep, timeoutMs: number): Promise<void>;
  wait(step: BatchStep, timeoutMs: number): Promise<void>;
  scroll(step: BatchStep): Promise<void>;
  expectDialog(accept: boolean, promptText?: string): void;
  evaluate(js: string): Promise<unknown>;
  screenshotTo(path: string): Promise<boolean>;
  url(): Promise<string>;
  title(): Promise<string>;
  textExcerpt(): Promise<string>;
  overflow(): Promise<{ x: boolean; scrollWidth: number; innerWidth: number }>;
  elementHints(): Promise<ElementHint[]>;
  isVisible(target: { selector?: string; text?: string }): Promise<boolean>;
  waitVisible(needle: string, waitMs: number): Promise<boolean>;
  waitHidden(needle: string, waitMs: number): Promise<boolean>;
  textOf(selector: string): Promise<string | null>;
  mirrorWarnings(): Promise<string[]>;
  waitForShotReady(expectVisibleContent: boolean): Promise<void>;
  flushPaint(): Promise<void>;
  drainErrors(): { consoleErrors: string[]; pageErrors: string[]; failedRequests: string[]; dialogs: DialogRecord[] };
  close(): Promise<void>;
}

/**
 * Checks whether a PNG looks visually blank (uniform interior color with <0.3% pixel variation),
 * used to catch Xvfb/Chromium compositor lag before accepting a headed proof screenshot.
 */
export function imageLooksBlank(file: string): boolean {
  const r = spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-i", file, "-vf", "scale=64:36", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], {
    maxBuffer: 1024 * 1024,
    timeout: 5000,
  });
  if (r.status !== 0 || !r.stdout || r.stdout.length !== 64 * 36 * 3) return false;
  const buf = r.stdout;
  const ci = (18 * 64 + 32) * 3;
  const r0 = buf[ci] ?? 0;
  const g0 = buf[ci + 1] ?? 0;
  const b0 = buf[ci + 2] ?? 0;
  let diff = 0;
  for (let y = 4; y < 32; y++) {
    for (let x = 4; x < 60; x++) {
      const i = (y * 64 + x) * 3;
      if (Math.abs((buf[i] ?? 0) - r0) > 8 || Math.abs((buf[i + 1] ?? 0) - g0) > 8 || Math.abs((buf[i + 2] ?? 0) - b0) > 8) {
        diff++;
        if (diff >= 5) return false;
      }
    }
  }
  return true;
}

const MIRROR_ALL_READY_JS = (expectVisibleContent: boolean) => `(() => {
  const m = window.gespannMirror;
  if (!m || !Array.isArray(m.frames) || !m.frames.length) return true;
  const mirroring = document.getElementById('mirroring')?.getAttribute('aria-pressed') === 'true';
  const leader = m.frames.find((f) => f.wrap && f.wrap.classList.contains('leader')) || m.frames[0];
  const visibleTextLen = (doc) => {
    try {
      const root = doc.querySelector('main') || doc.body;
      return (root?.innerText || '').trim().length;
    } catch { return 1; }
  };
  const leaderTextLen = leader?.el?.contentDocument ? visibleTextLen(leader.el.contentDocument) : 0;
  const wantText = ${expectVisibleContent ? "true" : "false"} && leaderTextLen > 10;
  return m.frames.every((f) => {
    if (!f.ready || f.loading) return false;
    if (mirroring && leader && !leader.foreign && !f.foreign && leader.url && f.url && f.url !== leader.url) return false;
    try {
      const doc = f.el?.contentDocument;
      if (!doc || doc.readyState !== 'complete') return false;
      if (wantText && visibleTextLen(doc) === 0) return false;
    } catch { /* cross-origin frame */ }
    return true;
  });
})()`;

const WAIT_PAINT_RAF_JS = `(async () => {
  const waitFrame = (w) => new Promise((r) => w.requestAnimationFrame(() => w.requestAnimationFrame(() => r())));
  try { await Promise.race([document.fonts?.ready, new Promise((r) => setTimeout(r, 1200))]); } catch {}
  await waitFrame(window);
  const m = window.gespannMirror;
  if (m && Array.isArray(m.frames)) {
    await Promise.all(m.frames.map(async (f) => {
      try {
        const w = f.el?.contentWindow;
        const d = f.el?.contentDocument;
        if (!w || !d) return;
        await Promise.race([d.fonts?.ready, new Promise((r) => setTimeout(r, 800))]);
        await waitFrame(w);
      } catch {}
    }));
  }
})()`;

const NUDGE_REPAINT_JS = `(() => {
  const el = document.getElementById('stage') || document.body;
  if (!el) return;
  const prev = el.style.opacity;
  el.style.opacity = '0.999';
  void el.offsetHeight;
  el.style.opacity = prev;
  const m = window.gespannMirror;
  if (m && Array.isArray(m.frames)) {
    for (const f of m.frames) {
      try {
        const b = f.el?.contentDocument?.body;
        if (b) {
          const p = b.style.opacity;
          b.style.opacity = '0.999';
          void b.offsetHeight;
          b.style.opacity = p;
        }
      } catch {}
    }
  }
})()`;

const MIRROR_WARNINGS_JS = `(() => {
  const m = window.gespannMirror;
  if (!m) return [];
  const out = [];
  const add = (line) => {
    if (line && out.length < 10 && !out.includes(line)) out.push(line);
  };
  for (const n of m.notes || []) {
    if (n && n.warn && n.text) add(String(n.text).slice(0, 220));
  }
  for (const f of m.frames || []) {
    const label = f?.v ? (f.v.name + ' ' + f.v.width + 'x' + f.v.height) : 'viewport';
    if (f?.foreign) add(label + ': left the copy (' + f.foreign + ')');
    else {
      // Measure now: the mirror's own 700 ms timer can lag a page that hydrates just before the check ends.
      let wide = f?.overflow || 0;
      try {
        const doc = f?.ready ? f.el.contentDocument : null;
        if (doc) {
          const se = doc.scrollingElement || doc.documentElement;
          wide = se.scrollWidth > f.el.contentWindow.innerWidth + 1 ? se.scrollWidth : 0;
        }
      } catch {}
      if (wide) add(label + ': page is ' + wide + ' px wide and scrolls sideways');
    }
  }
  return out;
})()`;

/** Reads the mirror's warnings until two reads 250 ms apart agree, so a page that hydrates late is judged once it settles. */
async function settledMirrorWarnings(read: () => Promise<string[]>): Promise<string[]> {
  let last = await read();
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const next = await read();
    const same = next.length === last.length && next.every((w, n) => w === last[n]);
    last = next;
    if (same) break;
  }
  return last;
}

async function pollUntil(check: () => Promise<boolean>, waitMs: number, intervalMs = 120): Promise<boolean> {
  if (await check()) return true;
  if (waitMs <= 0) return false;
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, Math.min(intervalMs, Math.max(20, until - Date.now()))));
    if (await check()) return true;
  }
  return false;
}

const ELEMENT_HINTS_JS = `(() => {
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
  };
  const labelFor = (el) => {
    if (el.getAttribute('aria-label')) return el.getAttribute('aria-label').trim();
    if (el.id) {
      const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (l) return l.textContent.trim();
    }
    const p = el.closest('label');
    return p ? p.textContent.trim() : undefined;
  };
  const out = [];
  const nodes = document.querySelectorAll('h1,h2,h3,a[href],button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"]');
  for (const el of nodes) {
    if (out.length >= 40) break;
    if (!vis(el)) continue;
    const text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
    const label = labelFor(el)?.replace(/\\s+/g, ' ').slice(0, 60);
    const item = { tag: el.tagName.toLowerCase() };
    const role = el.getAttribute('role');
    if (role) item.role = role;
    if (text) item.text = text;
    if (label && label !== text) item.label = label;
    if (el.name) item.name = el.name;
    if (el.type && el.tagName === 'INPUT') item.type = el.type;
    if (el.getAttribute('href')) item.href = el.getAttribute('href').slice(0, 80);
    out.push(item);
  }
  return out;
})()`;

const TEXT_EXCERPT_JS = `(() => {
  const root = document.querySelector('main') || document.body;
  return (root?.innerText || '').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 1500);
})()`;

const OVERFLOW_JS = `(() => ({
  x: document.documentElement.scrollWidth > window.innerWidth + 1,
  scrollWidth: document.documentElement.scrollWidth,
  innerWidth: window.innerWidth,
}))()`;

function accountHomedir(): string | undefined {
  try {
    return userInfo().homedir || undefined;
  } catch {
    return undefined;
  }
}

/** Directories searched for Playwright packages, including the host account home when sandboxes override HOME. */
export function playwrightSearchDirs(env: NodeJS.ProcessEnv = process.env, accountHome: string | undefined = accountHomedir()): string[] {
  const homes = [...new Set([env.HOME ?? homedir(), accountHome].filter((h): h is string => Boolean(h)))];
  return [
    env.PLAYWRIGHT_PATH,
    "/opt/gespann-tools/node_modules",
    ...homes.flatMap((home) => [
      join(home, ".local", "lib", "node_modules", "@playwright", "mcp", "node_modules"),
      join(home, ".local", "lib", "node_modules"),
      join(home, ".npm-global", "lib", "node_modules"),
    ]),
  ].filter((d): d is string => Boolean(d));
}

/** Falls back to the host account's ms-playwright browser cache when HOME points at a sandbox and PLAYWRIGHT_BROWSERS_PATH is unset. */
export function resolvePlaywrightBrowsersPath(env: NodeJS.ProcessEnv = process.env, accountHome: string | undefined = accountHomedir()): string | undefined {
  if (env.PLAYWRIGHT_BROWSERS_PATH || !accountHome) return undefined;
  const currentHome = env.HOME ?? homedir();
  if (currentHome === accountHome) return undefined;
  if (existsSync(join(currentHome, ".cache", "ms-playwright"))) return undefined;
  const hostCache = join(accountHome, ".cache", "ms-playwright");
  return existsSync(hostCache) ? hostCache : undefined;
}

/** Attempts to require `playwright` or `playwright-core` from known sandbox locations. */
export function loadPlaywright(
  env: NodeJS.ProcessEnv = process.env,
  accountHome: string | undefined = accountHomedir(),
): any | null {
  // Playwright caches PLAYWRIGHT_BROWSERS_PATH when its registry module loads, so set any host fallback before require().
  const hostBrowsers = resolvePlaywrightBrowsersPath(env, accountHome);
  const setHostBrowsers = Boolean(hostBrowsers && !env.PLAYWRIGHT_BROWSERS_PATH);
  if (setHostBrowsers) env.PLAYWRIGHT_BROWSERS_PATH = hostBrowsers;
  const req = createRequire(import.meta.url);
  const dirs = playwrightSearchDirs(env, accountHome);

  for (const pkg of ["playwright", "playwright-core"]) {
    try {
      return req(pkg);
    } catch {
      // try explicit paths
    }
    for (const dir of dirs) {
      const candidate = join(dir, pkg);
      if (existsSync(candidate)) {
        try {
          return req(candidate);
        } catch {
          // continue searching
        }
      }
    }
  }
  if (setHostBrowsers) delete env.PLAYWRIGHT_BROWSERS_PATH;
  return null;
}

/** Kiosk mode, so that Chrome shows no bar about its flags and no hint how to leave the full screen (`fillScreen`). */
function screenArgs(viewport: { width: number; height: number }, headless: boolean): string[] {
  const { width, height } = (headless ? null : readDisplaySize()) ?? { width: viewport.width, height: viewport.height + 90 };
  return [...(headless ? [] : ["--kiosk", "--disable-infobars"]), "--window-position=0,0", `--window-size=${width},${height}`];
}

/** Takes the browser's bars off the screen. A desktop that refuses keeps them, and the videos cut them off. */
async function fillScreen(send: (method: string, params?: Record<string, unknown>) => Promise<unknown>): Promise<void> {
  try {
    const { windowId } = (await send("Browser.getWindowForTarget")) as { windowId: number };
    await send("Browser.setWindowBounds", { windowId, bounds: { windowState: "fullscreen" } });
  } catch {
    // the window stays as it is
  }
}

/** How far inside the page the marker sits: a bar above the page drops its shadow on the first rows. */
const MARKER_INSET = 24;

interface PageOnScreen { x: number; y: number; screen: { w: number; h: number } }

/** Finds the browser's page on the screen by a marker painted on its empty first page; null when it does not show. */
async function findPage(driver: BrowserDriver): Promise<PageOnScreen | null> {
  const paint = `(() => {
    const c = document.body.appendChild(document.createElement("canvas"));
    c.width = ${MARKER.length}; c.height = 1;
    Object.assign(c.style, { position: "fixed", left: "${MARKER_INSET}px", top: "${MARKER_INSET}px" });
    const g = c.getContext("2d");
    const image = g.createImageData(${MARKER.length}, 1);
    image.data.set(${JSON.stringify(MARKER.flatMap((c) => [...c, 255]))});
    g.putImageData(image, 0, 0);
  })()`;
  try {
    await driver.evaluate(paint);
    let last = "";
    // The window may still move while it fills the screen: the same place twice.
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const grab = grabScreen(process.env.DISPLAY as string);
      const at = grab && findMarker(grab.rgb, grab.w, grab.h);
      const key = at ? `${at.x},${at.y}` : "";
      if (grab && at && key === last) return { x: at.x - MARKER_INSET, y: at.y - MARKER_INSET, screen: { w: grab.w, h: grab.h } };
      last = key;
    }
    return null;
  } catch {
    return null;
  } finally {
    await driver.evaluate("document.body.innerHTML = ''; 0").catch(() => {});
  }
}

async function createPlaywrightDriver(
  pw: any,
  viewport: { width: number; height: number },
  headless: boolean,
  kioskDisplay: { width: number; height: number } | null,
): Promise<BrowserDriver> {
  const launchArgs = [
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-features=PasswordManager",
    ...(kioskDisplay
      ? ["--kiosk", "--window-position=0,0", `--window-size=${kioskDisplay.width},${kioskDisplay.height}`]
      : screenArgs(viewport, headless)),
  ];
  let browser: any;
  try {
    browser = await pw.chromium.launch({ headless, args: launchArgs });
  } catch (err) {
    const executablePath = findChromeBinary();
    if (!executablePath) throw err;
    browser = await pw.chromium.launch({ headless, executablePath, args: launchArgs });
  }
  // Playwright sizes a headed window to its viewport, with the browser's bars around it. The page fills the screen
  // instead, and has its size from the same override Playwright would use.
  const ownSize = !headless && !kioskDisplay;
  const context = await browser.newContext({ viewport: kioskDisplay || ownSize ? null : viewport, ignoreHTTPSErrors: true });
  let size = viewport;
  const sized = new Map<any, Promise<any>>();
  const setSize = async (p: any): Promise<void> => {
    if (!sized.has(p)) sized.set(p, context.newCDPSession(p));
    await (await sized.get(p)).send("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 1, mobile: false });
  };
  const page = await context.newPage();
  if (ownSize) {
    await setSize(page);
    await fillScreen((method, params) => sized.get(page)!.then((session) => session.send(method, params)));
    // A page the app opens in a new tab has the same size.
    context.on("page", (p: any) => void setSize(p).catch(() => {}));
  }

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: string[] = [];
  const dialogs: DialogRecord[] = [];
  let nextDialog: { accept: boolean; promptText?: string } | null = null;

  page.on("console", (msg: { type: () => string; text: () => string }) => {
    if (msg.type() === "error" && consoleErrors.length < 20) {
      const t = msg.text().slice(0, 300);
      if (!consoleErrors.includes(t)) consoleErrors.push(t);
    }
  });
  page.on("pageerror", (err: Error) => {
    if (pageErrors.length < 20) pageErrors.push(String(err.message || err).slice(0, 300));
  });
  page.on("response", (res: { status: () => number; url: () => string; request: () => { method: () => string } }) => {
    if (res.status() >= 400 && failedRequests.length < 20) {
      const line = `${res.request().method()} ${res.url()} -> ${res.status()}`;
      if (!failedRequests.includes(line)) failedRequests.push(line);
    }
  });
  page.on("dialog", async (d: { type?: () => string; message?: () => string; accept: (t?: string) => Promise<void>; dismiss: () => Promise<void> }) => {
    const action = nextDialog ?? { accept: true };
    nextDialog = null;
    if (dialogs.length < 20) {
      dialogs.push({ type: d.type?.() ?? "dialog", message: (d.message?.() ?? "").slice(0, 300), accepted: action.accept });
    }
    if (action.accept) await d.accept(action.promptText);
    else await d.dismiss();
  });

  const activeScope = async (): Promise<any> => {
    try {
      const handle = await page.locator(".frame.leader iframe").first().elementHandle({ timeout: 200 });
      const frame = handle ? await handle.contentFrame() : null;
      if (frame) return frame;
    } catch {
      // not a mirror page
    }
    return page;
  };

  const waitSettled = async (timeoutMs: number): Promise<void> => {
    const hasMirror = await page.evaluate(() => Boolean((window as unknown as { gespannMirror?: unknown }).gespannMirror)).catch(() => false);
    if (hasMirror) {
      await page
        .waitForFunction(
          () => {
            const m = (window as unknown as { gespannMirror?: { frames?: { wrap?: { classList?: { contains: (c: string) => boolean } }; ready?: boolean }[] } }).gespannMirror;
            return Boolean(m?.frames?.length && m.frames.some((f) => f.wrap?.classList?.contains("leader") && f.ready));
          },
          undefined,
          { timeout: Math.min(timeoutMs, 5000) },
        )
        .catch(() => {});
      const scope = await activeScope();
      if (scope !== page) {
        await scope.waitForLoadState("load", { timeout: Math.min(timeoutMs, 2500) }).catch(() => {});
        await scope.waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 3000) }).catch(() => {});
        return;
      }
    }
    await page.waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 3000) }).catch(() => {});
  };

  const isVisibleNow = async (target: { selector?: string; text?: string }): Promise<boolean> => {
    try {
      const scope = await activeScope();
      if (target.selector) return await scope.locator(target.selector).first().isVisible();
      if (target.text) return await scope.getByText(target.text).first().isVisible();
      return false;
    } catch {
      return false;
    }
  };

  const matchesVisibleNow = async (needle: string): Promise<boolean> => {
    if (await isVisibleNow({ text: needle })) return true;
    return await isVisibleNow({ selector: needle });
  };

  const locatorOf = async (step: BatchStep): Promise<any> => {
    const scope = await activeScope();
    let loc: any;
    if (step.selector) loc = scope.locator(step.selector);
    else if (step.role) loc = scope.getByRole(step.role, step.name ? { name: step.name } : undefined);
    else if (step.label) loc = scope.getByLabel(step.label);
    else if (step.placeholder) loc = scope.getByPlaceholder(step.placeholder);
    else if (step.text) loc = scope.getByText(step.text);
    else throw new Error(`step "${step.action}" needs selector, role, label, placeholder, or text`);
    return typeof step.nth === "number" ? loc.nth(step.nth) : loc.first();
  };

  return {
    kind: "playwright",
    async setViewport(width, height) {
      if (!ownSize) return await page.setViewportSize({ width, height });
      size = { width, height };
      await setSize(page);
    },
    async goto(url, timeoutMs) {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
      await waitSettled(timeoutMs);
    },
    async click(step, timeoutMs) {
      await (await locatorOf(step)).click({ timeout: timeoutMs });
      // Allow form submissions / redirects triggered by clicks to settle before the next step or assertion.
      const scope = await activeScope();
      await scope.waitForLoadState("load", { timeout: Math.min(timeoutMs, 1500) }).catch(() => {});
      await scope.waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 1500) }).catch(() => {});
      await page.waitForTimeout(80);
    },
    async fill(step, timeoutMs) {
      const hasOtherTarget = Boolean(step.selector || step.label || step.placeholder || step.role);
      const val = step.value ?? (hasOtherTarget ? step.text : undefined) ?? "";
      await (await locatorOf(step)).fill(val, { timeout: timeoutMs });
    },
    async type(step, timeoutMs) {
      const loc = await locatorOf(step);
      await loc.click({ timeout: timeoutMs });
      await loc.pressSequentially(step.text ?? step.value ?? "", { delay: step.delay ?? 20, timeout: timeoutMs });
    },
    async select(step, timeoutMs) {
      const loc = await locatorOf(step);
      await loc.selectOption(step.value ?? step.text ?? "", { timeout: timeoutMs });
    },
    async press(step, timeoutMs) {
      const key = step.key ?? "Enter";
      if (step.selector || step.label || step.placeholder || step.role || step.text) {
        await (await locatorOf(step)).press(key, { timeout: timeoutMs });
      } else {
        await page.keyboard.press(key);
      }
      if (key === "Enter") {
        const scope = await activeScope();
        await scope.waitForLoadState("load", { timeout: Math.min(timeoutMs, 1500) }).catch(() => {});
        await scope.waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 1500) }).catch(() => {});
        await page.waitForTimeout(80);
      }
    },
    async upload(step, timeoutMs) {
      await (await locatorOf(step)).setInputFiles(step.files ?? [], { timeout: timeoutMs });
    },
    async hover(step, timeoutMs) {
      await (await locatorOf(step)).hover({ timeout: timeoutMs });
    },
    async wait(step, timeoutMs) {
      if (step.ms) {
        await page.waitForTimeout(Math.min(step.ms, 30_000));
      } else if (step.url) {
        const needle = step.url;
        const scope = await activeScope();
        await scope.waitForURL((u: URL) => u.toString().includes(needle), { timeout: timeoutMs });
      } else if (step.selector || step.text || step.role || step.label || step.placeholder) {
        await (await locatorOf(step)).waitFor({ state: "visible", timeout: timeoutMs });
      } else {
        await page.waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 5000) }).catch(() => {});
      }
    },
    async scroll(step) {
      if (step.selector || step.text || step.role || step.label) {
        await (await locatorOf(step)).scrollIntoViewIfNeeded();
      } else {
        const scope = await activeScope();
        await scope.evaluate(({ x, y }: { x: number; y: number }) => window.scrollBy(x, y), { x: step.x ?? 0, y: step.y ?? 400 });
      }
    },
    expectDialog(accept, promptText) {
      nextDialog = { accept, ...(promptText === undefined ? {} : { promptText }) };
    },
    async evaluate(js) {
      const scope = await activeScope();
      return await scope.evaluate((code: string) => {
        const r = (0, eval)(code);
        return typeof r === "function" ? r() : r;
      }, js);
    },
    async screenshotTo(path) {
      try {
        await page.screenshot({ path });
        return existsSync(path);
      } catch {
        return false;
      }
    },
    async url() {
      const scope = await activeScope();
      return scope.url();
    },
    async title() {
      const scope = await activeScope();
      return await scope.title().catch(() => "");
    },
    async textExcerpt() {
      const scope = await activeScope();
      return (await scope.evaluate(TEXT_EXCERPT_JS).catch(() => "")) as string;
    },
    async overflow() {
      const scope = await activeScope();
      return (await scope.evaluate(OVERFLOW_JS).catch(() => ({ x: false, scrollWidth: 0, innerWidth: 0 }))) as { x: boolean; scrollWidth: number; innerWidth: number };
    },
    async elementHints() {
      const scope = await activeScope();
      return (await scope.evaluate(ELEMENT_HINTS_JS).catch(() => [])) as ElementHint[];
    },
    isVisible: isVisibleNow,
    async waitVisible(needle, waitMs) {
      return await pollUntil(() => matchesVisibleNow(needle), waitMs);
    },
    async waitHidden(needle, waitMs) {
      return await pollUntil(async () => !(await matchesVisibleNow(needle)), waitMs);
    },
    async textOf(selector) {
      try {
        const scope = await activeScope();
        return await scope.locator(selector).first().innerText({ timeout: 2000 });
      } catch {
        return null;
      }
    },
    async mirrorWarnings() {
      const hasMirror = await page.evaluate(() => Boolean((window as unknown as { gespannMirror?: unknown }).gespannMirror)).catch(() => false);
      const read = async () => (await page.evaluate(MIRROR_WARNINGS_JS).catch(() => [])) as string[];
      return hasMirror ? await settledMirrorWarnings(read) : await read();
    },
    async waitForShotReady(expectVisibleContent) {
      const hasMirror = await page.evaluate(() => Boolean((window as unknown as { gespannMirror?: unknown }).gespannMirror)).catch(() => false);
      if (hasMirror) {
        await pollUntil(
          () => page.evaluate(MIRROR_ALL_READY_JS(expectVisibleContent)).catch(() => true) as Promise<boolean>,
          4000,
          120,
        );
      }
      await page.evaluate(WAIT_PAINT_RAF_JS).catch(() => {});
      // Force Chromium's Viz compositor to commit every iframe surface before X11 grabs the screen.
      await page.screenshot({ clip: { x: 0, y: 0, width: 1, height: 1 } }).catch(() => {});
      await page.waitForTimeout(hasMirror ? 400 : 180);
    },
    async flushPaint() {
      await page.evaluate(NUDGE_REPAINT_JS).catch(() => {});
      await page.evaluate(WAIT_PAINT_RAF_JS).catch(() => {});
      await page.screenshot({ clip: { x: 0, y: 0, width: 1, height: 1 } }).catch(() => {});
      await page.waitForTimeout(450);
    },
    drainErrors() {
      return {
        consoleErrors: consoleErrors.splice(0),
        pageErrors: pageErrors.splice(0),
        failedRequests: failedRequests.splice(0),
        dialogs: dialogs.splice(0),
      };
    },
    async close() {
      await browser.close().catch(() => {});
    },
  };
}

/**
 * Zero-dependency direct Chrome DevTools Protocol driver using Node 22+'s built-in WebSocket.
 * Used automatically when Playwright is not installed (e.g. bare cloud sandboxes with Chrome).
 */
async function createCdpDriver(
  viewport: { width: number; height: number },
  headless: boolean,
  kioskDisplay: { width: number; height: number } | null,
): Promise<BrowserDriver> {
  const chrome = findChromeBinary();
  if (!chrome) throw new Error("neither Playwright nor a Chrome/Chromium binary was found in this sandbox");
  const userDataDir = mkdtempSync(join(tmpdir(), "gespann-cdp-"));
  const args = [
    "--remote-debugging-port=0",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-features=PasswordManager",
    ...(kioskDisplay
      ? ["--kiosk", "--window-position=0,0", `--window-size=${kioskDisplay.width},${kioskDisplay.height}`]
      : screenArgs(viewport, headless)),
    ...(headless ? ["--headless=new"] : []),
    "about:blank",
  ];
  const proc: ChildProcess = spawn(chrome, args, { stdio: ["ignore", "ignore", "pipe"] });
  let wsUrl = "";
  try {
    wsUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      const timer = setTimeout(() => rejectUrl(new Error("Chrome did not open a DevTools endpoint within 15s")), 15_000);
      let buf = "";
      proc.stderr?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
        if (m) {
          clearTimeout(timer);
          resolveUrl(m[1] as string);
        }
      });
      proc.once("exit", (code) => {
        clearTimeout(timer);
        rejectUrl(new Error(`Chrome exited before DevTools started (exit ${code})`));
      });
    });
  } catch (err) {
    proc.kill("SIGKILL");
    rmSync(userDataDir, { recursive: true, force: true });
    throw err;
  }

  const origin = wsUrl.replace(/^ws:\/\//, "http://").replace(/\/devtools\/.*$/, "");
  const targets = (await (await fetch(`${origin}/json/list`)).json()) as { type: string; webSocketDebuggerUrl?: string }[];
  const pageWs = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
  if (!pageWs) {
    proc.kill("SIGKILL");
    rmSync(userDataDir, { recursive: true, force: true });
    throw new Error("Chrome opened no debuggable page target");
  }

  const ws = new WebSocket(pageWs);
  await new Promise<void>((ok, fail) => {
    ws.addEventListener("open", () => ok(), { once: true });
    ws.addEventListener("error", () => fail(new Error("could not connect to Chrome DevTools WebSocket")), { once: true });
  });

  let nextId = 1;
  const pending = new Map<number, { ok: (v: Record<string, unknown>) => void; fail: (e: Error) => void }>();
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: string[] = [];
  const dialogs: DialogRecord[] = [];
  let nextDialog: { accept: boolean; promptText?: string } | null = null;

  const send = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
    new Promise((ok, fail) => {
      const id = nextId++;
      pending.set(id, { ok, fail });
      ws.send(JSON.stringify({ id, method, params }));
    });

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data)) as { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message: string } };
    if (typeof msg.id === "number") {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        if (msg.error) p.fail(new Error(msg.error.message));
        else p.ok(msg.result ?? {});
      }
      return;
    }
    if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error" && consoleErrors.length < 20) {
      const argsList = Array.isArray(msg.params.args) ? msg.params.args : [];
      const text = argsList.map((a: { value?: unknown; description?: string }) => String(a.value ?? a.description ?? "")).join(" ").slice(0, 300);
      if (text && !consoleErrors.includes(text)) consoleErrors.push(text);
    } else if (msg.method === "Runtime.exceptionThrown" && pageErrors.length < 20) {
      const desc = (msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined)?.exception?.description
        ?? (msg.params?.exceptionDetails as { text?: string } | undefined)?.text ?? "exception";
      pageErrors.push(desc.slice(0, 300));
    } else if (msg.method === "Network.responseReceived" && failedRequests.length < 20) {
      const r = msg.params?.response as { status?: number; url?: string } | undefined;
      if (r && typeof r.status === "number" && r.status >= 400 && r.url) {
        const line = `${r.url} -> ${r.status}`;
        if (!failedRequests.includes(line)) failedRequests.push(line);
      }
    } else if (msg.method === "Page.javascriptDialogOpening") {
      const action = nextDialog ?? { accept: true };
      nextDialog = null;
      if (dialogs.length < 20) {
        dialogs.push({
          type: String(msg.params?.type ?? "dialog"),
          message: String(msg.params?.message ?? "").slice(0, 300),
          accepted: action.accept,
        });
      }
      void send("Page.handleJavaScriptDialog", { accept: action.accept, ...(action.promptText ? { promptText: action.promptText } : {}) }).catch(() => {});
    }
  });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("DOM.enable");
  if (!kioskDisplay) {
    await send("Emulation.setDeviceMetricsOverride", { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false });
    if (!headless) await fillScreen(send);
  }

  const evalJson = async <T>(expression: string): Promise<T> => {
    const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      const ex = r.exceptionDetails as { text?: string; exception?: { description?: string } };
      throw new Error(ex.exception?.description ?? ex.text ?? "evaluation failed");
    }
    return (r.result as { value?: T } | undefined)?.value as T;
  };

  const activeDocJs = `(() => {
    const f = document.querySelector('.frame.leader iframe');
    try { if (f && f.contentDocument) return { doc: f.contentDocument, win: f.contentWindow, frame: f }; } catch {}
    return { doc: document, win: window, frame: null };
  })()`;

  const findElJs = (step: BatchStep) => `(() => {
    const { doc, win } = ${activeDocJs};
    const step = ${JSON.stringify({ selector: step.selector, text: step.text, label: step.label, placeholder: step.placeholder, role: step.role, name: step.name, nth: step.nth ?? 0 })};
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = win.getComputedStyle(el);
      return s.display !== 'none' && s.visibility !== 'hidden';
    };
    let matches = [];
    if (step.selector) {
      try { matches = Array.from(doc.querySelectorAll(step.selector)); } catch { matches = []; }
    } else if (step.label) {
      const needle = step.label.toLowerCase();
      for (const l of doc.querySelectorAll('label')) {
        if ((l.textContent || '').toLowerCase().includes(needle)) {
          const t = l.htmlFor ? doc.getElementById(l.htmlFor) : l.querySelector('input,textarea,select');
          if (t) matches.push(t);
        }
      }
      if (!matches.length) {
        matches = Array.from(doc.querySelectorAll('input,textarea,select')).filter((el) => (el.getAttribute('aria-label') || '').toLowerCase().includes(needle));
      }
    } else if (step.placeholder) {
      const needle = step.placeholder.toLowerCase();
      matches = Array.from(doc.querySelectorAll('input,textarea')).filter((el) => (el.getAttribute('placeholder') || '').toLowerCase().includes(needle));
    } else if (step.role) {
      const roleMap = { button: 'button,[role="button"],input[type="submit"]', link: 'a[href],[role="link"]', textbox: 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]),textarea,[role="textbox"]', tab: '[role="tab"]', menuitem: '[role="menuitem"]' };
      const all = Array.from(doc.querySelectorAll(roleMap[step.role] || ('[role="' + step.role + '"]')));
      matches = step.name ? all.filter((el) => ((el.innerText || el.textContent || el.getAttribute('aria-label') || el.value || '').toLowerCase().includes(step.name.toLowerCase()))) : all;
    } else if (step.text) {
      const needle = step.text.toLowerCase();
      matches = Array.from(doc.querySelectorAll('button,a,[role="button"],[role="link"],[role="tab"],label,li,span,div,h1,h2,h3,p,td,th'))
        .filter((el) => vis(el) && (el.innerText || el.textContent || '').toLowerCase().includes(needle))
        .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
    }
    const visible = matches.filter(vis);
    const chosen = (visible.length ? visible : matches)[step.nth] || null;
    return chosen;
  })()`;

  const waitFor = async <T>(fn: () => Promise<T | null>, timeoutMs: number, label: string): Promise<T> => {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (v !== null) return v;
      if (Date.now() >= until) throw new Error(`timed out waiting for ${label}`);
      await new Promise((r) => setTimeout(r, 120));
    }
  };

  const pointOf = async (step: BatchStep, timeoutMs: number, label: string): Promise<{ x: number; y: number }> =>
    waitFor(async () => {
      return await evalJson<{ x: number; y: number } | null>(`(() => {
        const { frame } = ${activeDocJs};
        const el = ${findElJs(step)};
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        const fr = frame ? frame.getBoundingClientRect() : { left: 0, top: 0 };
        return r.width > 0 && r.height > 0 ? { x: fr.left + r.left + r.width / 2, y: fr.top + r.top + r.height / 2 } : null;
      })()`);
    }, timeoutMs, label);

  const clickAt = async (step: BatchStep, timeoutMs: number): Promise<void> => {
    const pt = await pointOf(step, timeoutMs, `clickable element (${step.selector ?? step.text ?? step.name ?? step.role})`);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await new Promise((r) => setTimeout(r, 150));
  };

  const waitMirrorLeaderReady = async (timeoutMs: number): Promise<void> => {
    const hasMirror = await evalJson<boolean>("Boolean(window.gespannMirror)").catch(() => false);
    if (!hasMirror) return;
    await pollUntil(
      () =>
        evalJson<boolean>(
          `(() => {
            const m = window.gespannMirror;
            if (!m || !m.frames || !m.frames.length) return false;
            const l = m.frames.find((f) => f.wrap && f.wrap.classList.contains('leader'));
            if (!l || !l.ready) return false;
            try { return l.el.contentDocument && l.el.contentDocument.readyState !== 'loading'; } catch { return true; }
          })()`,
        ).catch(() => false),
      Math.min(timeoutMs, 5000),
      100,
    );
  };

  const isVisibleNow = async (target: { selector?: string; text?: string }): Promise<boolean> => {
    return await evalJson<boolean>(`Boolean(${findElJs({ action: "wait", ...target })})`).catch(() => false);
  };

  const matchesVisibleNow = async (needle: string): Promise<boolean> => {
    if (await isVisibleNow({ text: needle })) return true;
    return await isVisibleNow({ selector: needle });
  };

  return {
    kind: "cdp",
    async setViewport(width, height) {
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    },
    async goto(url, timeoutMs) {
      await send("Page.navigate", { url });
      await waitFor(async () => ((await evalJson<string>("document.readyState")) !== "loading" ? true : null), timeoutMs, `page load (${url})`);
      await waitMirrorLeaderReady(timeoutMs);
      await new Promise((r) => setTimeout(r, 250));
    },
    click: clickAt,
    async fill(step, timeoutMs) {
      await waitFor(async () => {
        return await evalJson<boolean | null>(`(() => {
          const el = ${findElJs(step)};
          if (!el) return null;
          el.focus();
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          const val = ${JSON.stringify(step.value ?? ((step.selector || step.label || step.placeholder || step.role) ? step.text : undefined) ?? "")};
          if (setter) setter.call(el, val);
          else el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`);
      }, timeoutMs, `input (${step.selector ?? step.label ?? step.placeholder})`);
    },
    async type(step, timeoutMs) {
      await clickAt(step, timeoutMs);
      const text = step.text ?? step.value ?? "";
      for (const ch of text) {
        await send("Input.insertText", { text: ch });
        if ((step.delay ?? 15) > 0) await new Promise((r) => setTimeout(r, step.delay ?? 15));
      }
    },
    async select(step, timeoutMs) {
      await waitFor(async () => {
        return await evalJson<boolean | null>(`(() => {
          const el = ${findElJs(step)};
          if (!el || el.tagName !== 'SELECT') return null;
          const val = ${JSON.stringify(step.value ?? step.text ?? "")};
          const opt = Array.from(el.options).find((o) => o.value === val || o.text.trim() === val);
          if (!opt) return null;
          el.value = opt.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`);
      }, timeoutMs, `select (${step.selector ?? step.label})`);
    },
    async press(step, timeoutMs) {
      if (step.selector || step.label || step.placeholder || step.role || step.text) {
        await clickAt(step, timeoutMs);
      }
      const key = step.key ?? "Enter";
      await send("Input.dispatchKeyEvent", { type: "keyDown", key, ...(key === "Enter" ? { text: "\r" } : {}) });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key });
      await new Promise((r) => setTimeout(r, 150));
    },
    async upload(step, timeoutMs) {
      const files = (step.files ?? []).map((f) => resolve(f));
      const { root } = (await send("DOM.getDocument", { depth: -1 })) as { root: { nodeId: number } };
      if (!step.selector) throw new Error("CDP upload requires a CSS selector");
      const node = await waitFor(async () => {
        const q = (await send("DOM.querySelector", { nodeId: root.nodeId, selector: step.selector })) as { nodeId?: number };
        return q.nodeId ? q.nodeId : null;
      }, timeoutMs, `file input (${step.selector})`);
      await send("DOM.setFileInputFiles", { nodeId: node, files });
    },
    async hover(step, timeoutMs) {
      const pt = await pointOf(step, timeoutMs, "hover target");
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
    },
    async wait(step, timeoutMs) {
      if (step.ms !== undefined) {
        const ms = step.ms;
        await new Promise((r) => setTimeout(r, Math.min(ms, 30_000)));
      } else if (step.url) {
        const needle = step.url;
        await waitFor(async () => ((await evalJson<string>(`(() => ${activeDocJs}.win.location.href)()`)).includes(needle) ? true : null), timeoutMs, `URL containing ${needle}`);
      } else if (step.selector || step.text || step.role || step.label || step.placeholder) {
        await waitFor(async () => ((await evalJson<boolean>(`Boolean(${findElJs(step)})`)) ? true : null), timeoutMs, `element (${step.selector ?? step.text})`);
      } else {
        await new Promise((r) => setTimeout(r, 300));
      }
    },
    async scroll(step) {
      if (step.selector || step.text || step.role || step.label) {
        await evalJson(`(() => { const el = ${findElJs(step)}; el?.scrollIntoView({ block: 'center' }); })()`);
      } else {
        await evalJson(`(() => { ${activeDocJs}.win.scrollBy(${step.x ?? 0}, ${step.y ?? 400}); })()`);
      }
    },
    expectDialog(accept, promptText) {
      nextDialog = { accept, ...(promptText === undefined ? {} : { promptText }) };
    },
    async evaluate(js) {
      return await evalJson(`(() => { const { win } = ${activeDocJs}; const r = win.eval(${JSON.stringify(js)}); return typeof r === 'function' ? r() : r; })()`);
    },
    async screenshotTo(path) {
      try {
        const res = (await send("Page.captureScreenshot", { format: "png" })) as { data?: string };
        if (!res.data) return false;
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, Buffer.from(res.data, "base64"));
        return true;
      } catch {
        return false;
      }
    },
    async url() {
      return await evalJson<string>(`(() => ${activeDocJs}.win.location.href)()`).catch(() => "");
    },
    async title() {
      return await evalJson<string>(`(() => ${activeDocJs}.doc.title)()`).catch(() => "");
    },
    async textExcerpt() {
      return await evalJson<string>(`(() => { const { doc } = ${activeDocJs}; const root = doc.querySelector('main') || doc.body; return (root?.innerText || '').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 1500); })()`).catch(() => "");
    },
    async overflow() {
      return await evalJson<{ x: boolean; scrollWidth: number; innerWidth: number }>(`(() => { const { doc, win } = ${activeDocJs}; return { x: doc.documentElement.scrollWidth > win.innerWidth + 1, scrollWidth: doc.documentElement.scrollWidth, innerWidth: win.innerWidth }; })()`).catch(() => ({ x: false, scrollWidth: 0, innerWidth: 0 }));
    },
    async elementHints() {
      return await evalJson<ElementHint[]>(`(() => { const { doc, win } = ${activeDocJs}; const vis = (el) => { const r = el.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) return false; const s = win.getComputedStyle(el); return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0'; }; const out = []; for (const el of doc.querySelectorAll('h1,h2,h3,a[href],button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"]')) { if (out.length >= 40) break; if (!vis(el)) continue; const text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80); const item = { tag: el.tagName.toLowerCase() }; if (text) item.text = text; if (el.name) item.name = el.name; if (el.type && el.tagName === 'INPUT') item.type = el.type; if (el.getAttribute('href')) item.href = el.getAttribute('href').slice(0, 80); out.push(item); } return out; })()`).catch(() => []);
    },
    isVisible: isVisibleNow,
    async waitVisible(needle, waitMs) {
      return await pollUntil(() => matchesVisibleNow(needle), waitMs);
    },
    async waitHidden(needle, waitMs) {
      return await pollUntil(async () => !(await matchesVisibleNow(needle)), waitMs);
    },
    async textOf(selector) {
      return await evalJson<string | null>(`(() => { try { return ${activeDocJs}.doc.querySelector(${JSON.stringify(selector)})?.innerText ?? null; } catch { return null; } })()`).catch(() => null);
    },
    async mirrorWarnings() {
      const hasMirror = await evalJson<boolean>("Boolean(window.gespannMirror)").catch(() => false);
      const read = async () => await evalJson<string[]>(MIRROR_WARNINGS_JS).catch(() => [] as string[]);
      return hasMirror ? await settledMirrorWarnings(read) : await read();
    },
    async waitForShotReady(expectVisibleContent) {
      const hasMirror = await evalJson<boolean>("Boolean(window.gespannMirror)").catch(() => false);
      if (hasMirror) {
        await pollUntil(() => evalJson<boolean>(MIRROR_ALL_READY_JS(expectVisibleContent)).catch(() => true), 4000, 120);
      }
      await evalJson<void>(WAIT_PAINT_RAF_JS).catch(() => {});
      await send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } }).catch(() => {});
      await new Promise((r) => setTimeout(r, hasMirror ? 400 : 180));
    },
    async flushPaint() {
      await evalJson<void>(NUDGE_REPAINT_JS).catch(() => {});
      await evalJson<void>(WAIT_PAINT_RAF_JS).catch(() => {});
      await send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } }).catch(() => {});
      await new Promise((r) => setTimeout(r, 450));
    },
    drainErrors() {
      return {
        consoleErrors: consoleErrors.splice(0),
        pageErrors: pageErrors.splice(0),
        failedRequests: failedRequests.splice(0),
        dialogs: dialogs.splice(0),
      };
    },
    async close() {
      ws.close();
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 150));
      proc.kill("SIGKILL");
      rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

async function runOneStep(driver: BrowserDriver, step: BatchStep, baseUrl: string, appUrl: string | undefined, work: string, defaultTimeout: number): Promise<unknown> {
  const timeout = step.timeout ?? defaultTimeout;
  switch (step.action) {
    case "goto":
      await driver.goto(resolveStepUrl(step.url ?? "/", baseUrl, appUrl), timeout);
      return undefined;
    case "click":
    case "fill":
    case "type":
    case "select":
    case "press":
    case "upload":
    case "hover":
    case "wait":
      await driver[step.action](step, timeout);
      return undefined;
    case "scroll":
      await driver.scroll(step);
      return undefined;
    case "dialog": {
      const accept = step.dismiss === true ? false : step.accept !== false;
      driver.expectDialog(accept, step.promptText);
      return undefined;
    }
    case "resize":
      if (!step.width || !step.height) throw new Error("resize requires width and height");
      await driver.setViewport(step.width, step.height);
      return undefined;
    case "eval": {
      const code = step.js ?? step.expression ?? step.code ?? step.script;
      if (!code) throw new Error("eval requires js");
      return await driver.evaluate(code);
    }
    case "flag": {
      if (!step.key || (step.state !== "on" && step.state !== "off")) throw new Error("flag requires key and state (on|off)");
      const r = spawnSync(process.execPath, [CLI_BIN, "verify", "flag", step.key, step.state, "--work", work], {
        cwd: repoRootOf(work),
        encoding: "utf8",
        timeout: 10 * 60_000,
      });
      if (r.status !== 0) throw new Error(`flag ${step.key} ${step.state} failed: ${(r.stderr || r.stdout || "").trim().slice(-300)}`);
      return undefined;
    }
    case "exec": {
      if (!step.cmd) throw new Error("exec requires cmd");
      const r = spawnSync("bash", ["-c", step.cmd], { cwd: repoRootOf(work), encoding: "utf8", timeout: Math.max(timeout, 60_000) });
      if (r.status !== 0) throw new Error(`exec failed (exit ${r.status}): ${(r.stderr || r.stdout || "").trim().slice(-300)}`);
      return (r.stdout || "").trim().slice(0, 500);
    }
  }
}

export async function runAssertions(
  driver: BrowserDriver,
  asserts: BatchAssertion[],
  errors: { consoleErrors: string[]; pageErrors: string[]; failedRequests: string[]; dialogs: DialogRecord[] },
  overflow: { x: boolean; scrollWidth: number; innerWidth: number },
  currentUrl: string,
  textExcerpt: string,
  assertWaitMs = ASSERT_WAIT_MS,
): Promise<{ results: { ok: boolean; detail: string }[]; url: string; textExcerpt: string; overflow: { x: boolean; scrollWidth: number; innerWidth: number } }> {
  const results: { ok: boolean; detail: string }[] = [];
  let latestUrl = currentUrl;
  let latestText = textExcerpt;
  let latestOverflow = overflow;
  let waited = false;

  const mergeErrors = () => {
    const more = driver.drainErrors();
    for (const e of more.consoleErrors) if (errors.consoleErrors.length < 20 && !errors.consoleErrors.includes(e)) errors.consoleErrors.push(e);
    for (const e of more.pageErrors) if (errors.pageErrors.length < 20 && !errors.pageErrors.includes(e)) errors.pageErrors.push(e);
    for (const e of more.failedRequests) if (errors.failedRequests.length < 20 && !errors.failedRequests.includes(e)) errors.failedRequests.push(e);
    for (const d of more.dialogs) if (errors.dialogs.length < 20) errors.dialogs.push(d);
  };

  const assertKeys = new Set([
    "visible",
    "hidden",
    "selector",
    "contains",
    "equals",
    "urlContains",
    "noConsoleErrors",
    "noFailedRequests",
    "noHorizontalOverflow",
  ]);

  for (const a of asserts) {
    if (!a || typeof a !== "object") {
      results.push({ ok: false, detail: `invalid assertion: ${JSON.stringify(a)}` });
      continue;
    }
    const before = results.length;
    const unknown = Object.keys(a).filter((k) => !assertKeys.has(k));
    if (unknown.length) {
      results.push({ ok: false, detail: `unknown assertion key(s): ${unknown.join(", ")}` });
    }
    if (a.visible) {
      const ok = await driver.waitVisible(a.visible, assertWaitMs);
      waited = true;
      results.push({ ok, detail: ok ? `visible: ${a.visible}` : `expected visible: ${a.visible}` });
    }
    if (a.hidden) {
      const ok = await driver.waitHidden(a.hidden, Math.min(assertWaitMs, HIDDEN_WAIT_MS));
      waited = true;
      results.push({ ok, detail: ok ? `hidden: ${a.hidden}` : `expected hidden: ${a.hidden}` });
    }
    if (a.selector && (a.contains !== undefined || a.equals !== undefined)) {
      let actual: string | null = null;
      const matches = (val: string | null): boolean => {
        if (val === null) return false;
        if (a.equals !== undefined && val.trim() !== a.equals.trim()) return false;
        if (a.contains !== undefined && !val.includes(a.contains)) return false;
        return true;
      };
      await pollUntil(async () => {
        actual = await driver.textOf(a.selector as string);
        return matches(actual);
      }, assertWaitMs);
      waited = true;
      const text = actual ?? "";
      if (a.equals !== undefined) {
        const ok = actual !== null && text.trim() === a.equals.trim();
        results.push({ ok, detail: actual === null ? `selector not found: ${a.selector}` : ok ? `${a.selector} == "${a.equals}"` : `${a.selector}: expected "${a.equals}", got "${text.trim().slice(0, 120)}"` });
      }
      if (a.contains !== undefined) {
        const ok = actual !== null && text.includes(a.contains);
        results.push({ ok, detail: actual === null ? `selector not found: ${a.selector}` : ok ? `${a.selector} contains "${a.contains}"` : `${a.selector}: missing "${a.contains}" in "${text.trim().slice(0, 120)}"` });
      }
    } else if (a.selector) {
      const selector = a.selector;
      const ok = await pollUntil(() => driver.isVisible({ selector }), assertWaitMs);
      waited = true;
      results.push({ ok, detail: ok ? `visible: ${selector}` : `expected visible: ${selector}` });
    } else {
      if (a.contains !== undefined) {
        const needle = a.contains;
        let ok = latestText.includes(needle);
        if (!ok) {
          ok = await pollUntil(async () => {
            latestText = await driver.textExcerpt();
            return latestText.includes(needle);
          }, assertWaitMs, 150);
          waited = true;
        }
        results.push({ ok, detail: ok ? `page contains "${needle}"` : `page missing "${needle}"` });
      }
      if (a.equals !== undefined) {
        results.push({ ok: false, detail: 'assertion "equals" requires "selector"' });
      }
    }
    if (a.urlContains) {
      const needle = a.urlContains;
      let ok = latestUrl.includes(needle);
      if (!ok) {
        ok = await pollUntil(async () => {
          latestUrl = await driver.url();
          return latestUrl.includes(needle);
        }, Math.min(assertWaitMs, 2500), 120);
        waited = true;
      }
      results.push({ ok, detail: ok ? `url contains ${needle}` : `url "${latestUrl}" does not contain "${needle}"` });
    }
    if (a.noConsoleErrors) {
      mergeErrors();
      const count = errors.consoleErrors.length + errors.pageErrors.length;
      results.push({ ok: count === 0, detail: count === 0 ? "no console/page errors" : `${count} console/page error(s)` });
    }
    if (a.noFailedRequests) {
      mergeErrors();
      const count = errors.failedRequests.length;
      results.push({ ok: count === 0, detail: count === 0 ? "no failed requests" : `${count} failed request(s)` });
    }
    if (a.noHorizontalOverflow) {
      if (waited) latestOverflow = await driver.overflow();
      results.push({
        ok: !latestOverflow.x,
        detail: !latestOverflow.x ? "no horizontal overflow" : `horizontal overflow (${latestOverflow.scrollWidth}px > ${latestOverflow.innerWidth}px)`,
      });
    }
    if (results.length === before) {
      results.push({ ok: false, detail: `empty or unsupported assertion: ${JSON.stringify(a)}` });
    }
  }
  mergeErrors();
  return { results, url: latestUrl, textExcerpt: latestText, overflow: latestOverflow };
}

function capturedFilesLookBlank(full: string): boolean {
  const dir = dirname(full);
  const name = basename(full);
  const crops = readdirSync(dir)
    .filter((f) => sizeOfFile(f)?.from === name)
    .map((f) => join(dir, f));
  if (crops.length > 0) return crops.some((c) => imageLooksBlank(c));
  return imageLooksBlank(full);
}

/** Captures a proof screenshot: uses `gespann shot` when headed on X11 (preserving mirror cutouts), else driver screenshot. */
async function captureProof(
  driver: BrowserDriver,
  out: string,
  shotName: string,
  headless: boolean,
  expectVisibleContent = false,
  page?: Box,
): Promise<boolean> {
  const full = join(out, safeShotName(shotName));
  mkdirSync(out, { recursive: true });
  await driver.waitForShotReady(expectVisibleContent);
  if (!headless && process.env.DISPLAY) {
    if (screenshot(full, page)) {
      if (expectVisibleContent && capturedFilesLookBlank(full)) {
        for (let attempt = 0; attempt < 2; attempt++) {
          await new Promise((r) => setTimeout(r, 1000));
          await driver.flushPaint();
          if (screenshot(full, page) && !capturedFilesLookBlank(full)) return true;
        }
      }
      return true;
    }
  }
  return await driver.screenshotTo(full);
}

/** Converts an absolute URL on the copy/mirror origin to a portable relative path for base-branch replay. */
function portableStepUrl(raw: string, origins: Set<string>): string {
  if (!/^https?:\/\//i.test(raw)) return raw;
  try {
    const u = new URL(raw);
    if (origins.has(u.origin)) {
      if (u.pathname === "/__gespann/mirror") {
        const p = u.searchParams.get("path");
        return p && p.startsWith("/") ? p : "/";
      }
      return `${u.pathname}${u.search}${u.hash}`;
    }
  } catch {
    // keep as-is
  }
  return raw;
}

function portableSteps(steps: BatchStep[] | undefined, origins: Set<string>): BatchStep[] | undefined {
  if (!steps?.length) return undefined;
  return steps.map((s) => (s.action === "goto" && s.url ? { ...s, url: portableStepUrl(s.url, origins) } : s));
}

/** Persists a portable, merged copy of the batch plan to `work/batch-plan.json` for base-branch replay. */
function saveBatchPlan(work: string, plan: BatchPlan, baseUrl: string, appUrl: string | undefined): void {
  try {
    const origins = new Set<string>();
    for (const candidate of [baseUrl, appUrl, plan.url]) {
      if (!candidate) continue;
      try {
        origins.add(new URL(candidate).origin);
      } catch {
        // ignore invalid URL
      }
    }
    const file = join(work, BATCH_PLAN_FILE);
    let prev: { setup?: BatchStep[]; checks?: BatchCheck[] } = {};
    if (existsSync(file)) {
      try {
        prev = JSON.parse(readFileSync(file, "utf8")) as { setup?: BatchStep[]; checks?: BatchCheck[] };
      } catch {
        // ignore malformed prior plan
      }
    }
    const setup = plan.setup?.length ? portableSteps(plan.setup, origins) : prev.setup;
    const incoming: BatchCheck[] = plan.checks.map((c, idx) => ({
      ...c,
      id: c.id || `check-${idx + 1}`,
      steps: portableSteps(c.steps, origins),
    }));
    const incomingIds = new Set(incoming.map((c) => c.id));
    const priorChecks = Array.isArray(prev.checks) ? prev.checks.filter((c) => c?.id && !incomingIds.has(c.id)) : [];
    const saved: BatchPlan = {
      ...(setup?.length ? { setup } : {}),
      checks: [...priorChecks, ...incoming],
    };
    writeFileSync(file, `${JSON.stringify(saved, null, 2)}\n`);
  } catch {
    // saving replay metadata is best-effort
  }
}

export async function runBatch(
  plan: BatchPlan,
  opts: { work: string; out: string; url?: string; viewport?: string; headless?: boolean },
): Promise<BatchReport> {
  if (!plan || !Array.isArray(plan.checks)) throw new Error("batch plan needs a checks array");
  const started = Date.now();
  const work = resolve(opts.work);
  const out = resolve(opts.out);
  mkdirSync(work, { recursive: true });
  mkdirSync(out, { recursive: true });

  const prepared = readPrepared(work);
  const baseUrl = opts.url || plan.url || prepared.mirror || prepared.url || "";
  const viewport = parseViewport(opts.viewport ?? plan.viewport);
  const headless = opts.headless ?? !process.env.DISPLAY;
  const timeoutMs = plan.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const onMirror = isMirrorBase(baseUrl, prepared);
  // Mirror mode on a headed display must match viewport-proof.mjs: kiosk window sized to $DISPLAY with
  // no viewport emulation so all mirror frames sit at 1:1 display pixels and mirror-timeline/crops work.
  const kioskDisplay = !headless && onMirror ? (readDisplaySize() ?? viewport) : null;

  const incomingEntries: ProgressCheckEntry[] = plan.checks.map((c, idx) => ({
    id: c.id || `check-${idx + 1}`,
    expect: c.expect,
    result: null,
    ...(c.focus ? { focus: true as const } : {}),
    ...(c.flag ? { flag: c.flag } : {}),
    ...(c.state ? { state: c.state } : {}),
  }));

  let existingEntries: ProgressCheckEntry[] = [];
  const progressPath = join(work, "progress.json");
  if (existsSync(progressPath)) {
    try {
      const prev = JSON.parse(readFileSync(progressPath, "utf8")) as { checks?: ProgressCheckEntry[] };
      if (Array.isArray(prev.checks)) {
        const incomingIds = new Set(incomingEntries.map((c) => c.id));
        existingEntries = prev.checks.filter((c) => c?.id && !incomingIds.has(c.id));
      }
    } catch {
      // ignore malformed prior progress
    }
  }
  const progressEntries: ProgressCheckEntry[] = [...existingEntries, ...incomingEntries];
  const entryOffset = existingEntries.length;

  const saveProgress = (nowText: string) => {
    try {
      writeProgress(work, JSON.stringify({ checks: progressEntries, now: nowText }));
    } catch {
      // progress is live telemetry only
    }
  };

  saveProgress(plan.setup?.length ? "Running setup steps" : "Starting checks");

  const pw = loadPlaywright();
  noteFootage(work, { kind: "browser", at: Date.now(), ...(headless ? { hidden: true } : {}) });
  const driver = pw ? await createPlaywrightDriver(pw, viewport, headless, kioskDisplay) : await createCdpDriver(viewport, headless, kioskDisplay);

  const found = headless || onMirror || !process.env.DISPLAY ? null : await findPage(driver);
  let shownPage: Box | undefined;
  const notePage = (width: number, height: number, since?: number) => {
    if (!found) return;
    const { x, y, screen } = found;
    shownPage = { x, y, w: Math.min(width, screen.w - x), h: Math.min(height, screen.h - y) };
    noteFootage(work, { kind: "view", at: Date.now(), ...(since === undefined ? {} : { since }), ...shownPage, screen });
  };
  notePage(viewport.width, viewport.height);

  let paged = false;
  const run = async (step: BatchStep): Promise<unknown> => {
    try {
      const since = Date.now();
      const value = await runOneStep(driver, step, baseUrl, prepared.url, work, timeoutMs);
      if (found && step.action === "resize" && step.width && step.height) {
        await driver.evaluate(WAIT_PAINT_RAF_JS).catch(() => {});
        await new Promise((r) => setTimeout(r, 150));
        notePage(step.width, step.height, since);
        // The videos hold their picture while the page changes its size: nothing else happens until then.
        await new Promise((r) => setTimeout(r, 500));
      }
      return value;
    } finally {
      // A page that failed to load is on the screen too, and is what the check found.
      if (!paged && step.action === "goto") {
        paged = true;
        noteFootage(work, { kind: "page", at: Date.now() });
      }
    }
  };

  try {
    if (plan.setup?.length) {
      try {
        for (const step of plan.setup) await run(step);
      } catch (err) {
        await captureProof(driver, out, "setup-error.png", headless, false, shownPage).catch(() => false);
        const elements = await driver.elementHints();
        return {
          ok: false,
          driver: driver.kind,
          baseUrl,
          setupError: (err as Error).message,
          setupElements: elements,
          checks: [],
          durationMs: Date.now() - started,
        };
      }
      driver.drainErrors();
    }

    const reports: CheckReport[] = [];
    for (let i = 0; i < plan.checks.length; i++) {
      const check = plan.checks[i] as BatchCheck;
      const entry = progressEntries[entryOffset + i] as ProgressCheckEntry;
      const t0 = Date.now();
      entry.result = "running";
      saveProgress(check.expect);
      driver.drainErrors();

      const evals: unknown[] = [];
      let stepError: string | undefined;
      for (const step of check.steps ?? []) {
        try {
          const val = await run(step);
          if (val !== undefined) evals.push(val);
        } catch (err) {
          stepError = `${step.action}: ${(err as Error).message}`;
          break;
        }
      }

      let [url, title, overflow, textExcerpt] = await Promise.all([driver.url(), driver.title(), driver.overflow(), driver.textExcerpt()]);
      const errors = driver.drainErrors();
      let assertions: { ok: boolean; detail: string }[] = [];
      if (!stepError && check.assert?.length) {
        const evaluated = await runAssertions(driver, check.assert, errors, overflow, url, textExcerpt, Math.min(timeoutMs, ASSERT_WAIT_MS));
        assertions = evaluated.results;
        url = evaluated.url;
        textExcerpt = evaluated.textExcerpt;
        overflow = evaluated.overflow;
        // Refresh title & excerpt if async hydration settled during assertion polling.
        if (!textExcerpt || !title) {
          const [refreshedTitle, refreshedText] = await Promise.all([driver.title(), driver.textExcerpt()]);
          if (refreshedTitle) title = refreshedTitle;
          if (refreshedText) textExcerpt = refreshedText;
        }
      }
      const failedAsserts = assertions.filter((a) => !a.ok);

      const shotName = check.shot ? safeShotName(check.shot) : undefined;
      const expectVisibleContent = textExcerpt.trim().length > 10;
      let shotOk: boolean | undefined;
      if (shotName) {
        shotOk = await captureProof(driver, out, shotName, headless, expectVisibleContent, shownPage);
      } else if (stepError || failedAsserts.length) {
        await captureProof(driver, out, `${entry.id.replace(/[^A-Za-z0-9._-]+/g, "-")}-error.png`, headless, expectVisibleContent, shownPage).catch(() => false);
      }

      const mirrorWarnings = await driver.mirrorWarnings();
      const passed = !stepError && failedAsserts.length === 0;
      const observed = stepError
        ? `Step failed: ${stepError}`
        : failedAsserts.length
          ? failedAsserts.map((a) => a.detail).join("; ")
          : assertions.length
            ? assertions.map((a) => a.detail).join("; ")
            : `Reached ${url}${title ? ` (${title})` : ""}`;

      entry.result = passed ? "pass" : "fail";
      entry.observed = observed.slice(0, 280);
      saveProgress(`${passed ? "Passed" : "Failed"}: ${check.expect}`);

      const elements = passed ? undefined : await driver.elementHints();
      reports.push({
        id: entry.id,
        expect: check.expect,
        result: passed ? "pass" : "fail",
        observed,
        url,
        title,
        ...(shotName ? { shot: shotName, shotOk } : {}),
        ...(evals.length ? { evals } : {}),
        ...(errors.dialogs.length ? { dialogs: errors.dialogs } : {}),
        ...(assertions.length ? { assertions } : {}),
        ...(errors.consoleErrors.length ? { consoleErrors: errors.consoleErrors } : {}),
        ...(errors.pageErrors.length ? { pageErrors: errors.pageErrors } : {}),
        ...(errors.failedRequests.length ? { failedRequests: errors.failedRequests } : {}),
        overflow,
        ...(mirrorWarnings.length ? { mirrorWarnings } : {}),
        textExcerpt,
        ...(stepError ? { error: stepError } : {}),
        ...(elements ? { elements } : {}),
        durationMs: Date.now() - t0,
      });
    }

    saveBatchPlan(work, plan, baseUrl, prepared.url);

    return {
      ok: reports.every((r) => r.result === "pass"),
      driver: driver.kind,
      baseUrl,
      checks: reports,
      durationMs: Date.now() - started,
    };
  } finally {
    // The recording ends on the last result, not on the desktop behind it.
    if (paged && !headless) await new Promise((r) => setTimeout(r, 1000));
    noteFootage(work, { kind: "closed", at: Date.now() });
    await driver.close();
  }
}
