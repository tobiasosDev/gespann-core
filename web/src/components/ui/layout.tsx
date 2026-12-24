import type { ReactNode } from "react";
import { cn } from "../../cn.ts";

/**
 * The top of every page: the title (the page's only h1), a line of context under it, and the
 * page's actions. Actions sit right of the title and wrap under it on narrow screens.
 */
export function PageHeader({ title, meta, actions, back, className }: { title: ReactNode; meta?: ReactNode; actions?: ReactNode; back?: ReactNode; className?: string }) {
  return (
    <header className={cn("mb-6 space-y-2", className)}>
      {back && <div className="text-small text-muted-foreground">{back}</div>}
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-72">
          <h1 className="font-display text-display break-words">{title}</h1>
          {meta && <div className="mt-1 text-body text-muted-foreground">{meta}</div>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </header>
  );
}

/**
 * What a page is about, in a sentence a person reads first: larger than any other text in Archivo, one line of
 * context under it, and where it comes from in small. For the user's own thing (a run's change), under the h1.
 */
export function Headline({ title, lead, source }: { title: ReactNode; lead?: ReactNode; source?: ReactNode }) {
  return (
    <div className="min-w-0">
      <h2 className="max-w-[60rem] text-title font-semibold tracking-tight text-balance break-words sm:text-display">{title}</h2>
      {lead && <p className="mt-2 max-w-[72ch] text-body break-words">{lead}</p>}
      {source && <p className="mt-2 text-small break-words text-muted-foreground">{source}</p>}
    </div>
  );
}

/**
 * A titled part of a page. `level` 2 for the parts of a page, 3 for the parts of a part. The
 * description says what the part is for in one sentence; `action` sits on the right of the title.
 */
/**
 * A side column that stays in view while the page beside it scrolls (Settings' section list). Use it as the grid
 * item itself: a sticky element only moves inside its parent, so a wrapper as tall as it leaves it no room. Below
 * `lg` the phone header (h-14) sits on top. Taller than the window, it scrolls on its own instead of losing its
 * top or bottom; focus rings sit inside so that scroll box does not cut them. Sticks from `md` up.
 */
export function StickyAside({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn("focus-inset md:sticky md:top-20 md:max-h-[calc(100dvh-6rem)] md:overflow-y-auto md:overscroll-contain lg:top-6 lg:max-h-[calc(100dvh-3rem)]", className)}>{children}</div>;
}

export function Section({ title, description, action, level = 2, className, children }: { title: ReactNode; description?: ReactNode; action?: ReactNode; level?: 2 | 3; className?: string; children?: ReactNode }) {
  const H = level === 2 ? "h2" : "h3";
  return (
    <section className={cn("min-w-0", className)}>
      <div className={cn("flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1", children !== undefined && (level === 2 ? "mb-3" : "mb-2.5"))}>
        <H className={cn("font-semibold", level === 2 ? "text-title" : "text-body")}>{title}</H>
        {action}
      </div>
      {description && <p className={cn("text-body text-muted-foreground", level === 2 ? "-mt-1.5 mb-4" : "-mt-1 mb-3")}>{description}</p>}
      {children}
    </section>
  );
}

/**
 * The row above a list: filters and search on the left, actions on the right. On a phone the
 * parts wrap; a field with `className="flex-1"` takes the free width.
 */
export function Toolbar({ children, actions, className, label }: { children?: ReactNode; actions?: ReactNode; className?: string; label?: string }) {
  return (
    <div role={label ? "toolbar" : undefined} aria-label={label} className={cn("flex flex-wrap items-center gap-2", className)}>
      {children}
      {actions && <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** A bordered list whose rows are separated by lines. Focus rings sit inside it, where its rounded clip leaves them visible. */
export function List({ className, children, label }: { className?: string; children: ReactNode; label?: string }) {
  return (
    <ul aria-label={label} className={cn("divide-y divide-border overflow-hidden rounded-lg border border-border bg-card focus-inset", className)}>
      {children}
    </ul>
  );
}

/**
 * One row of a List: what it is on the left, its state on the right. A short `end` (a badge) stays
 * beside the text at every width; set `stack` when `end` holds buttons, so they move under the text on phones.
 */
export function ListRow({ children, end, below, stack, className }: { children: ReactNode; end?: ReactNode; below?: ReactNode; stack?: boolean; className?: string }) {
  return (
    <li className={cn("flex min-w-0 gap-x-4 gap-y-2 px-4 py-3", stack ? "flex-col sm:flex-row sm:items-center" : "items-start", className)}>
      <div className="min-w-0 flex-1">{children}</div>
      {end && <div className={cn("flex shrink-0 flex-wrap items-center gap-2", !stack && "max-w-[50%] justify-end")}>{end}</div>}
      {below && <div className="basis-full">{below}</div>}
    </li>
  );
}
