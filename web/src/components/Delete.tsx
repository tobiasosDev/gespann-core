import { useState, type ReactNode } from "react";
import { api } from "../api.ts";
import { navigate, useResource } from "../live.ts";
import { SettingsPane } from "./settings.tsx";
import { PageState } from "./states.tsx";
import { Button, Card, CardHeader, Dialog, Field, Input, List, ListRow, Mono, Notice } from "./ui.tsx";

/** What a deletion removes and what it leaves, as two short lists. */
function Consequences({ removed, kept }: { removed: ReactNode[]; kept: ReactNode[] }) {
  return (
    <div className="space-y-3 text-body">
      <div>
        <p className="font-medium">Removed for good</p>
        <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">
          {removed.map((r, i) => <li key={i}>{r}</li>)}
        </ul>
      </div>
      <div>
        <p className="font-medium">Stays</p>
        <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">
          {kept.map((k, i) => <li key={i}>{k}</li>)}
        </ul>
      </div>
    </div>
  );
}

/**
 * An irreversible deletion: the person types `word` (a repository name, their login) before the danger button works.
 * The server checks the same word.
 */
function ConfirmDelete({ title, word, what, action, children, onDelete, onClose }: { title: string; word: string; what: string; action: string; children: ReactNode; onDelete: () => Promise<void>; onClose: () => void }) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const matches = typed.trim() === word;
  return (
    <Dialog
      title={title}
      description="This cannot be undone."
      onClose={() => !busy && onClose()}
      required={busy}
      actions={
        <>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={!matches || busy}
            onClick={() => {
              setBusy(true);
              setFailed(null);
              onDelete().catch((err: Error) => {
                setFailed(err.message);
                setBusy(false);
              });
            }}
          >
            {busy ? "Deleting…" : action}
          </Button>
        </>
      }
    >
      {children}
      <Field label={<>Type <Mono>{word}</Mono> to confirm</>} hint={`This deletes ${what}.`}>
        <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} disabled={busy} />
      </Field>
      {failed && <Notice tone="bad">{failed}</Notice>}
    </Dialog>
  );
}

const projectRemoved = (local: boolean) => [
  local ? "Every verified branch with its runs and verdicts" : "Every test run and verdict of its pull requests",
  "Screenshots and recordings",
  "The setup, the recipe, stored keys and tester sign-ins",
  "Release notes, alerts and weekly report data",
];

const projectKept = (local: boolean) => local
  ? ["The repository on this machine. gespann never changes it."]
  : [
    "The repository and the GitHub App installation. Remove the app on GitHub if gespann should not read the repository any more.",
    "Checks and comments gespann already posted on pull requests. A test that is still running ends as Cancelled.",
    "Branch protection rules. If gespann/verify is a required check, remove it there.",
  ];

/** The last part of Project → Setup: delete the project, for those who may administer it. */
export function DeleteProject({ id, repo, local, onDeleted }: { id: number; repo: string; local: boolean; onDeleted?: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  return (
    <Card className="mt-6 border-bad/40">
      <CardHeader
        title="Delete project"
        description={`Stops testing ${local ? "this repository" : "its pull requests"} and removes its runs, setup and keys from gespann for good.`}
        action={
          <Button variant="danger" size="sm" onClick={() => setOpen(true)}>
            Delete project
          </Button>
        }
        className="border-b-0"
      />
      {open && (
        <ConfirmDelete
          title={`Delete ${repo}?`}
          word={repo}
          what="the project and everything gespann stored for it"
          action="Delete project"
          onClose={() => setOpen(false)}
          onDelete={async () => {
            await api(`/projects/${id}/delete`, { confirm: repo });
            setOpen(false);
            navigate("/projects");
            await onDeleted?.();
          }}
        >
          <Consequences removed={projectRemoved(local)} kept={projectKept(local)} />
        </ConfirmDelete>
      )}
    </Card>
  );
}

export interface Account {
  login: string;
  projects: { id: number; repo: string }[];
  /** False on a local instance: it has one account, and deleting its data folder removes everything. */
  canDelete: boolean;
}

/** Settings → Delete account: the account and, in the same step, the projects it owns. */
export function DeleteAccount() {
  const { data } = useResource<Account>("/account");
  const [open, setOpen] = useState(false);
  if (!data) return <PageState path="/account" what="your account" inline />;
  const n = data.projects.length;
  const projects = n === 1 ? "1 project" : `${n} projects`;
  return (
    <SettingsPane title="Delete account" lead="Removes your account, your sign-ins and every key you stored in gespann. This cannot be undone.">
      {!data.canDelete ? (
        <Notice tone="info">This instance has one local account. To remove everything, stop gespann and delete its data folder.</Notice>
      ) : (
        <>
          {n > 0 && (
            <div className="space-y-2">
              <p className="text-body">You added {projects}. Nobody else can take them over, so they are deleted with your account:</p>
              <List label="Projects deleted with your account">
                {data.projects.map((p) => (
                  <ListRow key={p.id}>{p.repo}</ListRow>
                ))}
              </List>
            </div>
          )}
          <Button variant="danger" onClick={() => setOpen(true)}>
            {n ? `Delete account and ${projects}` : "Delete account"}
          </Button>
          {open && (
            <ConfirmDelete
              title="Delete your account?"
              word={data.login}
              what={n ? `your account and ${projects}` : "your account"}
              action={n ? `Delete account and ${projects}` : "Delete account"}
              onClose={() => setOpen(false)}
              onDelete={async () => {
                await api("/account/delete", { confirm: data.login, projects: data.projects.map((p) => p.id) });
                location.assign("/");
              }}
            >
              <Consequences
                removed={[
                  "Your account, sessions and agent sign-ins (MCP tokens and OAuth grants)",
                  "Your GitHub token, agent keys and sign-ins, Linear and Jira keys",
                  "Your mail address, mail settings and alert rules",
                  ...(n ? [<>Your {projects}: {data.projects.map((p) => p.repo).join(", ")}, with their runs, setup and keys</>] : []),
                ]}
                kept={[
                  "Projects other people added. You lose access to them.",
                  "Checks and comments gespann already posted on GitHub, and the GitHub App installation.",
                ]}
              />
            </ConfirmDelete>
          )}
        </>
      )}
    </SettingsPane>
  );
}
