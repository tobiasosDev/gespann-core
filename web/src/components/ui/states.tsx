import { CircleCheck, Info, OctagonAlert, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../cn.ts";
import { Button } from "./button.tsx";
import "./ui.css";

const NOTICE = {
  ok: { icon: CircleCheck, cls: "text-ok" },
  warn: { icon: TriangleAlert, cls: "text-warn" },
  bad: { icon: OctagonAlert, cls: "text-bad" },
  info: { icon: Info, cls: "text-info" },
} as const;

/**
 * One sentence about what just happened or what stands in the way, inline where it matters:
 * "Address confirmed.", "Saving failed: …". Replaces `<p className="text-bad">{error}</p>`.
 * `bad` and `warn` are announced to screen readers.
 */
export function Notice({ tone, children, action, className }: { tone: keyof typeof NOTICE; children: ReactNode; action?: ReactNode; className?: string }) {
  const { icon: Icon, cls } = NOTICE[tone];
  return (
    <div role={tone === "bad" || tone === "warn" ? "alert" : "status"} className={cn("flex min-w-0 items-start gap-2 text-body", className)}>
      <Icon className={cn("mt-1 size-4 shrink-0", cls)} aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
        <span className={cn("min-w-0", tone === "bad" ? "text-bad" : "text-foreground")}>{children}</span>
        {action}
      </div>
    </div>
  );
}

/**
 * Nothing here yet, and what to do about it: a title, one sentence, and the one action that fills
 * the space. An empty screen always leads somewhere.
 */
export function EmptyState({ title, children, action, icon, className }: { title: ReactNode; children?: ReactNode; action?: ReactNode; icon?: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-col items-center px-4 py-10 text-center", className)}>
      {icon && <div className="mb-3 text-muted-foreground">{icon}</div>}
      <p className="text-body font-semibold">{title}</p>
      {children && <p className="mt-1 max-w-prose text-body text-muted-foreground">{children}</p>}
      {action && <div className="mt-4 flex flex-wrap justify-center gap-2">{action}</div>}
    </div>
  );
}

/**
 * Loading or saving failed: what happened in a plain sentence, a Retry button, and the server's
 * own message small underneath for whoever reports it.
 */
export function ErrorState({ title = "This did not load.", detail, onRetry, className }: { title?: ReactNode; detail?: string | null; onRetry?: () => void; className?: string }) {
  const offline = detail === "Failed to fetch" || detail === "Load failed" || detail === "NetworkError when attempting to fetch resource.";
  return (
    <div role="alert" className={cn("rounded-lg border border-border bg-card px-4 py-6", className)}>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-3">
        <OctagonAlert className="mt-0.5 size-5 shrink-0 text-bad" aria-hidden="true" />
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-body font-semibold">{title}</p>
          <p className="mt-0.5 text-body text-muted-foreground">{offline ? "gespann cannot be reached. Check your connection, then try again." : "Try again. If it keeps failing, the message below helps whoever runs this instance."}</p>
          {detail && !offline && <p className="mt-2 font-mono text-small break-words text-muted-foreground">{detail}</p>}
        </div>
        {onRetry && (
          <Button variant="outline" size="sm" onClick={onRetry}>
            Try again
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * Placeholder lines while a page or block loads. It stays invisible for the first 300 ms, so a
 * fast answer never flashes; `lines` roughly matches the content that comes.
 */
export function Loading({ lines = 3, label = "Loading", className }: { lines?: number; label?: string; className?: string }) {
  return (
    <div role="status" aria-label={label} className={cn("ui-appear-late space-y-3", className)}>
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className={cn("h-4 animate-pulse rounded bg-muted-foreground/15 motion-reduce:animate-none", i === 0 ? "w-2/5" : i % 2 ? "w-full" : "w-4/5")} />
      ))}
    </div>
  );
}
