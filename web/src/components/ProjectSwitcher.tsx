import { Check } from "lucide-react";
import { useState } from "react";
import type { Attention, ProjectRow } from "../api.ts";
import { navigate } from "../live.ts";
import { landing } from "../nav.tsx";
import { closeSwitcher, listing, recentProjects } from "../switcher.ts";
import { KIND_WORD } from "./NeedsALook.tsx";
import { cn, Picker } from "./ui.tsx";

const TONE = { bad: "text-bad", warn: "text-warn", info: "text-info", muted: "text-muted-foreground" } as const;

/** The one word a project's row says, only when something is not as usual. */
export function projectWord(p: ProjectRow, attention: Attention | null): { word: string; tone: keyof typeof TONE } | null {
  const a = attention?.projects[p.id];
  if (a) return { word: KIND_WORD[a.worst], tone: a.worst === "fail" || a.worst === "setup" ? "bad" : a.worst === "blocked" ? "warn" : a.worst === "approval" ? "info" : "muted" };
  if (p.setup === "running" || p.setup === "queued") return { word: "Preparing", tone: "info" };
  if (p.last?.status === "running") return { word: "Running", tone: "info" };
  if (!p.active) return { word: p.setup === "ready" ? "Paused" : "Not set up", tone: "muted" };
  return null;
}

/** Find a project by typing and open it: ⌘K or Ctrl+K anywhere, or the button at the top of the sidebar. */
export function ProjectSwitcher({ projects, current, attention }: { projects: ProjectRow[]; current: number | null; attention: Attention | null }) {
  const [query, setQuery] = useState("");
  const l = listing(projects, query, recentProjects(), current);
  const n = l.matches;
  const status = query.trim() ? (n ? `${n} ${n === 1 ? "project matches" : "projects match"}` : "No project matches") : `${projects.length} projects`;
  const byId = new Map(projects.map((p) => [String(p.id), p]));
  return (
    <Picker
      label="Switch project"
      field="Find a project"
      placeholder="Find a project"
      query={query}
      onQuery={setQuery}
      status={status}
      empty={<>Nothing is called “{query.trim()}”. Try part of the repository name.</>}
      groups={l.groups.map((g) => ({
        key: g.key,
        title: g.title,
        items: g.projects.map((p) => {
          const slash = p.repo.indexOf("/");
          const w = projectWord(p, attention);
          const here = p.id === current;
          return {
            id: String(p.id),
            current: here,
            label: (
              <span className="flex items-center gap-2">
                <span className="min-w-0 wrap-anywhere">
                  <span className="text-muted-foreground">{p.repo.slice(0, slash + 1)}</span>
                  <span className={cn(here && "font-semibold")}>{p.repo.slice(slash + 1)}</span>
                </span>
                {here && <Check className="size-4 shrink-0 text-muted-foreground" role="img" aria-label="open now" />}
              </span>
            ),
            end: w && <span className={cn("shrink-0 text-small", TONE[w.tone])}>{w.word}</span>,
          };
        }),
      }))}
      footer={l.shown < l.matches ? `Showing ${l.shown} of ${l.matches}. Type to narrow it down.` : undefined}
      keys="↑ ↓ to move, Enter to open, Esc to close."
      onPick={(id) => {
        const p = byId.get(id);
        // The project's page takes the switcher's history entry over (live.ts navigate), so Back does not reopen it.
        closeSwitcher(!!p);
        if (p) navigate(`/projects/${p.id}/${landing(p)}`);
      }}
      onClose={() => closeSwitcher()}
      className="lg:top-12 lg:left-64 lg:mx-0"
    />
  );
}
