import { ExternalLink, RotateCw } from "lucide-react";
import { useState } from "react";
import { ago, api, attempt, duration, type Check, type Goal, type Progress, type RunDetail } from "../api.ts";
import { LiveChecks, RESULT_ICON, StageStrip, waitingText } from "../components/Live.tsx";
import { navigate, useResource, useTick } from "../live.ts";
import { ShotList, SizeShots } from "../components/Shots.tsx";
import { aspect, cutsOf, sizeLabel, sizeOfFile } from "../sizes.ts";
import { Badge, Button, Card, CardHeader, Empty, LinkButton, Log, Mono } from "../components/ui.tsx";
import { cn } from "../cn.ts";
import { Link, RunStatus } from "../nav.tsx";

// The part of the recording that shows the change, and that part per state of the PR's feature flags (orchestrator/src/jobs/run.rs).
const CLIP = "change.mp4";
const FLAG_CLIP = { off: "change-flag-off.mp4", on: "change-flag-on.mp4" } as const;
const CLIPS = new Set<string>([CLIP, ...Object.values(FLAG_CLIP)]);
const STATES = ["off", "on"] as const;
type State = (typeof STATES)[number];

/** How a flag's checks in one state went: failed (the PR's fault), blocked, passed, or untested. */
function stateResult(checks: Check[], state: State, flag?: string): Check["result"] | undefined {
  const own = checks.filter((c) => c.state === state && (flag === undefined || c.flag === flag));
  if (own.some((c) => c.result === "fail" && !c.pre_existing)) return "fail";
  if (own.some((c) => c.result === "blocked")) return "blocked";
  return own.length ? "pass" : undefined;
}

/** 84.2 → "1:24". */
const minutes = (s: number) => {
  const t = Math.round(s);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
};
const GOAL = { met: RESULT_ICON.pass, missed: RESULT_ICON.fail, blocked: RESULT_ICON.blocked };
const GOAL_TONE = { met: "ok", missed: "bad", blocked: "warn" } as const;

/**
 * The goal's issue page. Runs from before goals carried it: `#12` is an issue of the run's repository,
 * `owner/repo#12` one of another; a Linear or Jira key (`ENG-123`) has no link without it.
 */
function issueUrl(repo: string, g: Goal): string | null {
  if (g.url) return g.url;
  const m = /^(?:([\w.-]+\/[\w.-]+))?#(\d+)$/.exec(g.issue.trim());
  return m ? `https://github.com/${m[1] ?? repo}/issues/${m[2]}` : null;
}

/** Where the issue lives, for the small label next to it. A Jira issue's page is `<site>/browse/ENG-123`, wherever the site is. */
const tracker = (url: string | null) =>
  url?.startsWith("https://linear.app/") ? "Linear" : url?.startsWith("https://github.com/") ? "GitHub" : url && /\/browse\/[A-Za-z][A-Za-z0-9]*-\d+$/.test(url) ? "Jira" : null;

/** "2 passed, 1 failed, 1 is running" for the tester's plan while it works. */
function liveSummary(p: Progress): string {
  const n = (r: string) => p.checks.filter((c) => c.result === r).length;
  const parts = [`${n("pass")} passed`];
  if (n("fail")) parts.push(`${n("fail")} failed`);
  if (n("blocked")) parts.push(`${n("blocked")} blocked`);
  const open = p.checks.filter((c) => !c.result).length;
  if (open) parts.push(`${open} to go`);
  return `The tester planned ${p.checks.length} checks after reading the change. ${parts.join(", ")}.`;
}

/** "7/8 passed, 1 fails the same way on main" */
function checksSummary(checks: Check[], base: string): string {
  const onBase = checks.filter((c) => c.result === "fail" && c.pre_existing).length;
  return `${checks.filter((c) => c.result === "pass").length}/${checks.length} passed${onBase ? `, ${onBase} already on ${base} and not counted against the PR` : ""}`;
}

/** A failed check that fails the same way on the base branch. */
function OnBase({ base, note, className }: { base: string; note: string; className?: string }) {
  return (
    <div className={cn("mt-2 text-small font-normal text-muted-foreground", className)}>
      <Badge tone="warn">already on {base}</Badge> <span>{note}</span>
    </div>
  );
}

function issueLink(repo: string, g: Goal) {
  const url = issueUrl(repo, g);
  const where = tracker(url);
  return (
    <>
      {url ? (
        <a href={url} target="_blank" rel="noreferrer" className="truncate font-mono text-small text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
          {g.issue}
        </a>
      ) : (
        <span className="truncate font-mono text-small text-muted-foreground">{g.issue}</span>
      )}
      {where && <span className="shrink-0 text-small text-muted-foreground/70">{where}</span>}
    </>
  );
}

const runLive = (d: RunDetail) => d.status === "queued" || d.status === "running";

export function Run({ id }: { id: number }) {
  const { data: r, error } = useResource<RunDetail>(`/runs/${id}`, runLive);
  const [busy, setBusy] = useState(false);
  /** Why the server did not start the rerun (e.g. a fork head that waits for `/gespann test`). */
  const [rerunError, setRerunError] = useState<string | null>(null);
  const [fullLog, setFullLog] = useState(false);
  const [wholeTest, setWholeTest] = useState(false);
  // With the mirror, each screen size plays on its own; this shows the video with every size instead.
  const [together, setTogether] = useState(false);
  // The length of each video on screen, read from the file once it loads.
  const [lengths, setLengths] = useState<Record<string, number>>({});
  useTick(r?.status === "running");
  if (error) return <p className="text-bad">{error}</p>;
  if (!r) return <p className="text-muted-foreground">Loading…</p>;
  const v = r.verdict?.verdict ?? null;
  const src = (f: string) => `/proof/${r.token}/${encodeURIComponent(f)}`;
  // A cut-out of one screen size (`checkout.size-phone-s.png`) is shown with the file it was cut from.
  // The images of the PR and its issues (`reference-1.png`) show next to the copy, not among its screenshots.
  const references = v?.references ?? [];
  const targets = references.filter((x) => x.target);
  const compared = new Set(targets.flatMap((x) => (x.proof ?? []).slice(0, 1)));
  const images = r.files.filter((f) => /\.(png|jpe?g|gif|webp)$/i.test(f) && !sizeOfFile(f) && !/^(private-)?reference-\d+\./.test(f) && !compared.has(f));
  const videos = r.files.filter((f) => /\.(mp4|webm)$/i.test(f) && !sizeOfFile(f));
  // change.mp4 is the part of the recording that shows what the PR changes (orchestrator/src/jobs/run.rs).
  const clip = videos.find((f) => f === CLIP);
  const whole = videos.find((f) => !CLIPS.has(f));
  // With a feature flag, off and on side by side lead instead of the one clip of the change.
  const pair = videos.includes(FLAG_CLIP.off) && videos.includes(FLAG_CLIP.on);
  const short = pair || !!clip;
  const video = short && !wholeTest ? (pair ? null : clip) : (whole ?? clip);
  // The video on screen, cut to each screen size of the mirror (src/verify/sizes.ts).
  const videoCuts = cutsOf(r.files, video);
  const bySize = videoCuts.length > 1 && !together;
  const live = r.status === "queued" || r.status === "running";
  const livePlan = r.status === "running" && r.progress?.checks.length ? r.progress : null;
  const logLines = r.log.split("\n").filter(Boolean);
  const conflict = r.conflict ? (JSON.parse(r.conflict) as string[]) : null;
  const shotOf = (f: string) => {
    const check = v?.checks.find((c) => c.proof?.includes(f));
    const goal = check ? undefined : v?.goals?.find((g) => g.proof?.includes(f));
    return { src: src(f), caption: check?.expect ?? goal?.goal ?? f, result: check?.result ?? (goal ? ({ met: "pass", missed: "fail", blocked: "blocked" } as const)[goal.result] : undefined) };
  };
  // Per tested flag, the screenshots of its checks in each state, shown next to each other.
  const flagShots = (v?.flags ?? [])
    .filter((f) => f.tested)
    .map((f) => ({
      flag: f.flag,
      states: STATES.map((st) => ({
        state: st,
        result: stateResult(v?.checks ?? [], st, f.flag),
        files: [...new Set((v?.checks ?? []).filter((c) => c.flag === f.flag && c.state === st).flatMap((c) => c.proof ?? []))].filter((x) => images.includes(x)),
      })),
    }))
    .filter((f) => f.states.some((st) => st.files.length));
  const paired = new Set(flagShots.flatMap((f) => f.states.flatMap((st) => st.files)));
  const shots = images.map(shotOf);
  // Screenshots of the mirror show every size at once: each comes cut to its sizes, side by side.
  // In the order of the checks they prove.
  const checkOf = (f: string) => {
    const i = (v?.checks ?? []).findIndex((c) => c.proof?.includes(f));
    return i < 0 ? Infinity : i;
  };
  const sizeRows = images
    .filter((f) => !paired.has(f) && cutsOf(r.files, f).length > 1)
    .sort((a, b) => checkOf(a) - checkOf(b))
    .map((f) => {
      const s = shotOf(f);
      return { caption: s.caption, ...(s.result ? { result: s.result } : {}), whole: s.src, cuts: cutsOf(r.files, f).map((c) => ({ size: c.size, src: src(c.file) })) };
    });
  const bySizeShots = new Set(sizeRows.map((x) => x.whole));
  const otherShots = images
    .filter((f) => !paired.has(f))
    .map(shotOf)
    .filter((x) => !bySizeShots.has(x.src));
  const stateLabel = (st: State) => (st === "off" ? `Flag off: as on ${r.base_ref}` : "Flag on: with the change");
  const playVideo = (file: string, className: string, poster = shots[0]?.src) => (
    <video
      key={file}
      onLoadedMetadata={(e) => {
        const d = e.currentTarget.duration;
        if (Number.isFinite(d)) setLengths((l) => ({ ...l, [file]: d }));
      }}
      controls
      playsInline
      preload="auto"
      src={src(file)}
      poster={poster}
      className={className}
    />
  );

  const recordingCard = (
    <Card className="mb-6">
      <CardHeader
        title="Recording"
        description={
          pair && !video
            ? `The change with the feature flag off, where it has to behave as on ${r.base_ref}, and on.`
            : video
              ? `${video === clip ? "The part of the test that shows what this pull request changes" : "The tester's screen during the whole test"}${bySize ? ", each screen size on its own." : "."}${lengths[video] ? ` ${minutes(lengths[video])} long.` : ""}`
              : undefined
        }
        action={
          (short && whole) || videoCuts.length > 1 ? (
            <div className="flex flex-wrap justify-end gap-2">
              {videoCuts.length > 1 && (
                <Button size="sm" variant="outline" onClick={() => setTogether(!together)}>
                  {together ? "Each size on its own" : "All sizes together"}
                </Button>
              )}
              {short && whole && (
                <Button size="sm" variant="outline" onClick={() => setWholeTest(!wholeTest)}>
                  {wholeTest ? "Only the change" : "Whole test"}
                </Button>
              )}
            </div>
          ) : undefined
        }
      />
      {pair && !video ? (
        <div className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2">
          {STATES.map((st) => {
            const result = stateResult(v?.checks ?? [], st);
            const file = FLAG_CLIP[st];
            // Before it plays, each clip shows a screenshot of its own state.
            const still = flagShots.flatMap((f) => f.states.find((x) => x.state === st)?.files ?? [])[0];
            return (
              <figure key={st} className="min-w-0">
                <figcaption className="mb-2 flex items-center gap-2 text-body font-medium">
                  {result && <span className="flex h-6 items-center">{RESULT_ICON[result]}</span>}
                  <span>{stateLabel(st)}</span>
                  {lengths[file] ? <span className="ml-auto font-mono text-small font-normal text-muted-foreground">{minutes(lengths[file])}</span> : null}
                </figcaption>
                {playVideo(file, "aspect-video max-h-[60vh] w-full rounded-md border border-border bg-black object-contain", still ? src(still) : shots[0]?.src)}
              </figure>
            );
          })}
        </div>
      ) : video && bySize ? (
        // Every size at the same height, each as wide as its shape needs; on a narrow screen they wrap.
        <div className="flex flex-wrap items-start gap-4 p-4">
          {videoCuts.map((c) => (
            <figure key={c.file} className="min-w-0" style={{ flex: `${aspect(c.size)} 1 ${Math.round(aspect(c.size) * 300)}px` }}>
              <figcaption className="mb-2 flex items-baseline gap-2 text-body font-medium">
                <span className="min-w-0">{sizeLabel(c.size)}</span>
                {lengths[c.file] ? <span className="ml-auto font-mono text-small font-normal text-muted-foreground">{minutes(lengths[c.file] ?? 0)}</span> : null}
              </figcaption>
              {/* Before it plays, each size shows the first screenshot at that size. */}
              {playVideo(c.file, "block h-auto max-h-[75vh] w-full rounded-md border border-border bg-black object-contain", sizeRows[0]?.cuts.find((x) => x.size.id === c.size.id)?.src)}
            </figure>
          ))}
        </div>
      ) : video ? (
        <div className="p-4">
          {/* Asks the browser to buffer the whole recording up front (7 minutes are about 1.5 MB): with only the
              metadata it fetches each spot on a seek. Smooth scrubbing also needs the keyframe every 5 s that
              finish_recording_script (orchestrator/src/sandbox/scripts.rs) gives the recording. */}
          {playVideo(video, "max-h-[70vh] w-full rounded-md border border-border bg-black object-contain")}
        </div>
      ) : (
        <Empty>{live ? "The recording appears when the tester is done." : r.media_cleared ? `The recording and screenshots were deleted ${ago(r.media_cleared)}, after the pull request closed.` : "This run has no recording. The log below says why."}</Empty>
      )}
    </Card>
  );

  return (
    <>
      <div className="mb-1 text-body text-muted-foreground">
        <Link to={`/projects/${r.project.id}/runs`} className="hover:text-foreground">
          {r.project.repo}
        </Link>{" "}
        / runs / {r.id}
      </div>
      <div className="mb-5 flex flex-wrap items-center gap-3">
        <h1 className="text-title font-semibold">
          <Mono className="text-title text-muted-foreground">#{r.pr}</Mono> {r.title}
        </h1>
        <RunStatus run={r} />
        <div className="ml-auto flex gap-2">
          <LinkButton href={`https://github.com/${r.project.repo}/pull/${r.pr}`} target="_blank" rel="noreferrer" variant="outline" size="sm">
            Pull request <ExternalLink className="size-3.5" />
          </LinkButton>
          {!live && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setRerunError(null);
                const n = await attempt(api<{ runId: number }>(`/runs/${r.id}/rerun`, {}));
                setBusy(false);
                if (n.error !== undefined) setRerunError(n.error);
                else navigate(`/runs/${n.value.runId}`);
              }}
            >
              <RotateCw className="size-3.5" /> Rerun
            </Button>
          )}
        </div>
      </div>
      {rerunError && (
        <p role="alert" className="mb-4 text-body text-bad">
          {rerunError}
        </p>
      )}

      <Card className="mb-6 grid grid-cols-2 gap-px overflow-hidden bg-border sm:grid-cols-4">
        {[
          ["Head", <Mono key="h">{r.head.slice(0, 12)}</Mono>],
          ["Base", <Mono key="b">{`${r.base_ref} @ ${r.base.slice(0, 7)}`}</Mono>],
          ["Duration", <Mono key="d">{duration(r.started, r.finished)}</Mono>],
          ["Started", <Mono key="s">{ago(r.started ?? r.created)}</Mono>],
        ].map(([k, val]) => (
          <div key={k as string} className="bg-card px-4 py-3">
            <div className="text-small text-muted-foreground">{k}</div>
            <div className="mt-0.5">{val}</div>
          </div>
        ))}
      </Card>

      {live && <StageStrip progress={r.status === "running" ? r.progress : null} queued={r.status === "queued"} checks={r.waitingForChecks} />}

      {v?.summary && <p className="mb-4 max-w-3xl text-body">{v.summary}</p>}
      {conflict && (
        <Card className="mb-4 max-w-3xl px-4 py-3 text-body">
          <p className="font-medium">Not tested: this PR has merge conflicts with {r.base_ref}.</p>
          <p className="mt-1 text-muted-foreground">
            Conflicts in{" "}
            {conflict.map((f, i) => (
              <span key={f}>
                {i > 0 && ", "}
                <Mono>{f}</Mono>
              </span>
            ))}
            . Resolving them is up to the PR's author or coding agent; gespann says so on the pull request and over MCP. Once the branch is updated and pushed, gespann tests the new head; if no run starts (a draft, or a PR outside the recipe's triggers), use Rerun.
          </p>
        </Card>
      )}
      {r.error && <Log text={r.error} className="mb-4 border-bad/40 text-bad" />}
      {r.verdict?.access?.length ? (
        <Card className="mb-4 max-w-3xl px-4 py-3 text-body">
          {r.verdict.access.some((a) => !a.real) && (
            <p>
              <span className="font-medium">Tested against a fake: </span>
              {r.verdict.access
                .filter((a) => !a.real)
                .map((a) => a.about)
                .join(", ")}
              {r.fork ? (
                <>, because the PR comes from a fork: gespann never hands the project's keys to code from a fork. What the app does with the service was tested, not the real service.</>
              ) : (
                <>
                  . What the app does with the service was tested, not the real service.{" "}
                  <Link to={`/projects/${r.project.id}/setup?access=${r.verdict.access.find((a) => !a.real)?.name ?? ""}`} className="text-info hover:underline">
                    Store a key
                  </Link>{" "}
                  to test the real one on PRs that change its code.
                </>
              )}
            </p>
          )}
          {r.verdict.access
            .filter((a) => a.real)
            .map((a) => (
              <p key={a.name}>
                <span className="font-medium">Real {a.about}</span> with the project's key: {a.why}.
              </p>
            ))}
        </Card>
      ) : null}
      {r.verdict?.problems.length ? (
        <Card className="mb-4 border-bad/40">
          <CardHeader title="Verdict rejected" description="The tester's verdict broke the rules, so the run counts as FAIL." />
          <ul className="list-disc px-8 py-3 text-body text-bad">
            {r.verdict.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Card>
      ) : null}

      {v?.goals && v.goals.length > 0 && (
        <Card className="mb-6">
          <CardHeader
            title="Issue goals"
            description={`${v.goals.filter((g) => g.result === "met").length} of ${v.goals.length} met, judged against what each linked issue asks for`}
          />
          <ul className="divide-y divide-border">
            {v.goals.map((g, i) => (
              <li key={i} className="flex gap-3 px-4 py-3">
                <span className="mt-0.5 shrink-0" aria-hidden>
                  {GOAL[g.result]}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    {issueLink(r.project.repo, g)}
                    <span className="ml-auto">
                      <Badge tone={GOAL_TONE[g.result]}>{g.result}</Badge>
                    </span>
                  </div>
                  <p className="mt-0.5 text-body font-medium">{g.goal}</p>
                  {g.observed && <p className="mt-1 max-w-3xl text-body text-muted-foreground">{g.observed}</p>}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {references.length > 0 && (
        <Card className="mb-6">
          <CardHeader
            title="Target images"
            description={
              targets.length
                ? `${targets.filter((x) => x.result === "met").length} of ${targets.length} matched: each image from the PR or its issues that shows the intended result, next to the same view in the copy`
                : "None of the images in the PR or its issues shows the intended result"
            }
          />
          <ul className="divide-y divide-border">
            {targets.map((x) => {
              const shot = (x.proof ?? []).find((f) => r.files.includes(f));
              const result = x.result ?? "blocked";
              return (
                <li key={x.image} className="px-4 py-3">
                  <div className="flex items-center gap-2">
                    <span aria-hidden>{GOAL[result]}</span>
                    <span className="text-body font-medium">From {!x.from || x.from === "PR" ? "the PR text" : x.from}</span>
                    <span className="ml-auto">
                      <Badge tone={GOAL_TONE[result]}>{result}</Badge>
                    </span>
                  </div>
                  {x.observed && <p className="mt-1 max-w-3xl text-body text-muted-foreground">{x.observed}</p>}
                  <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
                    {[
                      { label: "Target", file: r.files.includes(x.image) ? x.image : undefined },
                      { label: "The copy", file: shot },
                    ].map((s) => (
                      <figure key={s.label} className="min-w-0">
                        <figcaption className="mb-1 text-small text-muted-foreground">{s.label}</figcaption>
                        {s.file ? (
                          <a href={src(s.file)} target="_blank" rel="noreferrer">
                            <img src={src(s.file)} alt={`${s.label}: ${x.why}`} className="w-full rounded-md border border-border" />
                          </a>
                        ) : (
                          <p className="text-body text-muted-foreground">{s.label === "Target" ? "An image of a private issue, shown only to the tester" : "No picture"}</p>
                        )}
                      </figure>
                    ))}
                  </div>
                </li>
              );
            })}
            {references
              .filter((x) => !x.target)
              .map((x) => (
                <li key={x.image} className="flex gap-3 px-4 py-3">
                  {r.files.includes(x.image) && (
                    <a href={src(x.image)} target="_blank" rel="noreferrer" className="shrink-0">
                      <img src={src(x.image)} alt={x.why} className="h-12 w-20 rounded border border-border object-cover" />
                    </a>
                  )}
                  <p className="min-w-0 text-body text-muted-foreground">
                    No target, from {!x.from || x.from === "PR" ? "the PR text" : x.from}: {x.why}
                  </p>
                </li>
              ))}
          </ul>
        </Card>
      )}

      {/* While the run runs, its live checks come first; the recording joins them when the tester is done. */}
      {/* A run with merge conflicts tested nothing: no recording or checks to show. */}
      {!live && !conflict && recordingCard}

      {!conflict && (
        <Card className="mb-6">
          <CardHeader
            title="Checks"
            description={v ? checksSummary(v.checks, r.base_ref) : livePlan ? liveSummary(livePlan) : undefined}
          />
          {(!v || v.checks.length === 0) && livePlan ? (
            <LiveChecks progress={livePlan} />
          ) : !v || v.checks.length === 0 ? (
            <Empty>{live ? waitingText(r.status === "running" ? r.progress : null, r.status === "queued", r.waitingForChecks) : "No checks."}</Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-body">
                <thead className="text-left text-small text-muted-foreground">
                  <tr className="border-b border-border">
                    <th className="w-10 px-4 py-2" />
                    <th className="px-4 py-2 font-medium">Expected</th>
                    <th className="hidden px-4 py-2 font-medium sm:table-cell">Observed</th>
                  </tr>
                </thead>
                <tbody>
                  {v.checks.map((c, i) => (
                    <tr key={i} className="border-b border-border align-top last:border-0">
                      <td className="py-3 pr-0 pl-4 sm:pr-4">
                        <span className="flex h-6 items-center">{RESULT_ICON[c.result]}</span>
                      </td>
                      <td className="px-4 py-3 font-medium sm:w-[40%]">
                        {c.expect}
                        <div className="mt-1 text-small font-normal text-muted-foreground sm:hidden">{c.observed}</div>
                        {c.pre_existing && <OnBase base={r.base_ref} note={c.pre_existing} className="sm:hidden" />}
                      </td>
                      <td className="hidden px-4 py-3 text-muted-foreground sm:table-cell">
                        {c.observed}
                        {c.pre_existing && <OnBase base={r.base_ref} note={c.pre_existing} />}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {live && recordingCard}

      {flagShots.map((f) => (
        <Card key={f.flag} className="mb-6">
          <CardHeader title={<>Feature flag <Mono>{f.flag}</Mono> off and on</>} description="The same app with the flag off, where nothing of this pull request may show, and on." />
          <div className="grid grid-cols-2 gap-3 p-4 sm:gap-6">
            {f.states.map((st) => (
              <section key={st.state} className="min-w-0" aria-label={stateLabel(st.state)}>
                <h3 className="mb-3 flex items-center gap-2 text-body font-medium">
                  {st.result && <span className="flex h-6 items-center">{RESULT_ICON[st.result]}</span>}
                  <span className="min-w-0">{stateLabel(st.state)}</span>
                </h3>
                {st.files.length ? <ShotList shots={st.files.map(shotOf)} /> : <p className="text-body text-muted-foreground">No screenshot in this state.</p>}
              </section>
            ))}
          </div>
        </Card>
      ))}

      {sizeRows.length > 0 && (
        <Card className="mb-6">
          <CardHeader title="Screenshots by screen size" description={`${sizeRows.length} from the tester, each cut to the ${sizeRows[0]?.cuts.length ?? 0} screen sizes it showed at once. Select one to see it full screen.`} />
          <SizeShots rows={sizeRows} />
        </Card>
      )}

      {otherShots.length > 0 && (
        <Card className="mb-6">
          <CardHeader title={paired.size || sizeRows.length ? "Other screenshots" : "Screenshots"} description={`${otherShots.length} from the tester. Select one to see it full screen.`} />
          <ShotList shots={otherShots} className="p-4" />
        </Card>
      )}

      <Card>
        <CardHeader title="Log" />
        {live && !fullLog && logLines.length > 1 ? (
          <div className="flex items-center gap-4 p-4">
            <span className="min-w-0 flex-1 truncate font-mono text-small text-muted-foreground">{logLines.at(-1)}</span>
            <Button size="sm" variant="outline" onClick={() => setFullLog(true)}>
              Show all {logLines.length} lines
            </Button>
          </div>
        ) : (
          <div className="p-4">{r.log ? <Log text={r.log} /> : <span className="text-body text-muted-foreground">No log yet.</span>}</div>
        )}
      </Card>
    </>
  );
}
