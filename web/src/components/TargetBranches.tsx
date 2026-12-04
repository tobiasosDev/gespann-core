import { Plus } from "lucide-react";
import { useState } from "react";
import { useResource } from "../live.ts";
import { Button, Chip, Input, Mono } from "./ui.tsx";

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
        <Chip on={selected.length === 0} disabled={disabled} onChange={() => onChange([])}>
          All branches
        </Chip>
        {offered.map((b) => (
          <Chip key={b} on={selected.includes(b)} disabled={disabled} onChange={() => toggle(b)}>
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
          <Input value={other} onChange={(e) => setOther(e.target.value)} placeholder="Other branch" list={`branches-${projectId}`} className="w-40 font-mono sm:h-8" disabled={disabled} aria-label="Other branch" />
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
          <Button type="button" size="sm" variant="ghost" className="underline underline-offset-2" disabled={disabled} onClick={() => onChange(null)}>
            Use the recipe&rsquo;s branches
          </Button>
        </p>
      )}
    </div>
  );
}
