import { Check, GitBranch } from "lucide-react";
import type { Me } from "../api.ts";
import chariotRaceNight from "../assets/chariot-race-night.png";
import chariotRace from "../assets/chariot-race.png";
import { Artwork, LinkButton, Notice } from "../components/ui.tsx";
import { Lockup } from "../nav.tsx";

/** What happens after the first sign-in, in the order the user does it. */
const STEPS = [
  {
    title: "Pick your repositories",
    text: "Install the gespann GitHub App on the repositories you choose. It reads their code and pull requests and writes its check and one comment on each PR.",
  },
  {
    title: "Connect a tester",
    text: "Bring your own ChatGPT, Claude Code, GitHub Copilot, Grok or OpenRouter account. gespann prepares a copy of your app from the repository.",
  },
  {
    title: "Open a pull request",
    text: "The agent tests the change and reports on the PR, with screenshots:",
  },
];

/** A check line as GitHub shows it under a pull request, so the outcome is concrete. */
function CheckPreview() {
  return (
    <div className="mt-2.5 flex items-start gap-2.5 rounded-md border border-border bg-background px-3 py-2">
      <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-ok-soft text-ok">
        <Check className="size-3.5" aria-hidden="true" />
      </span>
      <span className="min-w-0 font-mono text-small">
        <span className="text-foreground">gespann/verify</span>
        <span className="text-muted-foreground"> PASS, 6/6 checks passed</span>
      </span>
    </div>
  );
}

function Steps() {
  return (
    <section aria-labelledby="next-title">
      <h2 id="next-title" className="text-body font-semibold">
        After you sign in
      </h2>
      <ol className="mt-4">
        {STEPS.map((s, i) => (
          <li key={s.title} className="relative grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3 pb-5 last:pb-0">
            {/* The line that joins one step to the next. */}
            {i < STEPS.length - 1 && <span className="absolute top-8 bottom-1 left-3.5 w-px -translate-x-1/2 bg-border" aria-hidden="true" />}
            <span className="flex size-7 items-center justify-center rounded-full border border-border bg-card font-mono text-small text-muted-foreground" aria-hidden="true">
              {i + 1}
            </span>
            <div className="min-w-0 pt-0.5">
              <h3 className="text-body font-medium">{s.title}</h3>
              <p className="mt-0.5 text-small text-muted-foreground">{s.text}</p>
              {i === STEPS.length - 1 && <CheckPreview />}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

/**
 * The art beside the sign-in: the landing page's dithered chariot race (gespann.app), at its own pixel size
 * so its dots stay square, and anchored to the bottom centre, on the riders, so its plain blue sky fills any
 * height above it. In dark the same pixels have night ink for paper (chariot-race-night.png).
 */
function Art() {
  return (
    <div className="relative order-first h-40 overflow-hidden bg-art sm:h-56 lg:sticky lg:top-0 lg:order-none lg:h-dvh">
      {/* In the band above the form on phones and tablets the horses show; beside it, the whole picture under its sky. */}
      {/* By night the paper of the art turns to night ink, so the brightest thing on a dark screen is not the art. */}
      <Artwork src={chariotRace} alt="" width={1440} height={880} className="pixel-art absolute -top-96 right-0 max-w-none lg:top-auto lg:right-auto lg:bottom-0 lg:left-1/2 lg:-translate-x-1/2 dark:hidden" />
      <Artwork src={chariotRaceNight} alt="" width={1440} height={880} className="pixel-art absolute -top-96 right-0 hidden max-w-none lg:top-auto lg:right-auto lg:bottom-0 lg:left-1/2 lg:-translate-x-1/2 dark:block" />
      <p className="absolute top-2 right-2 bg-art px-1.5 py-0.5 text-label text-art-ink lg:top-3 lg:right-4">After Jean-Léon Gérôme, The Chariot Race, 1876</p>
    </div>
  );
}

export function SignIn({ me }: { me: Me }) {
  const q = new URLSearchParams(location.search);
  const methods = me.signIn ?? [];
  // Back from another sign-in that is not linked to a GitHub account yet.
  const linking = methods.find((m) => m.id === q.get("link"));
  return (
    <div className="grid min-h-dvh lg:grid-cols-2">
      <title>{linking ? "Connect GitHub · gespann" : "Sign in · gespann"}</title>
      <main id="main" className="flex min-w-0 flex-col gap-10 px-4 py-8 outline-none sm:px-10 lg:px-16 lg:py-10">
        <a href="https://gespann.app" className="flex w-fit items-center" aria-label="gespann.app">
          <Lockup />
        </a>
        <div className="w-full max-w-md lg:my-auto">
          {linking ? (
            <>
              <h1 className="font-display text-display">Connect GitHub</h1>
              <p className="mt-4 text-body text-muted-foreground">You are signed in. gespann reads your repositories through GitHub, so connect your GitHub account once. After that, “{linking.label}” signs you in directly.</p>
            </>
          ) : (
            <>
              <h1 className="font-display text-display">Sign in</h1>
              <p className="mt-4 text-body text-muted-foreground">
                Acceptance tests for every pull request: gespann starts a production-near copy of your app and an agent clicks through the change like a tester. The verdict lands on the PR and goes back to the coding agent that wrote it.
              </p>
            </>
          )}
          <div className="mt-6">
            {q.has("closed") && (
              <Notice tone="warn" className="mb-4">
                This instance only lets invited GitHub accounts in, and yours is not on its list. Ask the person who runs it to add you.
              </Notice>
            )}
            {linking && q.get("account") && (
              <Notice tone="warn" className="mb-4">
                Reconnect as @{q.get("account")}. If you lost access, contact your instance operator for account or billing help.
              </Notice>
            )}
            {q.has("signin") && (
              <Notice tone="warn" className="mb-4">
                {q.get("signin") === "github-unavailable"
                  ? "GitHub access could not be checked. Try again later or contact your instance operator for billing help."
                  : "That sign-in did not work. Please try again."}
              </Notice>
            )}
            {me.githubReady ? (
              <div className="flex flex-col items-stretch gap-2 sm:items-start">
                <LinkButton href={linking ? "/auth/github?link=1" : "/auth/github"}>
                  <GitBranch className="size-4" aria-hidden="true" />
                  {linking ? "Connect GitHub" : "Continue with GitHub"}
                </LinkButton>
                {!linking &&
                  methods.map((m) => (
                    <LinkButton key={m.id} href={`/auth/with/${m.id}`} variant="outline" className="h-auto min-h-11 whitespace-normal py-2 text-center sm:min-h-9">
                      {m.label}
                    </LinkButton>
                  ))}
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-body text-warn">This instance has no GitHub App yet, so nobody can sign in.</p>
                <LinkButton href="/setup" variant="outline">
                  Set up this instance
                </LinkButton>
              </div>
            )}
          </div>
          <div className="mt-10 border-t border-border pt-8">
            <Steps />
          </div>
        </div>
        <p className="text-small text-muted-foreground">
          More about gespann at{" "}
          <a href="https://gespann.app" className="text-foreground underline underline-offset-4 hover:text-info">
            gespann.app
          </a>
        </p>
      </main>
      <Art />
    </div>
  );
}
