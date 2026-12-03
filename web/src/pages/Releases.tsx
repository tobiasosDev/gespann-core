import { ArrowDown, ArrowUp, Copy, ExternalLink, Loader2, Sparkles, Trash2, X } from "lucide-react";
import { useState } from "react";
import { ago, api, canRun, type ProjectRole, type ReleaseContent, type ReleaseDetail, type ReleaseRow } from "../api.ts";
import { Badge, Button, Card, CardHeader, Empty, Input, Textarea } from "../components/ui.tsx";
import { navigate, useResource } from "../live.ts";
import { Link } from "../nav.tsx";

const day = (d: Date) => d.toISOString().slice(0, 10);
const period = (start: string, end: string) => (start === end ? start : `${start} – ${end}`);
const listBusy = (d: { releases: ReleaseRow[] }) => d.releases.some((r) => r.writing);
const detailBusy = (d: ReleaseDetail) => d.writing;

function State({ r }: { r: Pick<ReleaseRow, "writing" | "published" | "error"> }) {
  if (r.writing) return <Badge tone="info" dot>writing</Badge>;
  if (r.published) return <Badge tone="ok">published</Badge>;
  if (r.error) return <Badge tone="bad">agent failed</Badge>;
  return <Badge>draft</Badge>;
}

/** A project's release notes: make new ones for a date range, open the ones made before. */
export function Releases({ id }: { id: number }) {
  const { data, error, reload } = useResource<{ role: ProjectRole; releases: ReleaseRow[]; agentReady: boolean }>(`/projects/${id}/releases`, listBusy);
  const [start, setStart] = useState(() => day(new Date(Date.now() - 13 * 86_400_000)));
  const [end, setEnd] = useState(() => day(new Date()));
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  if (error) return <p className="text-bad">{error}</p>;
  if (!data) return <p className="text-muted-foreground">Loading…</p>;

  const create = async () => {
    setBusy(true);
    setFailed(null);
    try {
      const { id: rid } = await api<{ id: number }>(`/projects/${id}/releases`, { start, end, instructions });
      navigate(`/releases/${rid}`);
    } catch (err) {
      setFailed((err as Error).message);
      await reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h1 className="mb-5 text-title font-semibold">Release notes</h1>
      {canRun(data.role) ? <Card className="mb-6">
        <CardHeader
          title="New release notes"
          description={`Every pull request merged in the period becomes a feature, with the screenshots and the video of its gespann test.${data.agentReady ? " Your agent then rewrites the tester's notes for your users; you review and publish." : " Connect an agent in Settings to have the text rewritten for your users."}`}
        />
        <div className="grid gap-3 px-4 py-4 sm:grid-cols-[auto_auto_1fr] sm:items-end">
          <label className="grid gap-1 text-small text-muted-foreground">
            From
            <Input type="date" value={start} max={end} onChange={(e) => setStart(e.target.value)} />
          </label>
          <label className="grid gap-1 text-small text-muted-foreground">
            To
            <Input type="date" value={end} min={start} onChange={(e) => setEnd(e.target.value)} />
          </label>
          <label className="grid gap-1 text-small text-muted-foreground">
            For the agent (optional)
            <Input placeholder="e.g. in German, for teachers, friendly tone" value={instructions} maxLength={1000} onChange={(e) => setInstructions(e.target.value)} disabled={!data.agentReady} />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-3">
          <Button onClick={() => void create()} disabled={busy || !start || !end}>
            {busy ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" /> : <Sparkles className="size-4" />}
            Create release notes
          </Button>
          {failed && <span className="text-body text-bad">{failed}</span>}
        </div>
      </Card> : <p className="mb-4 text-body text-muted-foreground">GitHub write access is required to create release notes.</p>}

      <Card>
        <CardHeader title="Made before" />
        {data.releases.length ? (
          <ul>
            {data.releases.map((r) => (
              <li key={r.id} className="border-b border-border last:border-0">
                <Link to={`/releases/${r.id}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 hover:bg-accent">
                  <span className="min-w-0 flex-1 truncate font-medium">{r.title}</span>
                  <span className="font-mono text-small text-muted-foreground">{period(r.start, r.end)}</span>
                  <span className="text-small text-muted-foreground">
                    {r.features} {r.features === 1 ? "feature" : "features"} · {ago(r.created)}
                  </span>
                  <State r={r} />
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <Empty>No release notes yet.</Empty>
        )}
      </Card>
    </>
  );
}

const move = <T,>(list: T[], i: number, by: number): T[] => {
  const next = [...list];
  const [x] = next.splice(i, 1);
  next.splice(i + by, 0, x as T);
  return next;
};

/** One release: review and edit the text, drop what should not be published, publish. */
export function Release({ id }: { id: number }) {
  const { data: r, error, reload } = useResource<ReleaseDetail>(`/releases/${id}`, detailBusy);
  /** The user's unsaved edit; null shows the stored notes. */
  const [draft, setDraft] = useState<ReleaseContent | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  if (error) return <p className="text-bad">{error}</p>;
  if (!r) return <p className="text-muted-foreground">Loading…</p>;

  const c = draft ?? r.content;
  const locked = !canRun(r.role) || r.writing || busy;
  const change = (next: Partial<ReleaseContent>) => setDraft({ ...c, ...next });
  const changeFeature = (i: number, next: Partial<ReleaseContent["features"][number]>) => change({ features: c.features.map((f, j) => (j === i ? { ...f, ...next } : f)) });
  const media = (file: string) => `/api/releases/${r.id}/media/${encodeURIComponent(file)}`;

  const call = async (path: string, body: unknown) => {
    setBusy(true);
    setFailed(null);
    try {
      return await api<{ ok: boolean; url?: string | null }>(`/releases/${r.id}${path}`, body);
    } catch (err) {
      setFailed((err as Error).message);
      return null;
    } finally {
      setBusy(false);
      await reload();
    }
  };
  const save = async () => {
    if (!draft) return true;
    const ok = await call("", {
      title: draft.title,
      intro: draft.intro,
      features: draft.features.map((f) => ({ pr: f.pr, title: f.title, text: f.text, shots: f.shots.map((s) => s.file), video: !!f.video })),
      others: draft.others.map((o) => o.pr),
    });
    if (ok) setDraft(null);
    return !!ok;
  };
  const markdown = async () => {
    if (!r.url) return;
    try {
      const res = await fetch(`${r.url}/notes.md`);
      if (!res.ok) throw new Error(`the Markdown did not load (${res.status})`);
      await navigator.clipboard.writeText(await res.text());
      setCopied(true);
    } catch (err) {
      setFailed(`Could not copy: ${(err as Error).message}`);
    }
  };

  return (
    <>
      <div className="mb-5 flex flex-wrap items-center gap-3">
        <Link to={`/projects/${r.project.id}/releases`} className="text-body text-muted-foreground hover:text-foreground">
          {r.project.repo} · Release notes
        </Link>
        <span className="font-mono text-small text-muted-foreground">{period(r.start_day, r.end_day)}</span>
        <State r={r} />
      </div>

      {!canRun(r.role) && <p className="mb-4 text-body text-muted-foreground">GitHub write access is required to edit or publish these notes.</p>}
      {r.writing && (
        <p className="mb-4 flex items-center gap-2 rounded-md border border-info/30 bg-info/10 px-3 py-2 text-body text-info">
          <Loader2 className="size-4 shrink-0 animate-spin motion-reduce:animate-none" /> Your agent rewrites the text for your users. This takes a few minutes; the page updates by itself.
        </p>
      )}
      {r.error && !r.writing && <p className="mb-4 rounded-md border border-bad/30 bg-bad/10 px-3 py-2 text-body text-bad">The agent could not write the text: {r.error}</p>}
      {failed && <p className="mb-4 text-body text-bad">{failed}</p>}

      <Card className="mb-6">
        <CardHeader
          title={r.published ? "Published" : "Not published yet"}
          description={r.published ? "Anyone with the link sees this page. Saved changes show there at once." : "Only people with access to this project see these notes. Publish to get a public page and Markdown with working media links."}
          action={
            <div className="flex flex-wrap gap-2">
              {draft && (
                <>
                  <Button size="sm" variant="ghost" onClick={() => setDraft(null)} disabled={locked}>
                    Discard
                  </Button>
                  <Button size="sm" onClick={() => void save()} disabled={locked}>
                    Save
                  </Button>
                </>
              )}
              {r.agentReady && (
                <Button size="sm" variant="outline" disabled={locked || !!draft || !c.features.length} title={draft ? "Save or discard your changes first" : undefined} onClick={() => void call("/write", { instructions: r.instructions })}>
                  <Sparkles className="size-4" /> Rewrite with agent
                </Button>
              )}
              {r.published ? (
                <>
                  <Button size="sm" variant="outline" disabled={!!draft} title={draft ? "Save your changes first" : undefined} onClick={() => void markdown()}>
                    <Copy className="size-4" /> {copied ? "Copied" : "Copy Markdown"}
                  </Button>
                  <a className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-body font-medium hover:bg-accent" href={r.url ?? "#"} target="_blank" rel="noreferrer">
                    <ExternalLink className="size-4" /> Open page
                  </a>
                  <Button size="sm" variant="ghost" disabled={locked} onClick={() => void call("/publish", { on: false })}>
                    Unpublish
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  disabled={locked}
                  onClick={() =>
                    void (async () => {
                      if (await save()) await call("/publish", { on: true });
                    })()
                  }
                >
                  Publish
                </Button>
              )}
            </div>
          }
        />
        {r.published && r.url && <p className="border-b border-border px-4 py-2 font-mono text-small break-all text-muted-foreground">{r.url}</p>}
        <div className="grid gap-3 px-4 py-4">
          <label className="grid gap-1 text-small text-muted-foreground">
            Title
            <Input value={c.title} maxLength={200} disabled={locked} onChange={(e) => change({ title: e.target.value })} />
          </label>
          <label className="grid gap-1 text-small text-muted-foreground">
            Introduction
            <Textarea className="min-h-20 font-sans" value={c.intro} maxLength={4000} disabled={locked} placeholder="A few sentences on what this release brings." onChange={(e) => change({ intro: e.target.value })} />
          </label>
        </div>
      </Card>

      {c.features.map((f, i) => (
        <Card key={f.pr} className="mb-4">
          <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
            <Link to={`/runs/${f.run}`} className="font-mono text-small text-muted-foreground hover:text-foreground">
              PR #{f.pr} · test run
            </Link>
            <span className="ml-auto flex gap-1">
              <Button size="sm" variant="ghost" aria-label="Move up" disabled={locked || i === 0} onClick={() => change({ features: move(c.features, i, -1) })}>
                <ArrowUp className="size-4" />
              </Button>
              <Button size="sm" variant="ghost" aria-label="Move down" disabled={locked || i === c.features.length - 1} onClick={() => change({ features: move(c.features, i, 1) })}>
                <ArrowDown className="size-4" />
              </Button>
              <Button size="sm" variant="ghost" aria-label="Remove from the notes" title="Remove from the notes" disabled={locked} onClick={() => change({ features: c.features.filter((_, j) => j !== i) })}>
                <Trash2 className="size-4" />
              </Button>
            </span>
          </div>
          <div className="grid gap-3 px-4 py-4">
            <Input aria-label="Feature title" className="font-medium" value={f.title} maxLength={200} disabled={locked} onChange={(e) => changeFeature(i, { title: e.target.value })} />
            <Textarea aria-label="Feature text" className="min-h-24 font-sans" value={f.text} maxLength={4000} disabled={locked} onChange={(e) => changeFeature(i, { text: e.target.value })} />
            {f.video && (
              <div className="relative">
                <video className="w-full rounded-md border border-border bg-black" src={media(f.video)} controls playsInline preload="metadata" />
                <RemoveButton disabled={locked} label="Remove the video" onClick={() => changeFeature(i, { video: null })} />
              </div>
            )}
            {f.shots.length > 0 && (
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                {f.shots.map((s) => (
                  <figure key={s.file} className="relative">
                    <img className="w-full rounded-md border border-border" src={media(s.file)} alt={s.caption || f.title} loading="lazy" />
                    <RemoveButton disabled={locked} label="Remove the screenshot" onClick={() => changeFeature(i, { shots: f.shots.filter((x) => x.file !== s.file) })} />
                    {s.caption && <figcaption className="mt-1 text-small text-muted-foreground">{s.caption}</figcaption>}
                  </figure>
                ))}
              </div>
            )}
            {!f.video && !f.shots.length && <p className="text-small text-muted-foreground">No screenshots or video: the test kept none, or they were deleted after the PR closed.</p>}
          </div>
        </Card>
      ))}

      {c.others.length > 0 && (
        <Card className="mb-6">
          <CardHeader title="Also in this release" description="Merged pull requests with nothing visible to show. They appear as a list at the end." />
          <ul>
            {c.others.map((o) => (
              <li key={o.pr} className="flex items-center gap-3 border-b border-border px-4 py-2 last:border-0">
                <span className="flex-1 text-body">{o.title}</span>
                <span className="font-mono text-small text-muted-foreground">#{o.pr}</span>
                <Button size="sm" variant="ghost" aria-label="Remove from the notes" disabled={locked} onClick={() => change({ others: c.others.filter((x) => x.pr !== o.pr) })}>
                  <X className="size-4" />
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {!c.features.length && !c.others.length && <Empty>Nothing left in these notes.</Empty>}

      <div className="mt-8 flex items-center gap-3 text-small text-muted-foreground">
        <span>Saved {ago(r.updated)}</span>
        <Button
          size="sm"
          variant="danger"
          className="ml-auto"
          disabled={busy || r.role !== "manage"}
          title={r.role !== "manage" ? "Only the project creator or a repository admin can delete release notes" : undefined}
          onClick={() =>
            void (async () => {
              if (!confirm("Delete these release notes? The public page and its media go too.")) return;
              if (await call("/delete", {})) navigate(`/projects/${r.project.id}/releases`, true);
            })()
          }
        >
          <Trash2 className="size-4" /> Delete
        </Button>
      </div>
    </>
  );
}

function RemoveButton({ label, disabled, onClick }: { label: string; disabled: boolean; onClick: () => void }) {
  return (
    <button type="button" aria-label={label} title={label} disabled={disabled} onClick={onClick} className="absolute top-2 right-2 grid size-7 cursor-pointer place-items-center rounded-full bg-black/60 text-white hover:bg-black/80 disabled:opacity-40">
      <X className="size-4" />
    </button>
  );
}
