import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { cn, Fold, Section } from "./ui.tsx";

/**
 * One area of the Settings page: the only one on screen, picked in the list beside it. The lead says in
 * one sentence what the area is for; `more` holds the longer explanation, folded away until asked for.
 */
export function SettingsPane({ title, lead, more, moreTitle = "How it works", action, children }: { title: ReactNode; lead?: ReactNode; more?: ReactNode; moreTitle?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="min-w-0">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b border-border pb-4">
        <div className="min-w-0 flex-1 basis-64">
          <h2 className="text-title font-semibold">{title}</h2>
          {lead && <p className="mt-1 text-body text-muted-foreground">{lead}</p>}
        </div>
        {action}
      </div>
      <div className="mt-6 space-y-8">
        {more && (
          <Fold title={moreTitle}>
            <div className="space-y-2 px-4 py-3 text-body text-muted-foreground">{more}</div>
          </Fold>
        )}
        {children}
      </div>
    </section>
  );
}

/** A titled part of a section, e.g. the account or the model. `aside` is a short note on the right of the title. */
export function Block({ title, aside, children }: { title: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <Section level={3} title={title} action={aside ? <span className="text-small text-muted-foreground">{aside}</span> : undefined}>
      {children}
    </Section>
  );
}

/** A bordered list; its rows are separated by lines. Focus rings sit inside it, where its rounded clip leaves them visible. */
export function Rows({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn("divide-y divide-border overflow-hidden rounded-lg border border-border bg-card focus-inset", className)}>{children}</div>;
}

/** The tick in front of a connected account. */
export function Connected() {
  return (
    <span className="grid size-5 shrink-0 place-items-center rounded-full bg-ok-soft" aria-hidden="true">
      <Check className="size-3.5 text-ok" />
    </span>
  );
}
