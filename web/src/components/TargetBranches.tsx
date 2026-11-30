import { Check, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useResource } from "../live.ts";
import { Button, cn, Input, Mono } from "./ui.tsx";

/** Branches teams commonly merge PRs into; offered as a click when the repository has them. */
const COMMON = ["main", "master", "develop", "dev", "staging", "release", "production", "next"];

/** The branches PRs into which are tested, as the project has them now: its own list, else the recipe's. Empty: any. */
export const effectiveBranches = (own: string[] | null, recipe: string[]) => own ?? recipe;

/** One line for the step's summary. */
export function branchesSummary(own: string[] | null, recipe: string[]): string {
  const list = effectiveBranches(own, recipe);
  if (list.length === 0) return "Every pull request, whatever branch it goes into.";
  const names = list.length === 1 ? list[0] : `${list.slice(0, -1).join(", ")} or ${list.at(-1)}`;
  return `Only pull requests into ${names}${own === null ? " (from verify.yml)" : ""}.`;
}

function Chip({ on, disabled, onClick, children }: { on: boolean; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border px-3 text-body transition-colors disabled:cursor-default disabled:opacity-60",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-info",
        on ? "border-foreground/40 bg-accent font-medium text-foreground" : "border-border text-muted-foreground hover:border-muted-foreground/50",
      )}
    >
      {on && <Check className="size-3.5" strokeWidth={3} />}
      {children}
    </button>
  );
}

/**
 * Picks the target branches: "All branches", or one or more branches PRs must go into to be tested.
 * Offers the default branch, the usual long-lived branches the repository has, and any other branch
 * by name.
 */
export function TargetBranches({
  projectId,
  defaultBranch,
  own,
  recipe,
  disabled,
  onChange,
}: {
  projectId: number;
  defaultBranch: string;
  own: string[] | null;
  recipe: string[];
  disabled?: boolean;
  onChange: (next: string[] | null) => void;
}) {
  const { data } = useResource<{ branches: string[] }>(`/projects/${projectId}/repo-branches`);
  const [other, setOther] = useState("");
  const selected = effectiveBranches(own, recipe);
  const existing = data?.branches ?? [];
  const offered = [...new Set([defaultBranch, ...COMMON.filter((b) => existing.includes(b)), ...selected])];
  const toggle = (b: string) => onChange(selected.includes(b) ? selected.filter((s) => s !== b) : [...selected, b]);
  const add = (b: string) => {
    const name = b.trim();
    if (name && !selected.includes(name)) onChange([...selected, name]);
    setOther("");
  };

  return (
    <div className="space-y-3">
      <div role="group" aria-label="Target branches" className="flex flex-wrap items-center gap-2">
        <Chip on={selected.length === 0} disabled={disabled} onClick={() => onChange([])}>
          All branches
        </Chip>
        {offered.map((b) => (
          <Chip key={b} on={selected.includes(b)} disabled={disabled} onClick={() => toggle(b)}>
            <span className="font-mono text-small">{b}</span>
          </Chip>
        ))}
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            add(other);
          }}
        >
          <Input value={other} onChange={(e) => setOther(e.target.value)} placeholder="Other branch" list={`branches-${projectId}`} className="h-8 w-40 font-mono" disabled={disabled} aria-label="Other branch" />
          <datalist id={`branches-${projectId}`}>
            {existing
              .filter((b) => !offered.includes(b))
              .map((b) => (
                <option key={b} value={b} />
              ))}
          </datalist>
          <Button type="submit" size="sm" variant="outline" disabled={disabled || !other.trim()}>
            <Plus className="size-3.5" /> Add
          </Button>
        </form>
      </div>
      <p className="text-body text-muted-foreground">
        A pull request into another branch gets no <Mono>gespann/verify</Mono> check and no comment, and the merge gate does not hold it. <em>Test PR</em> on the Runs page still tests it by hand.
      </p>
      {own === null && recipe.length > 0 && <p className="text-body text-muted-foreground">Set by the recipe&rsquo;s <Mono>trigger.branches</Mono>. A choice here takes its place.</p>}
      {own !== null && recipe.length > 0 && (
        <p className="text-body text-muted-foreground">
          The recipe names <Mono>{recipe.join(", ")}</Mono>; this choice takes its place.{" "}
          <button type="button" className="cursor-pointer underline underline-offset-2 hover:text-foreground disabled:cursor-default" disabled={disabled} onClick={() => onChange(null)}>
            Use the recipe&rsquo;s branches
          </button>
        </p>
      )}
    </div>
  );
}
