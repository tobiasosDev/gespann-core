import { type ReactNode, useState } from "react";
import { retryFailed, type Stale, useResource, useStale, useTick } from "../live.ts";
import { Link } from "../nav.tsx";
import { Button, ErrorState, failureOf, Loading } from "./ui.tsx";

/**
 * The app-level compositions of the state primitives (ui/states.tsx): they read the live store and know the
 * app's addresses. A page adopts them in one line: `if (!data) return <PageState path={path} what="the run" />`.
 */

/** The way back from a failure that trying again cannot fix. */
const toProjects = (className: string) => (
  <Link to="/projects" className={className}>
    Go to projects
  </Link>
);

/**
 * What a page or block shows while its data is not there: a placeholder while it loads, an error with the next step
 * when it failed (Try again, Sign in again, or Go to projects on a 404). Reads the same request as the page (`path`),
 * so it costs nothing extra. `what` names it with its article: "the run", "your settings". `inline` sits inside a
 * page that already has its heading.
 */
export function PageState({ path, what, inline, home = !inline }: { path: string; what: string; inline?: boolean; home?: boolean }) {
  const { error, status, reload } = useResource<unknown>(path);
  if (error === null) return inline ? <Loading label={`Loading ${what}`} className="p-4" /> : <Loading page label={`Loading ${what}`} />;
  return <ErrorState page={!inline} status={status} detail={error} what={what} onRetry={reload} back={home || failureOf(status) === "missing" ? toProjects : undefined} />;
}

/** A page for an address the app does not know, or a thing the server said is gone. */
export function NotFound() {
  return <ErrorState page status={404} back={toProjects} />;
}

function since(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return "a few seconds ago";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function StaleText({ stale }: { stale: Stale }) {
  useTick(true);
  const when = `${clock(stale.since)}, ${since(stale.since)}`;
  return stale.offline ? (
    <>
      <span className="font-medium text-foreground">You are offline.</span> Showing what loaded at {when}; it updates when you are back online.
    </>
  ) : (
    <>
      <span className="font-medium text-foreground">Live updates paused.</span> The server did not answer; showing what loaded at {when}. gespann keeps trying.
    </>
  );
}

/** One line at the top of the page while what it shows could not be refreshed. */
export function StaleBanner() {
  const stale = useStale();
  const [busy, setBusy] = useState(false);
  if (!stale) return null;
  return (
    <div role="status" className="sticky top-12 z-10 -mx-4 mb-4 border-y border-warn/30 bg-background px-4 py-2 md:top-0 md:mx-0 md:rounded-md md:border">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-transparent">
        <span className="size-2 shrink-0 rounded-full bg-warn" aria-hidden="true" />
        <p className="min-w-0 flex-1 text-small text-muted-foreground">
          <StaleText stale={stale} />
        </p>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void retryFailed().finally(() => setBusy(false));
          }}
        >
          {busy ? "Trying…" : "Try now"}
        </Button>
      </div>
    </div>
  );
}

/** A screen of its own (no sidebar yet): before the app knows who is signed in, or when it could not ask. */
export function Standalone({ children }: { children: ReactNode }) {
  return (
    <main id="main" tabIndex={-1} className="grid min-h-screen place-items-center px-4 py-10 outline-none">
      {children}
    </main>
  );
}
