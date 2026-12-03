import { Check } from "lucide-react";
import type { Me } from "../api.ts";
import { Standalone } from "../components/states.tsx";
import { LinkButton } from "../components/ui.tsx";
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
      <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-ok/15 text-ok">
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

export function SignIn({ me }: { me: Me }) {
  const q = new URLSearchParams(location.search);
  const methods = me.signIn ?? [];
  // Back from another sign-in that is not linked to a GitHub account yet.
  const linking = methods.find((m) => m.id === q.get("link"));
  return (
    <Standalone>
      <title>{linking ? "Connect GitHub · gespann" : "Sign in · gespann"}</title>
      <div className="grid w-full max-w-md gap-10 lg:max-w-4xl lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)] lg:items-center lg:gap-16">
        <div className="rounded-lg border border-border bg-card p-6">
          <div className="mb-6 flex items-center">
            <Lockup />
          </div>
          {linking ? (
            <>
              <h1 className="text-title font-semibold">Connect your GitHub account</h1>
              <p className="mt-2 text-body text-muted-foreground">You are signed in. gespann reads your repositories through GitHub, so connect your GitHub account once. After that, “{linking.label}” signs you in directly.</p>
            </>
          ) : (
            <>
              <h1 className="text-title font-semibold">Acceptance tests for every pull request</h1>
              <p className="mt-2 text-body text-muted-foreground">
                For every pull request, gespann starts a production-near copy of your app and an agent clicks through the change like a tester. The verdict lands on the PR and goes back to the coding agent that wrote it.
              </p>
            </>
          )}
          <div className="mt-6">
            {q.has("closed") && (
              <p role="alert" className="mb-4 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-small text-warn">
                This instance only lets invited GitHub accounts in, and yours is not on its list. Ask the person who runs it to add you.
              </p>
            )}
            {linking && q.get("account") && (
              <p role="alert" className="mb-4 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-small text-warn">
                Reconnect as @{q.get("account")}. If you lost access, contact your instance operator for account or billing help.
              </p>
            )}
            {q.has("signin") && (
              <p role="alert" className="mb-4 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-small text-warn">
                {q.get("signin") === "github-unavailable"
                  ? "GitHub access could not be checked. Try again later or contact your instance operator for billing help."
                  : "That sign-in did not work. Please try again."}
              </p>
            )}
            {me.githubReady ? (
              <div className="flex flex-col gap-2">
                <LinkButton href={linking ? "/auth/github?link=1" : "/auth/github"} className="w-full">
                  {linking ? "Connect GitHub" : "Continue with GitHub"}
                </LinkButton>
                {!linking &&
                  methods.map((m) => (
                    <LinkButton key={m.id} href={`/auth/with/${m.id}`} variant="outline" className="h-auto min-h-11 w-full whitespace-normal py-2 text-center sm:min-h-9">
                      {m.label}
                    </LinkButton>
                  ))}
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-body text-warn">This instance has no GitHub App yet, so nobody can sign in.</p>
                <LinkButton href="/setup" variant="outline" className="w-full">
                  Set up this instance
                </LinkButton>
              </div>
            )}
          </div>
        </div>
        <div className="px-1 lg:px-0">
          <Steps />
          <p className="mt-8 text-small text-muted-foreground">
            More about gespann at{" "}
            <a href="https://gespann.app" className="text-foreground underline underline-offset-4 hover:text-info">
              gespann.app
            </a>
          </p>
        </div>
      </div>
    </Standalone>
  );
}
