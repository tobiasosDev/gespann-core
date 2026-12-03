// The project switcher: whether it is open, its keyboard shortcut, the projects visited lately, and the
// order it lists projects in. No React components here, so the tests import it.
import { useSyncExternalStore } from "react";
import { layerOpen, popLayer, pushLayer, subscribeLayers } from "./live.ts";

/** From this many projects on the sidebar shows the switcher instead of the full list. */
export const SWITCHER_FROM = 13;

/** At most this many rows at once; typing narrows the rest down. */
export const SHOWN = 50;

const listeners = new Set<() => void>();
let open = false;
/** Opened below `lg`, with a history entry that Back leaves (live.ts pushLayer). */
let backed = false;
/** The sidebar turns the shortcut on while the user has two projects or more. */
let enabled = false;

function emit(): void {
  for (const l of listeners) l();
}

/** Called while the sidebar renders, so it only sets the flag; the sidebar shows the switcher only while it may. */
export function setSwitcherEnabled(on: boolean): void {
  enabled = on;
}

export function openSwitcher(): void {
  if (open || !enabled) return;
  open = true;
  backed = pushLayer("switcher");
  emit();
}

/** `leaving`: a project was picked and its page opens next, taking over the switcher's history entry. */
export function closeSwitcher(leaving = false): void {
  if (!open) return;
  open = false;
  if (backed) popLayer("switcher", leaving);
  backed = false;
  emit();
}

// Back on a phone closes the switcher and stays on the page.
if (typeof window !== "undefined")
  subscribeLayers(() => {
    if (!open || !backed || layerOpen("switcher")) return;
    open = false;
    backed = false;
    emit();
  });

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useSwitcherOpen(): boolean {
  return useSyncExternalStore(subscribe, () => open, () => false);
}

/** Apple devices, where ⌘ is the shortcut key and Ctrl+K deletes to the end of the line in a text field. */
const APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** "⌘K" on Apple devices, "Ctrl K" elsewhere. */
export const SHORTCUT = APPLE ? "⌘K" : "Ctrl K";
/** For aria-keyshortcuts. */
export const SHORTCUT_ARIA = APPLE ? "Meta+K" : "Control+K";

/** ⌘K on Apple devices, Ctrl+K elsewhere, without other modifiers. */
export const isShortcut = (e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">, apple = APPLE) =>
  (apple ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k";

if (typeof window !== "undefined")
  window.addEventListener("keydown", (e) => {
    if (!enabled || !isShortcut(e)) return;
    // Another modal (a question, the screenshot viewer) has the keyboard; the navigation drawer does not count.
    if (!open && document.querySelector("dialog[open]:not([data-nav-drawer])")) return;
    e.preventDefault();
    if (open) closeSwitcher();
    else openSwitcher();
  });

// Projects visited lately, newest first: the switcher lists them first, so ⌘K, Enter goes back to the last one.
const RECENT_KEY = "gespann-recent-projects";
const RECENT_MAX = 5;

export function recentProjects(): number[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x)).slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

/** Notes a visit; the same project again changes nothing. */
export function visitProject(id: number): void {
  const now = recentProjects();
  if (now[0] === id) return;
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...now.filter((x) => x !== id)].slice(0, RECENT_MAX)));
  } catch {
    // Storage blocked (private window): the switcher just has no recent projects.
  }
}

export interface Named {
  id: number;
  repo: string;
}

export interface Group<P> {
  key: string;
  /** Null: no heading (one owner, or a search). */
  title: string | null;
  projects: P[];
}

export interface Listing<P> {
  groups: Group<P>[];
  /** Projects that match, also those past `SHOWN`. */
  matches: number;
  shown: number;
}

const split = (repo: string) => {
  const i = repo.indexOf("/");
  return i < 0 ? { owner: "", name: repo } : { owner: repo.slice(0, i), name: repo.slice(i + 1) };
};

/**
 * How well `q` (lower case, trimmed) names the project; lower is better, null is no match.
 * The repository name first, then a word in it, then anywhere in owner/name, then its letters in order ("chw" → checkout-web).
 */
export function score(repo: string, q: string): number | null {
  if (!q) return 0;
  const full = repo.toLowerCase();
  const { name } = split(full);
  if (name.startsWith(q)) return 0;
  if (name.split(/[-_.\s]+/).some((w) => w.startsWith(q))) return 1;
  if (full.startsWith(q)) return 2;
  if (full.includes(q)) return 3;
  let at = 0;
  for (const ch of q.replace(/\s+/g, "")) {
    at = full.indexOf(ch, at);
    if (at < 0) return null;
    at++;
  }
  return 4;
}

/**
 * What the switcher lists. Without a search: the projects visited lately (not the open one), then every
 * project by name, in a block per owner when there is more than one. With a search: the matches, best first.
 */
export function listing<P extends Named>(projects: P[], query: string, recent: number[], current: number | null, shown = SHOWN): Listing<P> {
  const q = query.trim().toLowerCase();
  if (q) {
    const hits = projects
      .map((p) => ({ p, s: score(p.repo, q) }))
      .filter((x): x is { p: P; s: number } => x.s !== null);
    // Letters in order are a fallback: once the text itself is found somewhere, only those rows show.
    const exact = hits.some((x) => x.s < 4);
    const shownHits = hits
      .filter((x) => !exact || x.s < 4)
      .sort((a, b) => a.s - b.s || split(a.p.repo).name.localeCompare(split(b.p.repo).name) || a.p.repo.localeCompare(b.p.repo))
      .map((x) => x.p);
    return { groups: shownHits.length ? [{ key: "hits", title: null, projects: shownHits.slice(0, shown) }] : [], matches: shownHits.length, shown: Math.min(shown, shownHits.length) };
  }
  const byId = new Map(projects.map((p) => [p.id, p]));
  const lately = recent.filter((id) => id !== current && byId.has(id)).slice(0, 4).map((id) => byId.get(id) as P);
  const rest = projects.filter((p) => !lately.includes(p)).sort((a, b) => a.repo.localeCompare(b.repo));
  const owners = [...new Set(projects.map((p) => split(p.repo).owner))];
  const groups: Group<P>[] = lately.length ? [{ key: "recent", title: "Recent", projects: lately }] : [];
  if (owners.length > 1) for (const o of owners.sort()) groups.push({ key: `owner:${o}`, title: o || "Local", projects: rest.filter((p) => split(p.repo).owner === o) });
  else groups.push({ key: "all", title: lately.length ? "All projects" : null, projects: rest });
  // Cut to `shown` rows, keeping the order.
  let left = shown;
  const cut = groups
    .map((g) => {
      const projects = g.projects.slice(0, Math.max(0, left));
      left -= projects.length;
      return { ...g, projects };
    })
    .filter((g) => g.projects.length);
  return { groups: cut, matches: projects.length, shown: Math.min(shown, lately.length + rest.length) };
}
