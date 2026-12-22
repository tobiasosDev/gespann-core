import { ExternalLink, Lock, UserLock } from "lucide-react";
import { useState } from "react";
import { api, type RepoGroup, type Settings } from "../api.ts";
import { PageState } from "../components/states.tsx";
import { Button, Card, CardHeader, cn, EmptyState, Input, LinkButton, List, ListRow, Log, Notice, PageHeader, RadioList, Section, Toolbar } from "../components/ui.tsx";
import { navigate, useResource } from "../live.ts";
import { agentReady } from "./Settings.tsx";

type Platform = "linux" | "macos";
const PLATFORMS: { value: Platform; label: string; description: string }[] = [
  { value: "linux", label: "Web app", description: "Runs on Linux. The tester clicks through it in Chrome." },
  { value: "macos", label: "iOS app", description: "Runs on a Mac. The tester taps through it in the iOS Simulator." },
];

export function NewProject({ installUrl }: { installUrl: string | null }) {
  const { data } = useResource<{ groups: RepoGroup[]; macos_available: boolean }>("/repos");
  const settings = useResource<Settings>("/settings").data;
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState<number | null>(null);
  const [addError, setAddError] = useState("");
  // The repository whose platform is being asked, and the answer. Adding starts the setup at once, on the
  // platform's own machines, so the question comes before it. Without Macs there is nothing to ask.
  const [asking, setAsking] = useState<number | null>(null);
  const [platform, setPlatform] = useState<Platform | null>(null);
  const ask = (repo: number | null) => {
    setAddError("");
    setPlatform(null);
    setAsking(repo);
  };
  const add = async (installation: number, repo: number, platform: Platform) => {
    setAddError("");
    setBusy(repo);
    try {
      const r = await api<{ id: number }>("/projects", { installation, repo, platform });
      navigate(`/projects/${r.id}/setup`);
    } catch (err) {
      setAddError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const needle = filter.trim().toLowerCase();
  const groups = (data?.groups ?? []).map((g) => ({ ...g, repos: g.repos.filter((r) => r.full_name.toLowerCase().includes(needle)) }));
  const matches = groups.some((g) => g.repos.length > 0);
  return (
    <>
      <PageHeader title="Add project" meta="Repositories where the gespann GitHub App is installed. Adding one starts its setup." />
      {settings && !agentReady(settings) && (
        // Adding works without a tester, but its setup waits for one: say so before the click, not after.
        <Card className="mb-4 border-info/40 px-4 py-3">
          <Notice
            tone="info"
            action={
              <Button size="sm" variant="outline" onClick={() => navigate("/settings")}>
                Connect in Settings
              </Button>
            }
          >
            Connect a tester first. A repository you add now waits for it before its setup starts.
          </Notice>
        </Card>
      )}
      {!data && <PageState path="/repos" what="your repositories" inline />}
      {data?.groups.length === 0 ? (
        // Nothing to pick from yet: the one thing to do is install the app, so it is the only button.
        <Card>
          <EmptyState
            title="Install the GitHub App first"
            action={
              installUrl ? (
                <LinkButton href={installUrl}>
                  Install the GitHub App <ExternalLink className="size-3.5" />
                </LinkButton>
              ) : undefined
            }
          >
            gespann sees only the repositories you install its GitHub App on. It reads the code and pull requests there and posts each verdict as a check and a comment. Pick one repository or more on GitHub; you come back here after.
            {!installUrl && <span className="mt-3 block text-foreground">This gespann has no GitHub App yet. Ask its owner to set one up.</span>}
          </EmptyState>
        </Card>
      ) : (
        data && (
          <Toolbar
            className="mb-4"
            actions={
              installUrl && (
                <LinkButton href={installUrl} variant="outline">
                  Install on more repos <ExternalLink className="size-3.5" />
                </LinkButton>
              )
            }
          >
            <Input type="search" placeholder="Filter repositories" aria-label="Filter repositories" value={filter} onChange={(e) => setFilter(e.target.value)} className="grow basis-48 sm:max-w-xs" />
          </Toolbar>
        )
      )}
      {addError && asking === null && (
        <Notice tone="bad" className="mb-3">
          {addError}
        </Notice>
      )}
      {data && data.groups.length > 0 && !matches && (
        <Card>
          <EmptyState
            title={`No repository matches “${filter.trim()}”`}
            action={
              <Button variant="outline" onClick={() => setFilter("")}>
                Show all repositories
              </Button>
            }
          />
        </Card>
      )}
      <div className="space-y-6">
        {groups
          .filter((g) => g.repos.length > 0)
          .map((g) => (
            <Section key={g.installation} title={g.account}>
              <List label={`Repositories of ${g.account}`}>
                {g.repos.map((r) => (
                  // On a phone a long label moves below the name, so the name is never clipped.
                  <ListRow
                    key={r.id}
                    className={cn("flex-wrap items-center py-2.5", asking === r.id && "bg-muted/45")}
                    below={
                      asking === r.id && (
                        <div className="space-y-3 pt-1 pb-2">
                          <p>What does this repository build?</p>
                          <RadioList<Platform> tiles label={`What ${r.full_name} builds`} options={PLATFORMS} value={platform} onChange={setPlatform} disabled={busy !== null} />
                          {addError && <Notice tone="bad">{addError}</Notice>}
                          <Button size="sm" disabled={platform === null || busy !== null} onClick={() => platform && void add(g.installation, r.id, platform)}>
                            {busy === r.id ? "Adding…" : "Add and start setup"}
                          </Button>
                        </div>
                      )
                    }
                    end={
                      <>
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
                          // One button for both, so keyboard focus stays on it when the question opens or closes.
                          <Button variant="outline" size="sm" aria-expanded={data?.macos_available ? asking === r.id : undefined} disabled={busy !== null} onClick={() => (!data?.macos_available ? void add(g.installation, r.id, "linux") : ask(asking === r.id ? null : r.id))}>
                            {asking === r.id ? "Cancel" : busy === r.id ? "Adding…" : "Add"}
                          </Button>
                        )}
                      </>
                    }
                  >
                    <span className="block wrap-anywhere">{r.full_name}</span>
                  </ListRow>
                ))}
              </List>
            </Section>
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
      <PageHeader title="Add project" meta="A repository on this machine becomes a project the first time your coding agent asks gespann to verify one of its branches." />
      <Card>
        <CardHeader title="Connect your coding agent" description="Once per agent. Then ask it to commit its change and call the gespann tool verify." />
        <div className="space-y-2 px-4 py-4">
          <Log text={`claude mcp add --transport http gespann ${mcp}\ncodex mcp add gespann --url ${mcp}`} />
        </div>
      </Card>
    </>
  );
}
