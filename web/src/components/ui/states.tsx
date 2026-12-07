import { CircleCheck, CloudOff, FileQuestion, Info, LockKeyhole, LogIn, OctagonAlert, RefreshCw, ServerCrash, TriangleAlert } from "lucide-react";
import { type ReactNode, useState } from "react";
import { cn } from "../../cn.ts";
import { Button, buttonClass } from "./button.tsx";
import { Card } from "./card.tsx";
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

let support: string | null = null;
/**
 * The instance's help address (from /me), shown under failures nobody but the instance can fix; null for none.
 * The app sets it while rendering, before any page below it renders, so a plain value is enough.
 */
export function setSupport(email: string | null | undefined): void {
  support = email ?? null;
}

/** Why a request failed, from its HTTP status (0: the server was not reached; null or undefined: not known). */
export type Failure = "offline" | "server" | "missing" | "signedOut" | "denied" | "other";

export function failureOf(status: number | null | undefined): Failure {
  if (status === 0) return "offline";
  if (status === 401) return "signedOut";
  if (status === 403) return "denied";
  if (status === 404) return "missing";
  if (typeof status === "number" && status >= 500) return "server";
  return "other";
}

/** Trying again cannot help when the thing is gone, the account may not see it, or nobody is signed in. */
export const canRetry = (f: Failure) => f !== "missing" && f !== "denied" && f !== "signedOut";

const FAILURE_ICON: Record<Failure, typeof CloudOff> = { offline: CloudOff, server: ServerCrash, missing: FileQuestion, signedOut: LogIn, denied: LockKeyhole, other: TriangleAlert };

const upper = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * The heading and sentence for a failure. `what` is a noun phrase with its article ("the run", "your settings"),
 * so plurals read right: "The projects did not load". A missing or forbidden thing gets a heading that names no
 * thing, so it never confirms what exists.
 */
export function failureText(f: Failure, what = "this"): { title: string; body: string } {
  switch (f) {
    case "offline":
      return { title: "gespann is not reachable", body: "Your browser could not reach the server. Check your connection; this loads by itself as soon as gespann answers again." };
    case "server":
      return { title: `${upper(what)} did not load`, body: "The server answered with an error. gespann tries again by itself; if it keeps failing, the instance may be restarting or down." };
    case "missing":
      return { title: "Nothing at this address", body: "It may have been deleted, or the link is incomplete. Your projects list has everything you can open." };
    case "signedOut":
      return { title: "You are signed out", body: "Your session ended, or you signed out in another tab. Sign in again to carry on where you were." };
    case "denied":
      return { title: "Your account cannot open this", body: "gespann refused the request for this account. Ask whoever runs this gespann for access." };
    default:
      return { title: `${upper(what)} did not load`, body: "The server refused the request. Try again; if it keeps happening, the message below says why." };
  }
}

/**
 * Loading failed, said plainly by what went wrong, with the next step: Try again (offline, server error), Sign in
 * again (401), or the way back the caller passes in `back` (404, 403). The server's message stays small underneath
 * for whoever reports it. A gespann-side failure is amber, never red: red means the pull request is broken.
 * `page` takes the place of a whole page (an h1 in a card); the default sits inside a page that has its heading.
 */
export function ErrorState({
  status,
  detail,
  what,
  title,
  onRetry,
  back,
  page,
  className,
}: {
  /** The HTTP status of the failed answer; 0 when the server was not reached. */
  status?: number | null;
  /** The server's own message. */
  detail?: string | null;
  /** What did not load, with its article: "the run", "your mail settings". */
  what?: string;
  /** Replaces the heading made from `status` and `what`. */
  title?: ReactNode;
  /** Shows Try again; a returned promise keeps the button busy until it settles. */
  onRetry?: () => unknown;
  /** The way on when trying again cannot help, e.g. a link to the projects. It gets the class to look like a button. */
  back?: (className: string) => ReactNode;
  page?: boolean;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const help = support;
  const failure = failureOf(status);
  const Icon = FAILURE_ICON[failure];
  const said = failureText(failure, what);
  const quiet = failure === "missing" || failure === "denied" || failure === "signedOut";
  const Heading = page ? "h1" : "h2";
  const size = page ? "md" : "sm";
  const retry =
    onRetry && canRetry(failure) ? (
      <Button
        variant={page ? "default" : "outline"}
        size={size}
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void Promise.resolve(onRetry()).finally(() => setBusy(false));
        }}
      >
        <RefreshCw className={cn("size-3.5", busy && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
        {busy ? "Trying again…" : "Try again"}
      </Button>
    ) : null;
  // A reload asks the server who is signed in; with nobody, the app shows its sign-in page at this same address.
  const signIn =
    failure === "signedOut" ? (
      <Button size={size} onClick={() => location.reload()}>
        Sign in again
      </Button>
    ) : null;
  const primary = !retry && !signIn;
  const way = back && failure !== "signedOut" ? back(buttonClass({ variant: primary ? "default" : "outline", size })) : null;
  // Offline, the browser's words ("Failed to fetch") add nothing; nor does a 404's "run not found" to its heading.
  const small = failure === "offline" || failure === "missing" || failure === "signedOut" ? null : status ? `Status ${status}${detail ? `: ${detail}` : ""}` : detail;
  const content = (
    <div className={cn("flex gap-x-4 gap-y-3", page ? "flex-col sm:flex-row sm:items-start" : "items-start")}>
      <span className={cn("flex shrink-0 items-center justify-center rounded-md border", page ? "size-10" : "size-8", quiet ? "border-border bg-muted text-muted-foreground" : "border-warn/30 bg-warn/10 text-warn")}>
        <Icon className={page ? "size-5" : "size-4"} aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <Heading className={cn("font-semibold", page ? "text-title" : "text-body")}>{title ?? said.title}</Heading>
        <p className="mt-1 max-w-prose text-body text-muted-foreground">{said.body}</p>
        {(retry || signIn || way) && (
          <div className={cn("flex flex-wrap gap-2", page ? "mt-5" : "mt-3")}>
            {retry}
            {signIn}
            {way}
          </div>
        )}
        {small && <p className="mt-4 font-mono text-small break-words text-muted-foreground">{small}</p>}
        {help && (failure === "server" || failure === "other") && (
          <p className="mt-3 text-small text-muted-foreground">
            Still stuck? Write to{" "}
            <a href={`mailto:${help}`} className="text-foreground underline underline-offset-4">
              {help}
            </a>
            .
          </p>
        )}
      </div>
    </div>
  );
  return (
    <div role="alert" className={className}>
      {page ? <Card className="max-w-2xl p-5 sm:p-6">{content}</Card> : <div className="rounded-lg border border-border bg-card p-4">{content}</div>}
    </div>
  );
}

const bar = "rounded bg-muted-foreground/15 animate-pulse motion-reduce:animate-none";

/**
 * Placeholder while a page or block loads. It stays invisible for the first 300 ms, so a fast answer never
 * flashes. `lines` roughly matches the content that comes; `page` is the shape of a whole page instead: a
 * heading and a card of rows.
 */
export function Loading({ lines = 3, label = "Loading", page, className }: { lines?: number; label?: string; page?: boolean; className?: string }) {
  if (page)
    return (
      <div role="status" aria-label={label} className={cn("ui-appear-late", className)}>
        <div className="mb-6 space-y-2.5">
          <div className={cn(bar, "h-7 w-56 max-w-full")} />
          <div className={cn(bar, "h-4 w-80 max-w-full")} />
        </div>
        <Card className="space-y-4 p-4">
          {["w-3/5", "w-4/5", "w-2/5", "w-3/4", "w-1/2"].map((w) => (
            <div key={w} className="flex items-center gap-3">
              <div className={cn(bar, "size-4 shrink-0 rounded-full")} />
              <div className={cn(bar, "h-4", w)} />
            </div>
          ))}
        </Card>
      </div>
    );
  return (
    <div role="status" aria-label={label} className={cn("ui-appear-late space-y-3", className)}>
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className={cn("h-4", bar, i === 0 ? "w-2/5" : i % 2 ? "w-full" : "w-4/5")} />
      ))}
    </div>
  );
}
