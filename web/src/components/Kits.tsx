import { useState } from "react";
import { api, ApiError, type KitInfo, type Kits } from "../api.ts";
import { Badge, Card, CardHeader, cn, Mono } from "./ui.tsx";

type Choice = "auto" | "use" | "own";

const CHOICES: { value: Choice; label: string; title: string }[] = [
  { value: "auto", label: "Setup decides", title: "The setup uses the block when the app needs it" },
  { value: "use", label: "Use", title: "The setup always uses this block" },
  { value: "own", label: "Own setup", title: "The setup starts this service its own way, without the block" },
];

/**
 * gespann's building blocks (docs/kits.md): services a copy often needs, ready to use. Per block the
 * owner chooses whether the next setup uses it, sets the service up its own way, or decides itself.
 */
export function KitsCard({ projectId, kits, own, onChange }: { projectId: number; kits: Kits; own: boolean; onChange: () => Promise<void> }) {
  return (
    <Card id="kits" className="mb-6 scroll-mt-6">
      <CardHeader
        title="Building blocks"
        description="Services a copy often needs, ready in gespann: each starts in its own container before the copy and is removed after the run. Choose per block what the setup does; a change applies the next time the setup runs."
      />
      {kits.catalog.map((k) => (
        <KitRow key={k.name} projectId={projectId} kit={k} choice={kits.chosen[k.name] ?? "auto"} used={kits.used.find((u) => u.kit === k.name)} own={own} onChange={onChange} />
      ))}
    </Card>
  );
}

/** The options a recipe set that differ from the block's defaults, e.g. `version 15`. */
function changed(kit: KitInfo, options: Record<string, string>): string {
  return kit.options
    .filter((o) => options[o.name] !== undefined && options[o.name] !== o.default)
    .map((o) => `${o.name} ${options[o.name]}`)
    .join(", ");
}

function KitRow({ projectId, kit, choice, used, own, onChange }: { projectId: number; kit: KitInfo; choice: Choice; used: Kits["used"][number] | undefined; own: boolean; onChange: () => Promise<void> }) {
  const [shown, setShown] = useState<Choice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = shown ?? choice;
  const pending = (current === "use" && !used) || (current === "own" && !!used);
  const options = used ? changed(kit, used.options) : "";
  const provides = used?.provides ?? kit.provides;

  const pick = async (next: Choice) => {
    if (next === current) return;
    setShown(next);
    setError(null);
    try {
      await api(`/projects/${projectId}/kits`, { kit: kit.name, choice: next });
      await onChange();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setShown(null);
    }
  };

  return (
    <div className="border-b border-border px-4 py-3 last:border-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-60 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-body font-medium">{kit.about}</span>
            {used ? <Badge tone="ok">in the recipe{options ? ` · ${options}` : ""}</Badge> : <Badge>not used</Badge>}
          </div>
          <p className="mt-1 text-body text-muted-foreground">
            <Mono>{kit.name}</Mono> · sets {provides.map((v, i) => (
              <span key={v}>
                {i > 0 && ", "}
                <Mono>{v}</Mono>
              </span>
            ))}
          </p>
        </div>
        <div role="radiogroup" aria-label={`What the setup does with ${kit.about}`} className="inline-flex shrink-0 rounded-md border border-border bg-background p-0.5">
          {CHOICES.map((c) => {
            const on = current === c.value;
            return (
              <button
                key={c.value}
                type="button"
                role="radio"
                aria-checked={on}
                title={c.title}
                disabled={!own}
                onClick={() => void pick(c.value)}
                className={cn(
                  "h-7 cursor-pointer rounded-[5px] px-2.5 text-small whitespace-nowrap transition-colors disabled:cursor-default",
                  "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-info",
                  on ? "bg-accent font-medium text-foreground shadow-[inset_0_0_0_1px_var(--color-border)]" : "text-muted-foreground hover:text-foreground disabled:hover:text-muted-foreground",
                )}
              >
                {c.label}
              </button>
            );
          })}
        </div>
      </div>
      {pending && <p className="mt-2 text-small text-warn">{current === "use" ? "The recipe does not use it yet: the next setup adds it." : "The recipe still uses it: the next setup replaces it with its own setup."}</p>}
      {error && <p className="mt-2 text-body text-bad">{error}</p>}
    </div>
  );
}
