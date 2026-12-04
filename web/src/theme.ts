import { useSyncExternalStore } from "react";

/**
 * Light or dark: the system's setting unless the user picked one, which is remembered in this browser.
 * public/theme.js applies the same choice before the first paint, so a reload never flashes the other theme.
 */
export type ThemeChoice = "system" | "light" | "dark";

const KEY = "gespann-theme";
const system = typeof window === "undefined" ? null : window.matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

function read(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

let current: ThemeChoice = typeof window === "undefined" ? "system" : read();

function apply(): void {
  const dark = current === "system" ? !!system?.matches : current === "dark";
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  if (current === "system") delete root.dataset.theme;
  else root.dataset.theme = current;
  // The browser's own bars: a picked theme sets both metas to its background (index.css --background);
  // "Same as system" gives each meta back its own value for its media query (index.html, kept in data-system).
  const background = getComputedStyle(root).getPropertyValue("--background").trim();
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    meta.dataset.system ??= meta.content;
    meta.content = current === "system" ? meta.dataset.system : background || meta.content;
  }
}

export function setTheme(choice: ThemeChoice): void {
  current = choice;
  try {
    if (choice === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, choice);
  } catch {
    // Storage blocked (private window): the choice holds until the page closes.
  }
  apply();
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useTheme(): ThemeChoice {
  return useSyncExternalStore(subscribe, () => current, () => "system");
}

if (typeof window !== "undefined") {
  // The system switches (sunset, a setting): follow it while the user has not picked a theme.
  system?.addEventListener("change", () => current === "system" && apply());
  // Another tab picked a theme.
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY && e.key !== null) return;
    current = read();
    apply();
    for (const l of listeners) l();
  });
}
