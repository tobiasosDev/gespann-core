import { Timeline } from "../components/Timeline.tsx";
import { canRun } from "../api.ts";
import { ChevronLeft, ChevronRight, CircleDot, Database, ExternalLink, Flag, Image, ListChecks, Play, Plug, RotateCw, SquareTerminal } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { ago, api, attempt, changeLabel, duration, type Check, type Goal, type Progress, type Reference, type RunDetail } from "../api.ts";
import { LiveChecks, RESULT_ICON, StageStrip, waitingText } from "../components/Live.tsx";
import { type ProofShot, ProofShots, ProofStrip, sizeCell, thumbOf } from "../components/RunProof.tsx";
import { navigate, useResource, useTick } from "../live.ts";
import { cutsOf, sizeOfFile } from "../sizes.ts";
import { PageState } from "../components/states.tsx";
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
  return own.some((c) => c.result !== "not_applicable") ? "pass" : undefined;
}

/** 84.2 → "1:24". */
const minutes = (s: number) => {
  const t = Math.round(s);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
};
const GOAL_RESULT = { met: "pass", missed: "fail", blocked: "blocked" } as const;
const GOAL = { met: RESULT_ICON.pass, missed: RESULT_ICON.fail, blocked: RESULT_ICON.blocked };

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

/** The worst result of a list: a failure the PR caused, then a blocked one, else passed. */
function worst(results: (Check["result"] | undefined)[]): Check["result"] {
  return results.includes("fail") ? "fail" : results.includes("blocked") ? "blocked" : "pass";
}
const TONE = { pass: "text-ok", fail: "text-bad", blocked: "text-warn", not_applicable: "text-muted-foreground" } as const;

/** A failed check that fails the same way on the base branch. */
function OnBase({ base, note, className }: { base: string; note: string; className?: string }) {
  return (
    <div className={cn("mt-1.5 text-small font-normal text-muted-foreground", className)}>
      <Badge tone="warn">already on {base}</Badge> <span>{note}</span>
    </div>
  );
}

function IssueLink({ repo, goal }: { repo: string; goal: Goal }) {
  const url = issueUrl(repo, goal);
  const where = tracker(url);
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      {url ? (
        <a href={url} target="_blank" rel="noreferrer" className="truncate font-mono text-small text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
          {goal.issue}
        </a>
      ) : (
        <span className="truncate font-mono text-small text-muted-foreground">{goal.issue}</span>
      )}
      {where && <span className="shrink-0 text-small text-muted-foreground/70">{where}</span>}
    </span>
  );
}

/** One block of the report: a title with its count on the right, and its rows. */
function Section({ icon, title, count, tone, children }: { icon: ReactNode; title: string; count?: ReactNode; tone?: string; children?: ReactNode }) {
  return (
    <section className="border-t border-border py-3">
      <h2 className="flex items-center gap-2.5 py-1">
        <span className="text-muted-foreground" aria-hidden>
          {icon}
        </span>
        <span className="text-body font-semibold">{title}</span>
        {count !== undefined && <span className={cn("ml-auto text-small", tone ?? "text-muted-foreground")}>{count}</span>}
      </h2>
      {children && <div className="mt-1">{children}</div>}
    </section>
  );
}

/** A row of the report that shows its proof on the right when selected. */
function Row({ selected, onSelect, icon, children }: { selected: boolean; onSelect: () => void; icon: ReactNode; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={cn(
        "-mx-3 grid w-[calc(100%+1.5rem)] cursor-pointer grid-cols-[1rem_minmax(0,1fr)] gap-x-2.5 rounded-md px-3 py-2 text-left text-body transition-colors hover:bg-accent",
        selected && "bg-accent ring-1 ring-border ring-inset",
      )}
    >
      <span className="flex h-6 items-center">{icon}</span>
      <span className="min-w-0">{children}</span>
    </button>
  );
}

function Tab({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={on}
      onClick={onClick}
      className={cn("inline-flex h-8 cursor-pointer items-center gap-2 rounded-md px-3 text-body whitespace-nowrap", on ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground")}
    >
      {children}
    </button>
  );
}

/** What the report can select: each one shows its proof in the pane. */
type Item =
  | { key: string; kind: "target"; n: number; of: number; ref: Reference }
  | { key: string; kind: "goal"; n: number; of: number; goal: Goal }
  | { key: string; kind: "check"; n: number; of: number; check: Check }
  | { key: string; kind: "flag"; n: number; of: number; flag: string }
  | { key: string; kind: "shot"; n: number; of: number; file: string };

const KIND = { target: "Target image", goal: "Issue goal", check: "Check", flag: "Feature flag", shot: "Screenshot" } as const;
const itemLabel = (it: Item) => `${KIND[it.kind]} ${it.n} of ${it.of}`;

const runLive = (d: RunDetail) => d.status === "queued" || d.status === "running" || d.timingPending;

export function Run({ id }: { id: number }) {
  const { data: r } = useResource<RunDetail>(`/runs/${id}`, runLive);
  const [busy, setBusy] = useState(false);
  /** Why the server did not start the rerun (e.g. a fork head that waits for `/gespann test`). */
  const [rerunError, setRerunError] = useState<string | null>(null);
  const [fullLog, setFullLog] = useState(false);
  const [wholeTest, setWholeTest] = useState(false);
  // With the mirror, each screen size plays on its own; this shows the video with every size instead.
  const [together, setTogether] = useState(false);
  // The length of each video on screen, read from the file once it loads.
  const [lengths, setLengths] = useState<Record<string, number>>({});
  /** The row of the report whose proof the pane shows; null: the first that needs a look. */
  const [picked, setPicked] = useState<string | null>(null);
  const [tab, setTab] = useState<"shots" | "video" | null>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  useTick(r?.status === "running");
  if (!r) return <PageState path={`/runs/${id}`} what="the run" />;
  const v = r.verdict?.verdict ?? null;
  const src = (f: string) => `/proof/${r.token}/${encodeURIComponent(f)}`;
  const has = (f: string) => r.files.includes(f);
  // A cut-out of one screen size (`checkout.size-phone-s.png`) is shown with the file it was cut from.
  // The images of the PR and its issues (`reference-1.png`) show as targets, not among the tester's screenshots.
  const references = v?.references ?? [];
  const targets = references.filter((x) => x.target);
  // change.gif is the PR comment's sped-up GIF of the video, no screenshot.
  const images = r.files.filter((f) => /\.(png|jpe?g|gif|webp)$/i.test(f) && f !== "change.gif" && !sizeOfFile(f) && !/^(private-)?reference-\d+\./.test(f));
  const isImage = (f: string) => images.includes(f);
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
  const bySize = videoCuts.length > 0 && !together;
  const hasVideo = pair || !!video;
  const live = r.status === "queued" || r.status === "running";
  const livePlan = r.status === "running" && r.progress?.checks.length ? r.progress : null;
  const logLines = r.log.split("\n").filter(Boolean);
  const conflict = r.conflict ? (JSON.parse(r.conflict) as string[]) : null;
  const checks = v?.checks ?? [];
  const goals = v?.goals ?? [];
  const stateLabel = (st: State) => (st === "off" ? `Flag off: as on ${r.base_ref}` : "Flag on: with the change");
  // Per tested flag, the screenshots of its checks in each state, shown next to each other.
  const flagShots = (v?.flags ?? [])
    .filter((f) => f.tested)
    .map((f) => ({
      flag: f.flag,
      states: STATES.map((st) => ({
        state: st,
        result: stateResult(checks, st, f.flag),
        files: [...new Set(checks.filter((c) => c.flag === f.flag && c.state === st).flatMap((c) => c.proof ?? []))].filter(isImage),
      })),
    }))
    .filter((f) => f.states.some((st) => st.files.length));
  // Screenshots no check, goal or target names still show, each on its own.
  const named = new Set([...checks.flatMap((c) => c.proof ?? []), ...goals.flatMap((g) => g.proof ?? []), ...targets.flatMap((x) => x.proof ?? [])]);
  const loose = images.filter((f) => !named.has(f));

  const items: Item[] = [
    ...targets.map((ref, i) => ({ key: `target-${i}`, kind: "target" as const, n: i + 1, of: targets.length, ref })),
    ...goals.map((goal, i) => ({ key: `goal-${i}`, kind: "goal" as const, n: i + 1, of: goals.length, goal })),
    ...checks.map((check, i) => ({ key: `check-${i}`, kind: "check" as const, n: i + 1, of: checks.length, check })),
    ...flagShots.map((f, i) => ({ key: `flag-${i}`, kind: "flag" as const, n: i + 1, of: flagShots.length, flag: f.flag })),
    ...loose.map((file, i) => ({ key: `shot-${i}`, kind: "shot" as const, n: i + 1, of: loose.length, file })),
  ];
  /** The screenshots that prove an item, with what each one shows. */
  const proofOf = (it: Item): ProofShot[] => {
    const shot = (file: string, caption: string, result?: Check["result"]): ProofShot => ({ file, caption, ...(result ? { result } : {}) });
    if (it.kind === "check") return (it.check.proof ?? []).filter(isImage).map((f) => shot(f, it.check.expect, it.check.result));
    if (it.kind === "goal") return (it.goal.proof ?? []).filter(isImage).map((f) => shot(f, it.goal.goal, GOAL_RESULT[it.goal.result]));
    if (it.kind === "target") return (it.ref.proof ?? []).filter(isImage).map((f) => shot(f, "The copy", it.ref.result ? GOAL_RESULT[it.ref.result] : undefined));
    if (it.kind === "shot") return [shot(it.file, it.file)];
    return [];
  };
  const thumbFile = (it: Item): string | null => {
    if (it.kind === "target" && has(it.ref.image)) return it.ref.image;
    if (it.kind === "flag") return flagShots.find((f) => f.flag === it.flag)?.states.flatMap((s) => s.files)[0] ?? null;
    const first = proofOf(it)[0];
    return first ? thumbOf(r.files, first.file) : null;
  };
  const resultOf = (it: Item): Check["result"] | undefined =>
    it.kind === "check"
      ? it.check.result
      : it.kind === "goal"
        ? GOAL_RESULT[it.goal.result]
        : it.kind === "target"
          ? GOAL_RESULT[it.ref.result ?? "blocked"]
          : it.kind === "flag"
            ? worst(flagShots.find((f) => f.flag === it.flag)?.states.map((s) => s.result) ?? [])
            : undefined;
  const strip = items.flatMap((it) => {
    const t = thumbFile(it);
    const result = resultOf(it);
    return t ? [{ key: it.key, label: it.of > 1 ? `${KIND[it.kind]} ${it.n}` : KIND[it.kind], thumb: src(t), icon: result ? RESULT_ICON[result] : undefined }] : [];
  });
  // Without a choice, the pane opens on what needs a look: a failure the PR caused, then a blocked row, else the target.
  const firstLook =
    items.find((it) => resultOf(it) === "fail" && !(it.kind === "check" && it.check.pre_existing)) ??
    items.find((it) => resultOf(it) === "blocked") ??
    items.find((it) => it.kind === "target") ??
    items.find((it) => thumbFile(it)) ??
    items[0];
  const sel = items.find((it) => it.key === picked) ?? firstLook;
  const select = (key: string) => {
    setPicked(key);
    setTab("shots");
  };
  const at = sel ? items.indexOf(sel) : -1;
  const pane = tab ?? (strip.length || !hasVideo ? "shots" : "video");

  const playVideo = (file: string, className: string, poster = images[0] ? src(images[0]) : undefined) => (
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
  // The tab says how long the video is before it opens: the browser reads just the length of the file meanwhile.
  const lengthFile = video ?? (pair ? FLAG_CLIP.on : null);
  const videoLength = lengthFile ? (lengths[lengthFile] ?? lengths[videoCuts.at(-1)?.file ?? ""]) : undefined;

  const recording =
    pair && !video ? (
      <div className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2">
        {STATES.map((st) => {
          const result = stateResult(checks, st);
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
              {playVideo(file, "aspect-video max-h-[60vh] w-full rounded-md border border-border bg-stage object-contain", still ? src(still) : undefined)}
            </figure>
          );
        })}
      </div>
    ) : video && bySize ? (
      // Every size at the same height, each as wide as its shape needs; on a narrow screen they wrap. Largest first.
      <div className="flex flex-wrap items-start gap-3 p-4 sm:flex-nowrap">
        {[...videoCuts].reverse().map((c) => {
          // Before it plays, each size shows the first screenshot at that size.
          const still = images.map((f) => cutsOf(r.files, f).find((x) => x.size.id === c.size.id)).find(Boolean);
          return (
            <figure key={c.file} {...sizeCell(c.size)}>
              <figcaption className="mb-1.5 text-small leading-tight text-muted-foreground">
                <span className="block truncate font-medium text-foreground">{c.size.name}</span>
                <span className="block truncate font-mono">
                  {`${c.size.width}x${c.size.height}`}
                  {lengths[c.file] ? `, ${minutes(lengths[c.file] ?? 0)}` : ""}
                </span>
              </figcaption>
              {playVideo(c.file, "block h-auto max-h-[70vh] w-full rounded-md border border-border bg-stage object-contain", still ? src(still.file) : undefined)}
            </figure>
          );
        })}
      </div>
    ) : video ? (
      <div className="p-4">
        {/* Asks the browser to buffer the whole recording up front (7 minutes are about 1.5 MB): with only the
            metadata it fetches each spot on a seek. Smooth scrubbing also needs the keyframe every 5 s that
            videos_script (orchestrator/src/sandbox/scripts.rs) gives the recording. */}
        {playVideo(video, "max-h-[70vh] w-full rounded-md border border-border bg-stage object-contain")}
      </div>
    ) : null;

  const missing = r.media_cleared ? `The screenshots were deleted ${ago(r.media_cleared)}, after the pull request closed.` : "No screenshot for this one.";
  /** What the tester did and saw for the selected row, then its screenshots. */
  const focus = (it: Item) => {
    const result = resultOf(it);
    const shots = proofOf(it);
    const head = (title: ReactNode, body?: ReactNode) => (
      <div className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2.5">
        <span className="flex h-6 items-center">{result ? RESULT_ICON[result] : <Image className="size-4 text-muted-foreground" aria-hidden />}</span>
        <div className="min-w-0">
          <h3 className="text-body font-semibold">{title}</h3>
          {body}
        </div>
      </div>
    );
    if (it.kind === "flag") {
      const f = flagShots.find((x) => x.flag === it.flag);
      return (
        <>
          {head(
            <>
              Feature flag <Mono>{it.flag}</Mono> off and on
            </>,
            <p className="mt-1 text-body text-muted-foreground">The same app with the flag off, where nothing of this pull request may show, and on.</p>,
          )}
          {/* Off above on, each at the full width of the pane, so every screen size stays large enough to compare. */}
          <div className="mt-4 flex flex-col gap-6">
            {f?.states.map((st) => (
              <section key={st.state} className="min-w-0" aria-label={stateLabel(st.state)}>
                <h4 className="mb-2 flex items-center gap-2 text-body font-medium">
                  {st.result && <span className="flex h-6 items-center">{RESULT_ICON[st.result]}</span>}
                  <span className="min-w-0">{stateLabel(st.state)}</span>
                </h4>
                {st.files.length ? (
                  <ProofShots
                    shots={st.files.map((x) => {
                      const c = checks.find((k) => k.proof?.includes(x) && k.flag === it.flag && k.state === st.state);
                      return { file: x, caption: c?.expect ?? x, ...(c ? { result: c.result } : {}) };
                    })}
                    files={r.files}
                    src={src}
                    label={(s) => <p className="mb-1.5 text-small text-muted-foreground">{s.caption}</p>}
                  />
                ) : (
                  <p className="text-body text-muted-foreground">No screenshot in this state.</p>
                )}
              </section>
            ))}
          </div>
        </>
      );
    }
    if (it.kind === "target") {
      const x = it.ref;
      return (
        <>
          {head(`From ${!x.from || x.from === "PR" ? "the PR text" : x.from}`, x.observed && <p className="mt-1 max-w-[80ch] text-body text-muted-foreground">{x.observed}</p>)}
          <div className="mt-4">
            <p className="mb-1.5 text-small text-muted-foreground">
              <span className="font-medium text-foreground">Target</span> {x.why}
            </p>
            {has(x.image) ? (
              <a href={src(x.image)} target="_blank" rel="noreferrer">
                <img src={src(x.image)} alt={`Target: ${x.why}`} className="block max-h-[50vh] max-w-full rounded-md border border-border bg-mat p-1" />
              </a>
            ) : (
              <p className="text-body text-muted-foreground">An image of a private issue, shown only to the tester.</p>
            )}
          </div>
          <div className="mt-5">
            {shots.length ? (
              <ProofShots shots={shots} files={r.files} src={src} label={() => <p className="mb-1.5 text-small font-medium">The copy</p>} />
            ) : (
              <p className="text-body text-muted-foreground">{missing}</p>
            )}
          </div>
        </>
      );
    }
    const title = it.kind === "check" ? it.check.expect : it.kind === "goal" ? it.goal.goal : it.file;
    const body =
      it.kind === "check" ? (
        <>
          <p className="mt-1 max-w-[80ch] text-body text-muted-foreground">{it.check.observed}</p>
          {it.check.pre_existing && <OnBase base={r.base_ref} note={it.check.pre_existing} />}
        </>
      ) : it.kind === "goal" ? (
        <>
          <div className="mt-0.5">
            <IssueLink repo={r.project.repo} goal={it.goal} />
          </div>
          {it.goal.observed && <p className="mt-1 max-w-[80ch] text-body text-muted-foreground">{it.goal.observed}</p>}
        </>
      ) : undefined;
    return (
      <>
        {head(title, body)}
        <div className="mt-4">{shots.length ? <ProofShots shots={shots} files={r.files} src={src} /> : <p className="text-body text-muted-foreground">{missing}</p>}</div>
      </>
    );
  };

  const fakes = r.verdict?.access?.filter((a) => !a.real && !a.recorded) ?? [];
  const replays = r.verdict?.access?.filter((a) => !a.real && a.recorded) ?? [];
  const reals = r.verdict?.access?.filter((a) => a.real) ?? [];
  const failed = checks.filter((c) => c.result === "fail" && !c.pre_existing).length;
  const onBase = checks.filter((c) => c.result === "fail" && c.pre_existing).length;
  const blocked = checks.filter((c) => c.result === "blocked").length;
  const passed = checks.filter((c) => c.result === "pass").length;
  const checkCount = [`${passed} of ${checks.length} passed`, failed && `${failed} failed`, blocked && `${blocked} blocked`, onBase && `${onBase} already on ${r.base_ref}`].filter(Boolean).join(", ");
  // Below the two columns the pane sits under the report: a tap on a row scrolls to its proof.
  const rowOf = (it: Item) => ({
    selected: sel?.key === it.key,
    onSelect: () => {
      select(it.key);
      if (!matchMedia("(min-width: 80rem)").matches) {
        const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
        requestAnimationFrame(() => paneRef.current?.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" }));
      }
    },
  });
  const fromLabel = (x: Reference) => (!x.from || x.from === "PR" ? "the PR text" : x.from);

  const report = (
    <div className="min-w-0">
      {v?.summary && <p className="mb-4 text-body">{v.summary}</p>}

      {references.length > 0 && (
        <Section
          icon={<Image className="size-4" />}
          title={targets.length === 1 ? "Target image" : "Target images"}
          count={targets.length ? `${targets.filter((x) => x.result === "met").length} of ${targets.length} matched` : "none is a target"}
          tone={targets.length ? TONE[worst(targets.map((x) => GOAL_RESULT[x.result ?? "blocked"]))] : undefined}
        >
          {items.map((it) =>
            it.kind === "target" ? (
              <Row key={it.key} icon={GOAL[it.ref.result ?? "blocked"]} {...rowOf(it)}>
                From {fromLabel(it.ref)}
                {it.ref.result !== "met" && it.ref.observed && <span className="mt-0.5 block text-small text-muted-foreground">{it.ref.observed}</span>}
              </Row>
            ) : null,
          )}
          {references
            .filter((x) => !x.target)
            .map((x) => (
              <p key={x.image} className="py-1.5 pl-[1.625rem] text-small text-muted-foreground">
                {has(x.image) ? (
                  <a href={src(x.image)} target="_blank" rel="noreferrer" className="underline-offset-2 hover:text-foreground hover:underline">
                    Image from {fromLabel(x)}
                  </a>
                ) : (
                  <>Image from {fromLabel(x)}</>
                )}
                , no target: {x.why}
              </p>
            ))}
        </Section>
      )}

      <Section
        icon={<CircleDot className="size-4" />}
        title="Issue goals"
        count={goals.length ? `${goals.filter((g) => g.result === "met").length} of ${goals.length} met` : "no linked issue"}
        tone={goals.length ? TONE[worst(goals.map((g) => GOAL_RESULT[g.result]))] : undefined}
      >
        {goals.length > 0 &&
          items.map((it) =>
            it.kind === "goal" ? (
              <Row key={it.key} icon={GOAL[it.goal.result]} {...rowOf(it)}>
                <span className="block font-mono text-small text-muted-foreground">{it.goal.issue}</span>
                {it.goal.goal}
              </Row>
            ) : null,
          )}
      </Section>

      <Section
        icon={<ListChecks className="size-4" />}
        title="Checks"
        count={checks.length ? checkCount : "none"}
        tone={checks.length ? TONE[worst(checks.map((c) => (c.pre_existing ? "pass" : c.result)))] : undefined}
      >
        {checks.length > 0 &&
          items.map((it) =>
            it.kind === "check" ? (
              <Row key={it.key} icon={RESULT_ICON[it.check.result]} {...rowOf(it)}>
                {it.check.expect}
                {/* What went wrong stays visible; for a pass the expectation says enough. */}
                {it.check.result !== "pass" && <span className="mt-0.5 block text-small text-muted-foreground">{it.check.observed}</span>}
                {it.check.pre_existing && <OnBase base={r.base_ref} note={it.check.pre_existing} />}
              </Row>
            ) : null,
          )}
      </Section>

      {flagShots.length > 0 && (
        <Section icon={<Flag className="size-4" />} title={flagShots.length === 1 ? "Feature flag" : "Feature flags"} count={`${flagShots.length} tested off and on`}>
          {items.map((it) => {
            if (it.kind !== "flag") return null;
            const result = resultOf(it);
            return (
              <Row key={it.key} icon={result ? RESULT_ICON[result] : null} {...rowOf(it)}>
                <Mono>{it.flag}</Mono> off and on
              </Row>
            );
          })}
        </Section>
      )}

      {/* Flags never switched on, without a valid exception: they keep the run from passing (untestedFlags in src/verify/verdict.ts). */}
      {v?.untestedFlags?.length ? (
        <Section icon={<Flag className="size-4" />} title={v.untestedFlags.length === 1 ? "Feature flag never switched on" : "Feature flags never switched on"} count="blocks the result">
          {v.untestedFlags.map((flag) => (
            <p key={flag} className="pb-1 pl-6.5 text-small">
              <Mono>{flag}</Mono>: {v.flags?.find((f) => f.flag === flag)?.why ?? "not tested"}.{" "}
              <span className="text-muted-foreground">Missing in the test copy: add a flags.switch command to the recipe that switches {flag} on the copy.</span>
            </p>
          ))}
        </Section>
      ) : null}

      {r.verdict?.flagNotes?.length ? (
        <Section icon={<Flag className="size-4" />} title={r.verdict.flagNotes.length === 1 ? "Note on feature flags" : "Notes on feature flags"} count="does not change the result">
          {r.verdict.flagNotes.map((n) => (
            <p key={n} className="pb-1 pl-6.5 text-small text-muted-foreground">
              {n}
            </p>
          ))}
        </Section>
      ) : null}

      {loose.length > 0 && (
        <Section icon={<Image className="size-4" />} title="Other screenshots" count={loose.length}>
          {items.map((it) =>
            it.kind === "shot" ? (
              <Row key={it.key} icon={<Image className="size-4 text-muted-foreground" aria-hidden />} {...rowOf(it)}>
                <span className="font-mono text-small">{it.file}</span>
              </Row>
            ) : null,
          )}
        </Section>
      )}

      {r.verdict?.access?.length ? (
        <Section icon={<Plug className="size-4" />} title="Outside services" count={fakes.length ? `${fakes.length} of ${r.verdict.access.length} faked` : replays.length ? "none faked" : "all real"} tone={fakes.length ? "text-warn" : "text-ok"}>
          {fakes.length > 0 && (
            <p className="pb-1 pl-[1.625rem] text-small text-muted-foreground">
              {fakes.map((a) => a.about).join(", ")}.{" "}
              {r.fork ? (
                <>The PR comes from a fork, and gespann never hands the project's keys to code from a fork.</>
              ) : r.role !== "manage" ? "Ask a project manager to store a key." : (
                <>
                  <Link to={`/projects/${r.project.id}/setup?access=${fakes[0]?.name ?? ""}`} className="text-info hover:underline">
                    Store a key
                  </Link>{" "}
                  to test the real one.
                </>
              )}
            </p>
          )}
          {replays.map((a) => (
            <p key={a.name} className="pb-1 pl-[1.625rem] text-small text-muted-foreground">
              <span className="text-foreground">Recorded answers of {a.about}</span>, replayed by gespann's recording proxy: {a.why}.
            </p>
          ))}
          {reals.map((a) => (
            <p key={a.name} className="pb-1 pl-[1.625rem] text-small text-muted-foreground">
              <span className="text-foreground">Real {a.about}</span> with the project's key: {a.why}.
            </p>
          ))}
        </Section>
      ) : null}

      {r.verdict?.data?.length ? (
        <Section icon={<Database className="size-4" />} title="Data set up for this test" count={r.verdict.data.length} tone="text-warn">
          <p className="pb-1 pl-[1.625rem] text-small text-muted-foreground">
            gespann wrote {r.verdict.data.length === 1 ? "this record" : "these records"} straight into the copy, because no user can create {r.verdict.data.length === 1 ? "it" : "them"} there during a test. Checks on {r.verdict.data.length === 1 ? "it" : "them"} show how the app treats such data, not how it comes about.
          </p>
          {r.verdict.data.map((d) => (
            <p key={`${d.what}|${d.source}`} className="pb-1 pl-[1.625rem] text-small text-muted-foreground">
              <span className="text-foreground">{d.what}</span> <span className="font-mono">{d.source}</span>
            </p>
          ))}
        </Section>
      ) : null}

      {/* The log is for digging; a run without a verdict opens it, since it says why. */}
      <details className="group border-t border-border" open={!v}>
        <summary className="flex cursor-pointer list-none items-center gap-2.5 py-3 text-body text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
          <SquareTerminal className="size-4" aria-hidden />
          <span>Log</span>
          <span className="font-mono text-small">{logLines.length} lines</span>
          <ChevronRight className="ml-auto size-4 transition-transform group-open:rotate-90" aria-hidden />
        </summary>
        <div className="pb-2">{r.log ? <Log text={r.log} /> : <span className="text-body text-muted-foreground">No log yet.</span>}</div>
      </details>
    </div>
  );

  const proofPane = (
    <Card ref={paneRef} className="min-w-0 scroll-mt-4 xl:sticky xl:top-6">
      <p className="px-3 pt-3 text-small text-muted-foreground">Screenshots and recordings can show credentials visible on the test screen.</p>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
        <div role="tablist" aria-label="Proof" className="flex gap-1">
          <Tab on={pane === "shots"} onClick={() => setTab("shots")}>
            <Image className="size-4" aria-hidden /> Screenshots <span className="font-mono text-small text-muted-foreground">{strip.length}</span>
          </Tab>
          {hasVideo && (
            <Tab on={pane === "video"} onClick={() => setTab("video")}>
              {lengthFile && !lengths[lengthFile] && pane !== "video" && (
                <video
                  hidden
                  preload="metadata"
                  src={src(lengthFile)}
                  onLoadedMetadata={(e) => {
                    const d = e.currentTarget.duration;
                    if (Number.isFinite(d)) setLengths((l) => ({ ...l, [lengthFile]: d }));
                  }}
                />
              )}
              <Play className="size-4" aria-hidden /> Recording
              {videoLength ? <span className="font-mono text-small text-muted-foreground">{minutes(videoLength)}</span> : null}
            </Tab>
          )}
        </div>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {pane === "shots" && sel && items.length > 1 ? (
            <>
              <span className="text-small whitespace-nowrap text-muted-foreground">{itemLabel(sel)}</span>
              <Button size="sm" variant="outline" aria-label="Previous" className="w-8 px-0" onClick={() => select(items[(at - 1 + items.length) % items.length]?.key ?? sel.key)}>
                <ChevronLeft className="size-4" />
              </Button>
              <Button size="sm" variant="outline" aria-label="Next" className="w-8 px-0" onClick={() => select(items[(at + 1) % items.length]?.key ?? sel.key)}>
                <ChevronRight className="size-4" />
              </Button>
            </>
          ) : pane === "video" ? (
            <>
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
            </>
          ) : null}
        </div>
      </div>
      {!!r.sizeVideoNotices?.length && (
        <ul aria-label="Screen-size videos" className="space-y-1 border-b border-border px-4 py-2 text-small text-muted-foreground">
          {r.sizeVideoNotices.map((notice) => <li key={notice}>{notice}</li>)}
        </ul>
      )}
      {pane === "video" ? (
        recording
      ) : sel ? (
        <>
          <div className="p-4 sm:p-5">{focus(sel)}</div>
          {strip.length > 1 && <ProofStrip items={strip} selected={sel.key} onSelect={select} />}
        </>
      ) : (
        <Empty>{r.media_cleared ? `The recording and screenshots were deleted ${ago(r.media_cleared)}, after the pull request closed.` : "This run has no screenshots. The log says why."}</Empty>
      )}
    </Card>
  );

  return (
    <>
      <div className="text-small text-muted-foreground">
        <Link to={`/projects/${r.project.id}/runs`} className="hover:text-foreground">
          {r.project.repo}
        </Link>{" "}
        / runs / {r.id}
      </div>
      <div className="mt-1 flex flex-wrap items-start gap-x-4 gap-y-3">
        <h1 className="max-w-[72ch] min-w-0 text-title font-semibold">
          <Mono className="text-title font-normal text-muted-foreground">{changeLabel(r)}</Mono> {r.title}
        </h1>
        <span className="-mt-0.5">
          <RunStatus run={r} verdict />
        </span>
        <div className="ml-auto flex gap-2">
          {!r.project.source && (
            <LinkButton href={`https://github.com/${r.project.repo}/pull/${r.pr}`} target="_blank" rel="noreferrer" variant="outline" size="sm">
              Pull request <ExternalLink className="size-3.5" />
            </LinkButton>
          )}
          {!live && !canRun(r.role) && <span className="text-small text-muted-foreground">GitHub write access is required to rerun.</span>}
          {!live && canRun(r.role) && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                setRerunError(null);
                void attempt(api<{ runId: number }>(`/runs/${r.id}/rerun`, {})).then((n) => {
                  setBusy(false);
                  if (n.error !== undefined) setRerunError(n.error);
                  else navigate(`/runs/${n.value.runId}`);
                }).catch(reportError);
              }}
            >
              <RotateCw className="size-3.5" /> Rerun
            </Button>
          )}
        </div>
      </div>
      <dl className="mt-2 mb-6 flex flex-wrap gap-x-6 gap-y-1 text-small text-muted-foreground">
        {[
          ["Head", r.head.slice(0, 12)],
          ["Base", `${r.base_ref} @ ${r.base.slice(0, 7)}`],
          [live ? "Running for" : "Took", duration(r.started, r.finished)],
          ["Started", ago(r.started ?? r.created)],
        ].map(([k, val]) => (
          <div key={k} className="flex gap-1.5 whitespace-nowrap">
            <dt>{k}</dt>
            <dd className="font-mono text-foreground">{val}</dd>
          </div>
        ))}
      </dl>
      {rerunError && (
        <p role="alert" className="mb-4 text-body text-bad">
          {rerunError}
        </p>
      )}

      <Timeline spans={r.spans ?? []} />
      {live && <StageStrip progress={r.status === "running" ? r.progress : null} queued={r.status === "queued"} checks={r.waitingForChecks} />}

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
      {r.tracker_notice && (
        <Card className="mb-4 px-4 py-3 text-body">{r.tracker_notice}</Card>
      )}
      {r.access_mode === "legacy-worker" && (
        <Card className="mb-4 border-warn/40 px-4 py-3 text-body">
          Key rules from the pull request applied to this run: the worker that ran it is older than the server, so the pull request's own recipe decided which stored keys it used and where they went. This stays so until the worker is upgraded.
        </Card>
      )}
      {r.error && <Log text={r.error} className="mb-4 border-bad/40 text-bad" />}
      {r.publicationError && <Log text={r.publicationError} className="mb-4 border-bad/40 text-bad" />}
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

      {live || conflict || (!v && !r.files.length) ? (
        // While the run runs, its plan fills in live; a run with merge conflicts, or one that broke off before a verdict,
        // tested nothing. None of them has proof to show, so the log says the rest.
        <>
          {live && (
            <Card className="mb-6">
              <CardHeader title="Checks" description={livePlan ? liveSummary(livePlan) : undefined} />
              {livePlan ? <LiveChecks progress={livePlan} /> : <Empty>{waitingText(r.status === "running" ? r.progress : null, r.status === "queued", r.waitingForChecks)}</Empty>}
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
      ) : (
        // The report on the left answers what was tested and how it went; the pane on the right shows the proof of one row.
        <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(24rem,34rem)_minmax(0,1fr)]">
          {report}
          {proofPane}
        </div>
      )}
    </>
  );
}
