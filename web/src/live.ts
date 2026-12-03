import { useCallback, useSyncExternalStore } from "react";
import { api, ApiError } from "./api.ts";

/**
 * Everything the web app reads from outside React: API resources, the address bar and a clock.
 * Components subscribe through useSyncExternalStore, so this repo needs no useEffect (eslint.config.mjs).
 */

export interface Snapshot<T> {
  data: T | null;
  error: string | null;
  /** With `error`: the HTTP status of the failed answer, 0 when the server was not reached (offline, DNS, CORS). */
  status: number | null;
  /** When the last answer arrived (ms since epoch), 0 before the first. */
  at: number;
  /** When `data` arrived, 0 before the first good answer: with `error` set, what is on screen dates from then. */
  okAt: number;
  /**
   * When the request that brought `data` was sent, on the page's monotonic clock (`performance.now()`), 0
   * before the first good answer. A lifetime the server gave in its answer counts from here: the time the
   * answer spent on the way is part of it.
   */
  okSent: number;
}

interface Subscriber {
  live?: (d: unknown) => boolean;
  pollMs: number;
}

interface Entry {
  path: string;
  snap: Snapshot<unknown>;
  subs: Map<() => void, Subscriber>;
  gen: number;
  pending: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Cancels the request on its way, when a newer one replaces it or nobody shows the path any more. */
  ctl: AbortController | undefined;
  /** Failed loads in a row that are worth retrying (offline, 5xx): spaces the retries out. */
  failures: number;
}

const EMPTY: Snapshot<never> = { data: null, error: null, status: null, at: 0, okAt: 0, okSent: 0 };
const entries = new Map<string, Entry>();

/** Offline and server errors pass; a 4xx (not found, no access) stays until something changes. */
const retryable = (status: number | null) => status === 0 || (status !== null && status >= 500);

/** 2, 4, 8, 16, then every 30 seconds. */
export const retryDelay = (failures: number) => Math.min(30_000, 2000 * 2 ** Math.max(0, failures - 1));

function schedule(e: Entry): void {
  const data = e.snap.data;
  const waits = data === null ? [] : [...e.subs.values()].filter((s) => s.live?.(data)).map((s) => s.pollMs);
  if (e.subs.size && e.snap.error !== null && retryable(e.snap.status)) waits.push(retryDelay(e.failures));
  if (!waits.length) {
    clearTimeout(e.timer);
    e.timer = undefined;
    return;
  }
  e.timer ??= setTimeout(() => {
    e.timer = undefined;
    void load(e);
  }, Math.min(...waits));
}

/** Fetches now; the request a newer fetch overtakes is cancelled and its answer dropped. */
function load(e: Entry): Promise<void> {
  const gen = ++e.gen;
  e.pending = true;
  e.ctl?.abort();
  const ctl = (e.ctl = new AbortController());
  const sent = performance.now();
  return api<unknown>(e.path, undefined, ctl.signal).then(
    (data) => settle(e, gen, data, null, sent),
    (err: Error) => settle(e, gen, e.snap.data, err, sent),
  );
}

function settle(e: Entry, gen: number, data: unknown, err: Error | null, sent: number): void {
  if (gen !== e.gen || entries.get(e.path) !== e) return;
  e.pending = false;
  e.ctl = undefined;
  const now = Date.now();
  const status = err ? (err instanceof ApiError ? err.status : 0) : null;
  e.failures = err && retryable(status) ? e.failures + 1 : 0;
  e.snap = { data, error: err ? err.message || "Request failed" : null, status, at: now, okAt: err ? e.snap.okAt : now, okSent: err ? e.snap.okSent : sent };
  for (const notify of e.subs.keys()) notify();
  schedule(e);
  checkStale();
}

function subscribe(path: string, sub: Subscriber, notify: () => void): () => void {
  let e = entries.get(path);
  const fresh = !e;
  if (!e) {
    e = { path, snap: EMPTY, subs: new Map(), gen: 0, pending: false, timer: undefined, ctl: undefined, failures: 0 };
    entries.set(path, e);
  }
  e.subs.set(notify, sub);
  if (fresh) void load(e);
  else schedule(e);
  const entry = e;
  return () => {
    entry.subs.delete(notify);
    schedule(entry);
    // React re-subscribes in the same commit when a subscriber's options change; only a real last leave drops the entry.
    queueMicrotask(() => {
      if (entry.subs.size || entries.get(path) !== entry) return;
      clearTimeout(entry.timer);
      // A search typed further, or a page left: its answer would land nowhere.
      entry.ctl?.abort();
      entries.delete(path);
      checkStale();
    });
  };
}

/** The store without React (tests): `notify` runs on every answer for `path`; returns the unsubscribe. */
export function watch(path: string, notify: () => void, live?: (d: unknown) => boolean, pollMs = 4000): () => void {
  return subscribe(path, { live, pollMs }, notify);
}

/** What the store holds for `path` right now. */
export function peek<T>(path: string): Snapshot<T> {
  return (entries.get(path)?.snap ?? EMPTY) as Snapshot<T>;
}

/** Fetches every resource on screen again, except those already on their way. */
function refreshAll(): void {
  for (const e of entries.values()) if (e.subs.size && !e.pending) void load(e);
}

/** Fetches again what failed, now: the Retry buttons and the browser coming back online. */
export function retryFailed(): Promise<void> {
  const failed = [...entries.values()].filter((e) => e.subs.size && e.snap.error !== null);
  for (const e of failed) {
    clearTimeout(e.timer);
    e.timer = undefined;
  }
  return Promise.all(failed.map((e) => load(e))).then(() => undefined);
}

/**
 * What is on screen while a reload fails: `since` is when the oldest of it loaded, `offline` whether the server
 * was not reached at all. Null while everything on screen is current.
 */
export interface Stale {
  since: number;
  offline: boolean;
}

let stale: Stale | null = null;
const staleSubs = new Set<() => void>();

function checkStale(): void {
  let next: Stale | null = null;
  const shown = [...entries.values()].filter((e) => e.subs.size && e.snap.error !== null);
  // Something on screen has nothing to show but its error card, which already says what failed and offers Try again.
  const failedOutright = shown.some((e) => e.snap.data === null);
  for (const e of failedOutright ? [] : shown) {
    const offline = e.snap.status === 0;
    next = next ? { since: Math.min(next.since, e.snap.okAt), offline: next.offline || offline } : { since: e.snap.okAt, offline };
  }
  if (next?.since === stale?.since && next?.offline === stale?.offline) return;
  stale = next;
  for (const n of staleSubs) n();
}

function onStale(notify: () => void): () => void {
  staleSubs.add(notify);
  return () => staleSubs.delete(notify);
}

/** Whether the page shows data a reload could not refresh, for the banner that says so. */
export function useStale(): Stale | null {
  return useSyncExternalStore(onStale, staleNow, staleNow);
}

export const staleNow = (): Stale | null => stale;

if (typeof window !== "undefined") {
  window.addEventListener("online", () => void retryFailed());
  // A tab in the background for a while (laptop asleep) comes back with fresh data.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void retryFailed();
  });
}

/**
 * Loads `/api${path}` and reloads it every `pollMs` while `live(data)` says work is running.
 * Components that ask for the same path share one request. Pass `live` as a module-level function:
 * a new function on every render subscribes again on every render.
 */
export function useResource<T>(path: string | null, live?: (d: T) => boolean, pollMs = 4000) {
  const sub = useCallback((notify: () => void) => (path === null ? () => undefined : subscribe(path, { live: live as Subscriber["live"], pollMs }, notify)), [path, live, pollMs]);
  const read = () => (path === null ? EMPTY : (entries.get(path)?.snap ?? EMPTY));
  // The same read on the server, so a test can render a page from what the store holds.
  const snap = useSyncExternalStore(sub, read, read) as Snapshot<T>;
  const reload = useCallback(async () => {
    const e = path === null ? undefined : entries.get(path);
    if (e) await load(e);
  }, [path]);
  return { ...snap, reload };
}

function onPathChange(notify: () => void): () => void {
  window.addEventListener("popstate", notify);
  return () => window.removeEventListener("popstate", notify);
}

export function usePath(): string {
  const read = () => location.pathname;
  return useSyncExternalStore(onPathChange, read, read);
}

/** The query string, which navigate() changes as it changes the path. */
export function useSearch(): string {
  const read = () => location.search;
  return useSyncExternalStore(onPathChange, read, read);
}

/** The fragment changes on a hash link (hashchange) and on navigate() or Back to another path (popstate). */
function onHashChange(notify: () => void): () => void {
  window.addEventListener("hashchange", notify);
  window.addEventListener("popstate", notify);
  return () => {
    window.removeEventListener("hashchange", notify);
    window.removeEventListener("popstate", notify);
  };
}

/** The address bar's fragment without `#`, raw: `/settings#plan` gives "plan". */
export function useHash(): string {
  return useSyncExternalStore(onHashChange, () => location.hash.slice(1));
}

/** Sets the fragment as a new history entry, without the browser's jump to an element of that id. */
export function setHash(hash: string): void {
  if (location.hash.slice(1) === hash) return;
  const old = location.href;
  history.pushState(null, "", `#${hash}`);
  window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL: old, newURL: location.href }));
}

/**
 * After a move to another page, focus goes to the new page's heading (or the page while it loads), so the keyboard
 * starts there and a screen reader reads the new page instead of staying on the old link.
 */
export function focusPage(): void {
  watching?.disconnect();
  watching = undefined;
  const main = document.getElementById("main");
  if (!main) return;
  if (focusHeading(main)) return;
  focusStart(main);
  // The page is still loading: hand focus on to its heading once it shows, unless the user moved on.
  const watch = new MutationObserver(() => {
    if (document.activeElement !== main) watch.disconnect();
    else if (focusHeading(main)) watch.disconnect();
  });
  watch.observe(main, { childList: true, subtree: true });
  setTimeout(() => watch.disconnect(), 10_000);
  watching = watch;
}

let watching: MutationObserver | undefined;

/** The page's visible heading: a page can have one for phones and one for wider screens, and only one shows. */
function focusHeading(main: HTMLElement): boolean {
  const heading = [...main.querySelectorAll<HTMLElement>("h1")].find((h) => h.getClientRects().length > 0);
  if (!heading) return false;
  focusStart(heading);
  return true;
}

/** Focuses a start point that is not a control, without leaving it in the Tab order or clickable once focus moves on. */
function focusStart(el: HTMLElement): void {
  if (!el.hasAttribute("tabindex")) {
    el.setAttribute("tabindex", "-1");
    const drop = () => {
      // The window lost focus; the browser returns it here.
      if (!document.hasFocus()) return;
      el.removeAttribute("tabindex");
      el.removeEventListener("blur", drop);
    };
    el.addEventListener("blur", drop);
  }
  el.focus({ preventScroll: true });
}

let shownPath = typeof window === "undefined" ? "" : location.pathname;

/** Every move inside the app (link, back, forward) refreshes what stays on screen, such as the sidebar's projects. */
if (typeof window !== "undefined")
  window.addEventListener("popstate", () => {
    setTimeout(refreshAll, 0);
    if (location.pathname === shownPath) return;
    shownPath = location.pathname;
    // After React rendered the new page.
    requestAnimationFrame(() => requestAnimationFrame(focusPage));
  });

export function navigate(to: string, replace = false): void {
  if (replace) history.replaceState(null, "", to);
  else history.pushState(null, "", to);
  window.dispatchEvent(new PopStateEvent("popstate"));
  if (!replace) window.scrollTo(0, 0);
}

let tick = 0;
const tickers = new Set<() => void>();
let ticking: ReturnType<typeof setInterval> | undefined;

function onTick(notify: () => void): () => void {
  tickers.add(notify);
  ticking ??= setInterval(() => {
    tick++;
    for (const n of tickers) n();
  }, 1000);
  return () => {
    tickers.delete(notify);
    if (tickers.size) return;
    clearInterval(ticking);
    ticking = undefined;
  };
}

const still = () => () => undefined;

/** Re-renders once a second while `on`, so running clocks count. */
export function useTick(on: boolean): void {
  useSyncExternalStore(on ? onTick : still, () => tick);
}

/**
 * `fn` called once `ms` after the last call, for typing that asks the server: a search field sends one
 * request when the typing pauses, not one per key. `now` runs a waiting call at once (Enter), `cancel` drops it.
 */
export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): ((...args: A) => void) & { now: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting: A | undefined;
  const fire = () => {
    clearTimeout(timer);
    timer = undefined;
    const args = waiting;
    waiting = undefined;
    if (args) fn(...args);
  };
  return Object.assign(
    (...args: A) => {
      waiting = args;
      clearTimeout(timer);
      timer = setTimeout(fire, ms);
    },
    {
      now: fire,
      cancel: () => {
        clearTimeout(timer);
        timer = undefined;
        waiting = undefined;
      },
    },
  );
}
