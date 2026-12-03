import type { ReactNode } from "react";
import { cn } from "../../cn.ts";

/** Code, file names, branch names, ids: what the user might copy. Not for labels or numbers. */
export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <code className={cn("font-mono text-small", className)}>{children}</code>;
}

/** Raw output a user may need to read or copy: a log, a stack trace. Scrolls inside itself. */
export function Log({ text, className }: { text: string; className?: string }) {
  return <pre className={cn("max-h-80 overflow-auto rounded-md border border-border bg-background p-3 font-mono text-small leading-relaxed whitespace-pre-wrap break-words text-muted-foreground", className)}>{text}</pre>;
}

/** Legacy: a quiet line in an empty list. New code uses EmptyState, which also says what to do. */
export function Empty({ children }: { children: ReactNode }) {
  return <div className="px-4 py-10 text-center text-body text-muted-foreground">{children}</div>;
}
