import { ExternalLink, Lock, UserLock } from "lucide-react";
import { useState } from "react";
import { api, type RepoGroup, type Settings } from "../api.ts";
import { PageState } from "../components/states.tsx";
import { Button, Card, CardHeader, Input, LinkButton, Log, Notice } from "../components/ui.tsx";
import { navigate, useResource } from "../live.ts";
import { agentReady } from "./Settings.tsx";

export function NewProject({ installUrl }: { installUrl: string | null }) {
  const { data } = useResource<{ groups: RepoGroup[] }>("/repos");
  const settings = useResource<Settings>("/settings").data;
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState<number | null>(null);
  const [addError, setAddError] = useState("");
  const add = async (installation: number, repo: number) => {
    setAddError("");
    setBusy(repo);
    try {
      const r = await api<{ id: number }>("/projects", { installation, repo });
      navigate(`/projects/${r.id}/setup`);
    } catch (err) {
      setAddError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <h1 className="mb-1 font-display text-display">Add project</h1>
      <p className="mb-4 text-body text-muted-foreground">Repositories where the gespann GitHub App is installed. Adding one starts its setup.</p>
      {settings && !agentReady(settings) && (
        // Adding works without a tester, but its setup waits for one: say so before the click, not after.
        <Card className="mb-4 border-info/40">
          <div className="flex flex-wrap items-center gap-3 px-4 py-3">
            <span className="min-w-0 grow basis-64 text-body">Connect a tester first. A repository you add now waits for it before its setup starts.</span>
            <Button size="sm" variant="outline" onClick={() => navigate("/settings")}>
              Connect in Settings
            </Button>
          </div>
        </Card>
      )}
      {!data && <PageState path="/repos" what="your repositories" inline />}
      {data?.groups.length === 0 ? (
        // Nothing to pick from yet: the one thing to do is install the app, so it is the only button.
        <Card className="px-4 py-8 text-center sm:px-8">
          <h2 className="text-body font-semibold">Install the GitHub App first</h2>
          <p className="mx-auto mt-1 max-w-prose text-body text-muted-foreground">
            gespann sees only the repositories you install its GitHub App on. It reads the code and pull requests there and posts each verdict as a check and a comment. Pick one repository or more on GitHub; you come back here after.
          </p>
          {installUrl ? (
            <LinkButton href={installUrl} className="mt-4">
              Install the GitHub App <ExternalLink className="size-3.5" />
            </LinkButton>
          ) : (
            <p className="mt-3 text-body">This gespann has no GitHub App yet. Ask its owner to set one up.</p>
          )}
        </Card>
      ) : (
        data && (
          <div className="mb-3 flex flex-wrap gap-2">
            <Input placeholder="Filter repositories" aria-label="Filter repositories" value={filter} onChange={(e) => setFilter(e.target.value)} className="grow basis-48 sm:max-w-xs" />
            {installUrl && (
              <LinkButton href={installUrl} variant="outline">
                Install on more repos <ExternalLink className="size-3.5" />
              </LinkButton>
            )}
          </div>
        )
      )}
      {addError && <Notice tone="bad" className="mb-3">{addError}</Notice>}
      <div className="space-y-4">
        {data?.groups.map((g) => (
          <Card key={g.installation}>
            <CardHeader title={g.account} />
            {g.repos
              .filter((r) => r.full_name.toLowerCase().includes(filter.toLowerCase()))
              .map((r) => (
                // On a phone a long label moves below the name, so the name is never clipped.
                <div key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border px-4 py-2.5 last:border-0">
                  <span className="min-w-0 flex-1 basis-40 wrap-anywhere sm:truncate">{r.full_name}</span>
                  <span className="ml-auto flex items-center gap-3">
                    {r.private && <Lock className="size-3.5 text-muted-foreground" aria-label="private" />}
                    {r.project ? (
                      <Button variant="ghost" size="sm" onClick={() => navigate(`/projects/${r.project}`)}>
                        Open
                      </Button>
                    ) : r.canAdd === false ? (
                      // A fact, not a control: readable text, not a disabled button. The person-and-lock icon keeps it apart from the private lock.
                      <span className="flex items-center gap-1.5 text-small text-muted-foreground">
                        <UserLock className="size-3.5 shrink-0" aria-hidden="true" />
                        Admin access required
                      </span>
                    ) : (
                      <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void add(g.installation, r.id)}>
                        {busy === r.id ? "Adding…" : "Add"}
                      </Button>
                    )}
                  </span>
                </div>
              ))}
          </Card>
        ))}
      </div>
    </>
  );
}

/** gespann lite has no repository list: a project appears on the first verify call of a coding agent. */
export function LiteNewProject() {
  const mcp = `${location.origin}/mcp`;
  return (
    <>
      <h1 className="mb-1 font-display text-display">Add project</h1>
      <p className="mb-4 text-body text-muted-foreground">A repository on this machine becomes a project the first time your coding agent asks gespann to verify one of its branches.</p>
      <Card>
        <CardHeader title="Connect your coding agent" description="Once per agent. Then ask it to commit its change and call the gespann tool verify." />
        <div className="space-y-2 px-4 py-4">
          <Log text={`claude mcp add --transport http gespann ${mcp}\ncodex mcp add gespann --url ${mcp}`} />
        </div>
      </Card>
    </>
  );
}
