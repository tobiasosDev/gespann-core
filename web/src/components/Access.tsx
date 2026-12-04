import { KeyRound } from "lucide-react";
import { type ReactNode, useCallback, useState } from "react";
import { api, ApiError, type AccessEntry, type AccessPolicyEntry, type AccessPolicyInfo } from "../api.ts";
import { Badge, Button, Card, CardHeader, Empty, Input, Mono, Notice } from "./ui.tsx";

/**
 * The project's outside services (docs/access.md): each one the copy fakes, and the key that lets PRs
 * changing its code test the real one. `focus` is the service a run page link points at. On top, the
 * approved list that decides which keys runs get and where they go, and a proposal waiting for a manager.
 * `own`: may store and remove keys (the manage role); `approves`: may approve the list (the person who added the project).
 */
export function AccessCard({ projectId, entries, policy, branch, own, approves, focus, onChange }: { projectId: number; entries: AccessEntry[]; policy: AccessPolicyInfo; branch: string; own: boolean; approves: boolean; focus: string | null; onChange: () => Promise<void> }) {
  const approved = new Set((policy.entries ?? []).map((e) => e.name));
  return (
    <Card id="access" className="mb-6 scroll-mt-6">
      <CardHeader
        title="Outside services"
        description="The copy fakes every service it cannot reach, so PRs are tested without real accounts. Store a key to test the real service on PRs that change its code; every other PR keeps the fake. A service behind the recording proxy replays recorded answers instead; its row says when its key is used."
      />
      <KeyPolicy projectId={projectId} policy={policy} branch={branch} approves={approves} onChange={onChange} />
      {entries.length === 0 ? (
        <Empty>None yet. When a test needs an outside service, gespann builds a fake for it and lists it here.</Empty>
      ) : (
        entries.map((e) => <AccessRow key={e.name} projectId={projectId} entry={e} approved={approved.has(e.name)} own={own} focused={focus === e.name} onChange={onChange} />)
      )}
    </Card>
  );
}

/** A state word in full-contrast text, shaped like a Badge but allowed to wrap on a phone (a long state never pushes the card wider). */
function Chip({ children }: { children: ReactNode }) {
  return <span className="inline-flex min-h-6 min-w-0 items-center rounded-full border border-border bg-muted px-2.5 py-0.5 text-label font-semibold text-foreground">{children}</span>;
}

/** Where each key of a list may go, as the approval asks about it. */
function PolicyEntries({ entries, compare }: { entries: AccessPolicyEntry[]; compare?: AccessPolicyEntry[] | null }) {
  if (!entries.length) return <p className="text-small text-muted-foreground">No services: runs get no project keys.</p>;
  const before = new Map((compare ?? []).map((e) => [e.name, e]));
  return (
    <ul className="grid gap-1.5">
      {entries.map((e) => {
        const old = before.get(e.name);
        const mark = !compare ? null : !old ? "new" : JSON.stringify(old) !== JSON.stringify(e) ? "changed" : null;
        return (
          <li key={e.name} className="min-w-0 text-small">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Mono className="break-all">{e.name}</Mono>
              <span className="text-muted-foreground">{e.about}</span>
              {mark && <Chip>{mark}</Chip>}
            </span>
            <span className="block break-words text-muted-foreground">
              {e.hosts.length ? `gespann's proxy sends the key only to ${e.hosts.join(", ")}` : "the app uses the key itself"} · for PRs that change {e.paths.join(", ")}
              {e.proxy && ` · sent as ${e.proxy.auth}, ${e.proxy.live === "never" ? "no live calls on other PRs" : `up to ${e.proxy.budget} live calls on other PRs`}${e.proxy.ready ? `, readiness check: ${e.proxy.ready}` : ""}`}
            </span>
          </li>
        );
      })}
      {[...before.values()].filter((e) => !entries.some((n) => n.name === e.name)).map((e) => (
        <li key={e.name} className="flex flex-wrap items-center gap-2 text-small text-muted-foreground">
          <Mono className="break-all line-through">{e.name}</Mono> <Chip>removed</Chip>
        </li>
      ))}
    </ul>
  );
}

/**
 * The approved list (docs/access.md#who-approves-the-list): how it came about, a carried-over list a manager
 * should confirm, a proposal from setup or a repair, and whether an older worker still lets PRs decide.
 */
function KeyPolicy({ projectId, policy, branch, approves, onChange }: { projectId: number; policy: AccessPolicyInfo; branch: string; approves: boolean; onChange: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const approve = async (list: "approved" | "proposed", token: string) => {
    setBusy(true);
    setError(null);
    try {
      await api(`/projects/${projectId}/access-approve`, { token, list });
      await onChange();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const carried = policy.origin?.startsWith("carried") ?? false;
  const date = policy.at ? new Date(policy.at).toLocaleDateString() : null;
  const committed = <>A committed <Mono>.gespann/verify.yml</Mono> on <Mono>{branch}</Mono> takes precedence over this list.</>;
  const manager = !approves && <> Only the person who added this project can approve it.</>;
  return (
    <div className="grid min-w-0 gap-3 border-b border-border px-4 py-3">
      {policy.legacy_worker && <p className="rounded-md border border-warn/40 px-3 py-2 text-body">{policy.legacy_worker}</p>}
      <p className="text-small text-muted-foreground">
        This list decides which keys enter a pull request's test: a key it does not grant never does. Where a key goes is limited only for well-behaved code: the pull request's code runs next to the key and its proxy, and code that attacks them can send the key anywhere. Use test keys with small budgets.
      </p>
      {carried ? (
        <div className="grid min-w-0 gap-2 rounded-md border border-warn/40 px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-body font-medium">Approved key list</span>
            <Chip>carried over at upgrade, not reviewed</Chip>
          </div>
          <p className="text-body">
            This list applied before the upgrade and still applies, but no project manager has reviewed it.
            {policy.repair && " gespann's records show that a repair on a pull request, not setup, last wrote it."} Check where each key goes, then confirm it. To change it, remove a key below, or commit the list to <Mono>{branch}</Mono>.{manager}
          </p>
          <PolicyEntries entries={policy.entries ?? []} />
          {approves && policy.confirm && (
            <Button size="sm" className="justify-self-start" disabled={busy} onClick={() => void approve("approved", policy.confirm!.token)}>
              Confirm this list
            </Button>
          )}
        </div>
      ) : (
        <div className="grid gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-body font-medium">Approved key list</span>
            {policy.origin ? <Badge tone="ok">approved</Badge> : <Chip>{policy.first_setup ? "set up first" : "none yet"}</Chip>}
          </div>
          <p className="text-body text-muted-foreground">
            {policy.origin === "manager" && <>Approved by {policy.by ? `@${policy.by}` : "a project manager"}{date && ` on ${date}`}. </>}
            {policy.origin === "first-setup" && <>Approved by {policy.by ? `@${policy.by}` : "a project manager"}{date && ` on ${date}`}: a setup a project manager started counts as their approval while no list is approved. </>}
            {!policy.origin && (policy.first_setup
              ? "A setup a project manager started is under way: when it ends, its list counts as their approval. If an older part of gespann runs it, the list appears here as a proposal to approve instead. "
              : "No list is approved yet: runs get no project keys until a project manager approves one. ")}
            {committed}
          </p>
          {policy.entries && <PolicyEntries entries={policy.entries} />}
        </div>
      )}
      {policy.proposed && (
        <div className="grid min-w-0 gap-2 rounded-md border border-border px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-body font-medium">Proposed list</span>
            <Chip>waiting for approval</Chip>
          </div>
          <p className="text-body text-muted-foreground">Setup or a repair proposes this list. Runs keep the approved list until a project manager approves this one.{manager}</p>
          <PolicyEntries entries={policy.proposed.entries} compare={policy.entries ?? []} />
          {approves && (
            // One filled button per view: while a carried-over list waits for its confirmation, that is the step; the proposal follows it.
            <Button size="sm" variant={carried && policy.confirm ? "outline" : "default"} className="justify-self-start" disabled={busy} onClick={() => void approve("proposed", policy.proposed!.token)}>
              Approve proposed list
            </Button>
          )}
        </div>
      )}
      {error && <Notice tone="bad">{error}</Notice>}
    </div>
  );
}

/** What a service behind the recording proxy does on which PR (docs/access.md). */
function proxyText(entry: AccessEntry): string {
  return proxyUse(entry) + (entry.proxy?.upstream ? ` Calls with the key go to ${entry.proxy.upstream}.` : "");
}

function proxyUse(entry: AccessEntry): string {
  const paths = entry.paths.join(", ");
  if (!entry.key) return ` · every PR replays recorded answers; a call without one blocks the check. With a key, PRs that change ${paths} call the real service.`;
  if (entry.proxy?.live === "never") return ` · real for PRs that change ${paths}; all others replay recorded answers only.`;
  return ` · real for PRs that change ${paths}. All others replay recorded answers, and a call without one goes to the real service, up to ${entry.proxy?.budget ?? 0} per run.`;
}

function AccessRow({ projectId, entry, approved, own, focused, onChange }: { projectId: number; entry: AccessEntry; approved: boolean; own: boolean; focused: boolean; onChange: () => Promise<void> }) {
  const [open, setOpen] = useState(focused && !entry.key);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A callback ref runs when the row mounts (and again only when `focused` changes): a link from a run page lands on its row.
  const row = useCallback(
    (el: HTMLDivElement | null) => {
      if (focused) el?.scrollIntoView({ block: "center" });
    },
    [focused],
  );

  const call = async (path: string, body: unknown) => {
    setBusy(true);
    setError(null);
    try {
      await api(`/projects/${projectId}/access/${entry.name}${path}`, body);
      setKey("");
      setOpen(false);
      await onChange();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={row} className={`border-b border-border px-4 py-3 last:border-0 ${focused ? "bg-info/5" : ""}`}>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        {/* At least 15rem: on a phone the buttons wrap under the text instead of squeezing it. */}
        <div className="min-w-60 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-body font-medium">{entry.about || entry.name}</span>
            {entry.key ? <Badge tone="ok">key {entry.key.hint}</Badge> : <Badge>fake</Badge>}
            {!entry.listed && <Badge tone="warn">not in the recipe</Badge>}
          </div>
          <p className="mt-1 text-body text-muted-foreground">
            <Mono>{entry.name}</Mono>
            {entry.listed
              ? entry.proxy
                ? proxyText(entry)
                : entry.key
                ? ` · real for PRs that change ${entry.paths.join(", ")}; fake for all others.`
                : ` · every PR runs against the fake. With a key, PRs that change ${entry.paths.join(", ")} test the real service.`
              : approved
              ? " · the saved recipe no longer lists this service, but the approved list still does: runs keep using the key until a project manager approves the new list."
              : " · neither the saved recipe nor the approved list names this service, so no run uses the key."}
          </p>
        </div>
        {own && !open && (
          <div className="flex gap-2">
            {entry.key && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void call("/remove", {})}>
                Remove key
              </Button>
            )}
            {entry.listed && (
              <Button size="sm" variant={entry.key ? "outline" : "default"} disabled={busy} onClick={() => setOpen(true)}>
                <KeyRound className="size-3.5" /> {entry.key ? "Replace key" : "Store key"}
              </Button>
            )}
          </div>
        )}
      </div>
      {own && open && (
        <form
          className="mt-3 flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void call("", { key });
          }}
        >
          <Input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={`Key for ${entry.name}`} aria-label={`Key for ${entry.name}`} className="min-w-0 flex-1 font-mono" autoFocus />
          <Button size="sm" disabled={busy || !key.trim()}>
            Save
          </Button>
          <Button size="sm" variant="outline" type="button" disabled={busy} onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <p className="w-full text-small text-muted-foreground">Kept encrypted and never shown again. Code under test can read it while such a run starts, so use a test account with a small budget.</p>
        </form>
      )}
      {!own && !entry.key && entry.listed && <p className="mt-1 text-small text-muted-foreground">The project creator or a GitHub repository admin can store a key.</p>}
      {error && <p className="mt-2 text-body text-bad">{error}</p>}
    </div>
  );
}
