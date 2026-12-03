import { spawnSync } from "node:child_process";

/**
 * Feature flags a PR touches, read from its diff before the tester starts. Only candidates: the
 * tester confirms each one from the code and tests a confirmed flag off, then on (see prompt.ts).
 */
export interface FlagChange {
  key: string;
  /** The same flag under other names, e.g. its environment variable `NEW_CHECKOUT_ENABLED` for `new-checkout`. */
  aliases?: string[];
  /** added: only on new lines; removed: only on deleted lines; changed: on both. */
  kind: "added" | "changed" | "removed";
  files: string[];
}

/** The candidates of a run, in its work dir: the tester's prompt lists them, the verdict must judge each. */
export const FLAG_CHANGES = "flag-changes.json";

/** Flag SDK and helper calls whose first argument is the flag's key: PostHog, LaunchDarkly, Unleash, GrowthBook, Statsig, OpenFeature, Flipper, waffle and the usual home-made names. */
const CALL =
  /\b(?:isFeatureEnabled|featureEnabled|isFeatureOn|isFlagEnabled|flagEnabled|isFlagOn|hasFeature|getFeatureFlag|getFeatureFlagPayload|getFeatureFlagResult|useFeatureFlag\w*|useFlag|useFeatureIsOn|useFeatureValue|useGate|useFeatureGate|checkGate|getFeatureGate|isOn|isEnabled|variation|boolVariation|stringVariation|variationDetail|getBooleanValue|getBooleanDetails|feature_enabled|is_feature_enabled|flag_is_active|switch_is_active|feature_enabled\?|enabled\?)\s*\(\s*(?:[A-Za-z_][\w.]*\s*,\s*)?["'`:]([A-Za-z][\w.:/-]*)["'`]?/g;
/** Ruby's `Flipper[:new_checkout]` / `Feature[:x]`. */
const INDEX = /\b(?:Flipper|Feature|Features|Flags)\s*\[\s*[:"']([A-Za-z][\w.-]*)["']?\s*\]/g;
/** Environment flags: FEATURE_X, FF_X, ENABLE_X (with a framework's public prefix), X_ENABLED. */
const ENV = /\b((?:NEXT_PUBLIC_|VITE_|REACT_APP_|PUBLIC_|EXPO_PUBLIC_)?(?:FEATURE|FF|FLAG|ENABLE)_[A-Z0-9_]*[A-Z0-9]|[A-Z][A-Z0-9_]*_(?:ENABLED|FLAG))\b/g;
/** In a flag registry file: a quoted key with a separator (`"new-checkout": {`, `key: "new_checkout"`). */
const REGISTRY = [/["'`]([a-z0-9]+(?:[-_.][a-z0-9]+)+)["'`]\s*:/g, /\b(?:key|flag|id)\s*[:=]\s*["'`]([A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)+)["'`]/g];
/** In a registry, `name: "X"` is a key, unless it is upper case: then it names the flag's variable (`env: { name: "NEW_CART_ENABLED" }`). */
const REGISTRY_NAME = /\bname\s*[:=]\s*["'`]([A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)+)["'`]/g;
/** A flag registry: a file named for flags (`flags.ts`, `features.yml`) or a file in a flag folder (`lib/feature-flags/registry.ts`). */
const REGISTRY_FILE = /(?:^|\/)[^/]*(?:flag|feature|toggle)[^/]*$|(?:^|\/)[^/]*(?:flag|toggle)[^/]*\/[^/]+$/i;
/** Tests flip flags all the time; docs and lockfiles only mention them. */
const IGNORED = /(?:^|\/)(?:tests?|__tests__|e2e|spec|fixtures|docs?)\/|\.(?:test|spec)\.\w+$|_test\.\w+$|\.(?:md|mdx|lock|snap)$|(?:^|\/)(?:package-lock\.json|CHANGELOG[^/]*)$/i;
/** Settings of the flag system itself (`FEATURE_FLAGS`, `FEATURE_FLAG_REFRESH_MS`) and values that only look like flags. */
const NOT_A_FLAG = /FLAGS|_FLAG_|_(?:MS|URL|KEY|TOKEN|SECRET|PATH|TIMEOUT|INTERVAL|TTL|SECONDS|DAYS)$/;

/** Match each side of a hunk, keeping candidates whose expression touches a changed line. */
function keysOf(lines: { text: string; changed: boolean }[], file: string): { key: string; env: boolean }[] {
  const ranges: { start: number; end: number }[] = [];
  let offset = 0;
  for (const { text, changed } of lines) {
    if (changed) ranges.push({ start: offset, end: offset + text.length + 1 });
    offset += text.length + 1;
  }
  if (!ranges.length) return [];
  const source = lines.map(({ text }) => text).join("\n");
  const keys: { key: string; env: boolean; index: number }[] = [];
  const find = (re: RegExp, env: (key: string) => boolean, accept = (_key: string) => true) => {
    let i = 0;
    for (const match of source.matchAll(re)) {
      const start = match.index;
      while (i < ranges.length && ranges[i]!.end <= start) i++;
      const key = match[1];
      if (key && ranges[i] && ranges[i]!.start < start + match[0].length && accept(key)) {
        keys.push({ key, env: env(key), index: start });
      }
    }
  };
  for (const re of [CALL, INDEX]) find(re, () => false);
  if (REGISTRY_FILE.test(file)) {
    for (const re of REGISTRY) find(re, () => false);
    find(REGISTRY_NAME, (key) => /^[A-Z0-9_]+$/.test(key));
  }
  find(ENV, () => true, (key) => !NOT_A_FLAG.test(key));
  return keys.sort((a, b) => a.index - b.index);
}

/** One name for a flag's key and its environment variable: `new-checkout`, `NEXT_PUBLIC_FEATURE_NEW_CHECKOUT` and `NEW_CHECKOUT_ENABLED` are all `NEW_CHECKOUT`. */
function canonical(key: string): string {
  return key
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^(?:NEXT_PUBLIC|VITE|REACT_APP|PUBLIC|EXPO_PUBLIC)_/, "")
    .replace(/^(?:FEATURE|FF|FLAG|ENABLE)_/, "")
    .replace(/_(?:ENABLED|FLAG)$/, "");
}

/** The flag keys on added and deleted lines of a unified diff (`git diff base...head`). */
export function flagChanges(diff: string): FlagChange[] {
  const seen = new Map<string, { added: boolean; removed: boolean; env: boolean; files: Set<string> }>();
  let file = "";
  type DiffLine = { text: string; changed: boolean };
  const sides: Record<"-" | "+", DiffLine[]> = { "-": [], "+": [] };
  const flush = () => {
    if (!file || file === "/dev/null" || IGNORED.test(file)) return;
    for (const sign of ["-", "+"] as const) {
      for (const { key, env } of keysOf(sides[sign], file)) {
        const e = seen.get(key) ?? { added: false, removed: false, env: true, files: new Set<string>() };
        e.env &&= env;
        if (sign === "+") e.added = true;
        else e.removed = true;
        e.files.add(file);
        seen.set(key, e);
      }
    }
    sides["-"] = [];
    sides["+"] = [];
  };
  // `---`/`+++` name the file only in a file's header: in a hunk they are a deleted `-- comment` or an added `++x`.
  let header = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      [file, header] = ["", true];
    } else if (line.startsWith("@@")) {
      flush();
      header = false;
    } else if (header) {
      if (line.startsWith("--- ")) file = line.slice(4).replace(/^a\//, "").split("\t")[0] ?? "";
      // A deleted file has `+++ /dev/null`: the old name stays.
      else if (line.startsWith("+++ ") && line !== "+++ /dev/null") file = line.slice(4).replace(/^b\//, "").split("\t")[0] ?? "";
    } else if (file && !IGNORED.test(file)) {
      const sign = line[0];
      if (sign === " " || sign === "-") sides["-"].push({ text: line.slice(1), changed: sign === "-" });
      if (sign === " " || sign === "+") sides["+"].push({ text: line.slice(1), changed: sign === "+" });
    }
  }
  flush();
  // A key and its environment variable are one flag, named by the key the code asks for. Two keys stay
  // two flags, even when they differ only in spelling: a renamed flag is a new one.
  const groups = new Map<string, { names: string[]; added: boolean; removed: boolean; files: Set<string> }>();
  const add = (id: string, key: string, e: { added: boolean; removed: boolean; files: Set<string> }) => {
    const g = groups.get(id) ?? { names: [], added: false, removed: false, files: new Set<string>() };
    g.names.push(key);
    g.added ||= e.added;
    g.removed ||= e.removed;
    for (const f of e.files) g.files.add(f);
    groups.set(id, g);
  };
  for (const [key, e] of seen) if (!e.env) add(key, key, e);
  for (const [key, e] of seen) {
    if (!e.env) continue;
    // After a rename the variable belongs to the key the code asks for now.
    const owners = [...seen].filter(([k, o]) => !o.env && canonical(k) === canonical(key));
    const owner = (owners.find(([, o]) => o.added) ?? owners[0])?.[0];
    add(owner ?? key, key, e);
  }
  return [...groups.values()].map((g) => {
    const [key = "", ...aliases] = g.names;
    return { key, ...(aliases.length ? { aliases } : {}), kind: g.added && g.removed ? "changed" : g.added ? "added" : "removed", files: [...g.files].sort() };
  });
}

/** The PR's diff in `repo` (its base merged with its head), with three lines of context; null when git cannot read it. */
export function prDiff(repo: string, base: string, head: string): string | null {
  const r = spawnSync("git", ["-C", repo, "diff", "--no-color", "--no-ext-diff", "-U3", `${base}...${head}`, "--"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 });
  return r.status === 0 ? r.stdout : null;
}

/** The PR's added and deleted lines, in the work dir: what a flag exception has to quote (`exceptionHolds` in verdict.ts). */
export const DIFF_LINES = "diff-lines.json";

/** Every added or deleted line of a diff, without its sign, once each; file headers are no lines. */
export function changedLines(diff: string): string[] {
  const lines = new Set<string>();
  let header = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) header = true;
    else if (line.startsWith("@@")) header = false;
    else if (!header && (line[0] === "+" || line[0] === "-") && line.slice(1).trim()) lines.add(line.slice(1).trim());
  }
  return [...lines];
}
