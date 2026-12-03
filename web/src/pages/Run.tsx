import { Check as CheckIcon, Database, ExternalLink, Link2, Plug, RotateCw } from "lucide-react";
import { type MouseEvent, type ReactNode, useState } from "react";
import { ago, api, attempt, changeLabel, duration, type Check, type Goal, type Progress, type Reference, type RunDetail } from "../api.ts";
import { LiveChecks, RESULT_ICON, StageStrip, waitingText } from "../components/Live.tsx";
import { MissingProof, type ProofShot, ProofPreview, ProofShots, sizeCell } from "../components/RunProof.tsx";
import { Timeline } from "../components/Timeline.tsx";
import { PageState } from "../components/states.tsx";
import { Button, Card, CardHeader, Empty, Fold, LinkButton, Log, Mono, Notice, Section, VerdictBand } from "../components/ui.tsx";
import { cn } from "../cn.ts";
import { navigate, setHash, useHash, useResource, useTick } from "../live.ts";
import { Link } from "../nav.tsx";
import { type Action, bandOf, ERROR_STEPS } from "../run-state.ts";
import { cutsOf, sizeOfFile } from "../sizes.ts";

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

function IssueLink({ repo, goal }: { repo: string; goal: Goal }) {
  const url = issueUrl(repo, goal);
  const where = tracker(url);
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      {url ? (
        <a href={url} target="_blank" rel="noreferrer" className="truncate font-mono text-small underline-offset-2 hover:text-foreground hover:underline">
          {goal.issue}
        </a>
      ) : (
        <span className="truncate font-mono text-small">{goal.issue}</span>
      )}
      {where && <span className="shrink-0 text-small">{where}</span>}
    </span>
  );
}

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

/** Where an item of the report goes, in the order a person reads them. */
type Group = "fail" | "blocked" | "base" | "pass" | "na";
const RANK: Record<Group, number> = { fail: 0, blocked: 1, base: 2, pass: 3, na: 4 };

/** One thing the tester judged, with its own address on the page (`#check-5`). */
interface Item {
  /** The element id and the link's fragment. */
  key: string;
  kind: "target" | "goal" | "check";
  /** "Check 5 of 30". */
  label: string;
  group: Group;
  result: Check["result"];
  title: string;
  observed?: string;
  check?: Check;
  goal?: Goal;
  ref?: Reference;
  /** The files the tester cited as proof. */
  proof: string[];
}

/**
 * The ref of the one thing a link points to (`#check-5`): it opens the fold around or inside it and brings it
 * into view, on load and on every new link. A ref, so it runs once per element the link lands on.
 */
function bringIntoView(el: HTMLElement | null) {
  if (!el) return;
  const fold = el.closest("details") ?? el.querySelector<HTMLDetailsElement>(":scope > details");
  if (fold && !fold.open) fold.open = true;
  const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
  requestAnimationFrame(() => {
    el.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
    // Focus lands on it for keyboard and screen-reader users, without leaving a tab stop behind.
    el.setAttribute("tabindex", "-1");
    el.addEventListener("blur", () => el.removeAttribute("tabindex"), { once: true });
    el.focus({ preventScroll: true });
  });
}
const aim = (hash: string, key: string) => (hash === key ? bringIntoView : undefined);

/** Drops the fragment without a jump, e.g. when the fold a link opened is closed again. */
function clearHash() {
  const old = location.href;
  history.replaceState(null, "", location.pathname + location.search);
  window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL: old, newURL: location.href }));
}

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
  /** The passed checks' fold; null until someone opens or closes it, or a link points into it. */
  const [passOpen, setPassOpen] = useState<boolean | null>(null);
  /** The item whose link was just copied, for the button's confirmation. */
  const [copied, setCopied] = useState<string | null>(null);
  const hash = useHash();
  useTick(r?.status === "running");

  if (!r) return <PageState path={`/runs/${id}`} what="the run" />;
  const band = bandOf(r);
  const v = r.verdict?.verdict ?? null;
  const src = (f: string) => `/proof/${r.token}/${encodeURIComponent(f)}`;
  const has = (f: string) => r.files.includes(f);
  // A cut-out of one screen size (`checkout.size-phone-s.png`) is shown with the file it was cut from.
  // The images of the PR and its issues (`reference-1.png`) show as targets, not among the tester's screenshots.
  const references = v?.references ?? [];
  const targets = references.filter((x) => x.target);
  // change.gif is the PR comment's sped-up GIF of the video, no screenshot.
  const isImageName = (f: string) => /\.(png|jpe?g|gif|webp)$/i.test(f);
  const images = r.files.filter((f) => isImageName(f) && f !== "change.gif" && !sizeOfFile(f) && !/^(private-)?reference-\d+\./.test(f));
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
  const fromLabel = (x: Reference) => (!x.from || x.from === "PR" ? "the PR text" : x.from);

  const items: Item[] = [
    ...targets.map((ref, i): Item => {
      const result = GOAL_RESULT[ref.result ?? "blocked"];
      return { key: `target-${i + 1}`, kind: "target", label: targets.length > 1 ? `Target image ${i + 1} of ${targets.length}` : "Target image", group: result, result, title: `Looks like the image in ${fromLabel(ref)}`, observed: ref.observed, ref, proof: ref.proof ?? [] };
    }),
    ...goals.map((goal, i): Item => {
      const result = GOAL_RESULT[goal.result];
      return { key: `goal-${i + 1}`, kind: "goal", label: goals.length > 1 ? `Issue goal ${i + 1} of ${goals.length}` : "Issue goal", group: result, result, title: goal.goal, observed: goal.observed, goal, proof: goal.proof ?? [] };
    }),
    ...checks.map((check, i): Item => {
      const group: Group = check.result === "fail" ? (check.pre_existing ? "base" : "fail") : check.result === "blocked" ? "blocked" : check.result === "pass" ? "pass" : "na";
      return { key: `check-${i + 1}`, kind: "check", label: `Check ${i + 1} of ${checks.length}`, group, result: check.result, title: check.expect, observed: check.observed, check, proof: check.proof ?? [] };
    }),
  ];
  // Stable within a group: the tester's order, targets and goals before checks.
  const ordered = [...items].sort((a, b) => RANK[a.group] - RANK[b.group]);
  const of = (g: Group) => ordered.filter((it) => it.group === g);
  const failed = of("fail");
  const blocked = of("blocked");
  const onBase = of("base");
  const look = [...failed, ...blocked, ...onBase];
  const passed = [...of("pass"), ...of("na")];
  // A long list keeps each card short: a smaller screenshot beside it, the full size one click away.
  const many = look.length >= 6;
  // With nothing to look at, the passes are the report: they open by themselves. A link to one opens them too.
  const linkedPass = passed.some((it) => it.key === hash);
  const passShown = linkedPass || (passOpen ?? look.length === 0);

  /** The screenshots that prove an item, with what each one shows. */
  const shotsOf = (it: Item): ProofShot[] => it.proof.filter(isImage).map((f) => ({ file: f, caption: it.title, result: it.result }));
  const lost = (it: Item) => it.proof.filter((f) => isImageName(f) && !has(f));
  const missingText = (it: Item) =>
    r.media_cleared
      ? `The screenshots were deleted ${ago(r.media_cleared)}, after the pull request closed. The result stands.`
      : lost(it).length
        ? `The screenshot ${lost(it)[0]} could not be shown. The tester's finding stands without it.`
        : "The tester saved no screenshot for this one.";

  const startRerun = () => {
    setBusy(true);
    setRerunError(null);
    void attempt(api<{ runId: number }>(`/runs/${r.id}/rerun`, {}))
      .then((n) => {
        setBusy(false);
        if (n.error !== undefined) setRerunError(n.error);
        else navigate(`/runs/${n.value.runId}`);
      })
      .catch(reportError);
  };
  const internal = (to: string) => ({
    href: to,
    onClick: (e: MouseEvent) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      navigate(to);
    },
  });
  const control = (a: Action, primary: boolean) => {
    const variant = primary ? "default" : "outline";
    if (a.kind === "pr")
      return (
        <LinkButton key="pr" href={`https://github.com/${r.project.repo}/pull/${r.pr}`} target="_blank" rel="noreferrer" variant={variant}>
          {a.label} <ExternalLink className="size-4" aria-hidden />
        </LinkButton>
      );
    if (a.kind === "setup")
      return (
        <LinkButton key="setup" variant={variant} {...internal(`/projects/${r.project.id}/setup${a.access ? `?access=${encodeURIComponent(a.access)}` : ""}`)}>
          {a.label}
        </LinkButton>
      );
    if (a.kind === "run")
      return (
        <LinkButton key="run" variant={variant} {...internal(`/runs/${a.id}`)}>
          {a.label}
        </LinkButton>
      );
    return (
      <Button key="rerun" variant={variant} disabled={busy} onClick={startRerun}>
        <RotateCw className="size-4" aria-hidden /> {busy ? "Starting…" : a.label}
      </Button>
    );
  };
  const actions = [...(band.primary ? [control(band.primary, true)] : []), ...band.secondary.map((a) => control(a, false))];

  const copyLink = (it: { key: string; label: string }) => (
    <Button
      variant="ghost"
      size="icon-sm"
      className="shrink-0 print:hidden"
      aria-label={copied === it.key ? `Link to ${it.label} copied` : `Copy link to ${it.label}`}
      title="Copy a link to this one"
      onClick={() => {
        const url = `${location.origin}${location.pathname}#${it.key}`;
        setHash(it.key);
        void navigator.clipboard?.writeText(url).then(
          () => setCopied(it.key),
          () => setCopied(null),
        );
      }}
    >
      {copied === it.key ? <CheckIcon className="size-4 text-ok" aria-hidden /> : <Link2 className="size-4" aria-hidden />}
    </Button>
  );

  /** What the item is, under its title: what the tester saw and why it counts the way it does. */
  const details = (it: Item) => (
    <>
      {it.goal && (
        <p className="text-small text-muted-foreground">
          <IssueLink repo={r.project.repo} goal={it.goal} />
        </p>
      )}
      {it.observed && <p className="mt-1 text-body break-words text-muted-foreground">{it.observed}</p>}
      {it.check?.fix && it.group === "blocked" && (
        <p className="mt-2 text-body break-words">
          <span className="font-semibold">The copy lacked:</span> {it.check.fix}
        </p>
      )}
      {it.check?.pre_existing && (
        <p className="mt-2 text-body break-words">
          <span className="font-semibold">Same on {r.base_ref}:</span> {it.check.pre_existing}
        </p>
      )}
      {it.ref && (
        <p className="mt-2 text-body break-words">
          <span className="font-semibold">Target:</span> {it.ref.why}
        </p>
      )}
    </>
  );

  /** The proof beside an item: its screenshot on the mat, or a frame that says why there is none. */
  const proofOf = (it: Item, compact = false) => {
    const shots = shotsOf(it);
    const target = it.ref && has(it.ref.image) ? it.ref.image : null;
    const all: ProofShot[] = [...(target && it.ref ? [{ file: target, caption: `Target: ${it.ref.why}` }] : []), ...shots];
    if (!compact && it.ref) {
      return (
        <div className="grid grid-cols-2 gap-3">
          <div className="min-w-0">
            <p className="mb-1.5 text-small font-medium">Target</p>
            {target ? <ProofPreview shots={all} files={r.files} src={src} /> : <MissingProof>An image of a private issue, shown only to the tester.</MissingProof>}
          </div>
          <div className="min-w-0">
            <p className="mb-1.5 text-small font-medium">The copy</p>
            {shots.length ? <ProofPreview shots={shots} files={r.files} src={src} /> : <MissingProof>{missingText(it)}</MissingProof>}
          </div>
        </div>
      );
    }
    if (!all.length) return <MissingProof compact={compact}>{missingText(it)}</MissingProof>;
    return (
      <>
        <ProofPreview shots={all} files={r.files} src={src} compact={compact} />
        {!compact && lost(it).length > 0 && !r.media_cleared && (
          <p className="mt-1.5 text-small text-muted-foreground">{lost(it).length === 1 ? "1 screenshot" : `${lost(it).length} screenshots`} could not be shown.</p>
        )}
      </>
    );
  };

  /** A check that needs a look: what it expected and saw on the left, its proof on the right. */
  const card = (it: Item) => (
    <article
      key={it.key}
      id={it.key}
      ref={aim(hash, it.key)}
      aria-labelledby={`${it.key}-title`}
      className={cn("scroll-mt-4 rounded-lg border border-border bg-card focus:outline-none", hash === it.key && "ring-2 ring-info")}
    >
      <div className={cn("grid gap-4 p-4 sm:p-5", many ? "lg:grid-cols-[minmax(0,1fr)_16rem]" : "lg:grid-cols-[minmax(0,1fr)_minmax(15rem,24rem)]")}>
        <div className="min-w-0">
          <div className="grid grid-cols-[1rem_minmax(0,1fr)_auto] items-start gap-x-2.5">
            <span className="flex h-6 items-center">{RESULT_ICON[it.result]}</span>
            <div className="min-w-0">
              <p className="text-small text-muted-foreground">{it.label}</p>
              <h3 id={`${it.key}-title`} className="text-body font-semibold break-words">
                {it.title}
              </h3>
            </div>
            {copyLink(it)}
          </div>
          <div className="mt-1 pl-6.5">{details(it)}</div>
        </div>
        <div className="min-w-0">{proofOf(it)}</div>
      </div>
    </article>
  );

  const group = (title: string, list: Item[], description?: string) =>
    list.length > 0 && (
      <Section title={`${title} (${list.length})`} description={description}>
        <div className="flex flex-col gap-3">{list.map(card)}</div>
      </Section>
    );

  function playVideo(file: string, className: string, poster = images[0] ? src(images[0]) : undefined) {
    return (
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
  }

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
  const videoLength = video ? (lengths[video] ?? lengths[videoCuts.at(-1)?.file ?? ""]) : pair ? lengths[FLAG_CLIP.on] : undefined;

  const recordingSection = hasVideo && (
    <Section
      title="Recording"
      description={short && !wholeTest ? `The part of the test that shows the change${videoLength ? `, ${minutes(videoLength)}` : ""}.` : `The whole test${videoLength ? `, ${minutes(videoLength)}` : ""}.`}
      action={
        (videoCuts.length > 1 || (short && whole)) && (
          <div className="flex flex-wrap gap-2 print:hidden">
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
        )
      }
    >
      <Card className="min-w-0">
        {!!r.sizeVideoNotices?.length && (
          <ul aria-label="Screen-size videos" className="space-y-1 border-b border-border px-4 py-2 text-small text-muted-foreground">
            {r.sizeVideoNotices.map((notice) => (
              <li key={notice}>{notice}</li>
            ))}
          </ul>
        )}
        {recording}
      </Card>
    </Section>
  );

  const passedTitle = (() => {
    const p = passed.filter((it) => it.group === "pass");
    const na = passed.length - p.length;
    const nChecks = p.filter((it) => it.kind === "check").length;
    const nOther = p.length - nChecks;
    return [nChecks && `${nChecks} passed ${nChecks === 1 ? "check" : "checks"}`, nOther && `${nOther} met ${nOther === 1 ? "goal or target" : "goals and targets"}`, na && `${na} did not apply`].filter(Boolean).join(", ");
  })();

  const passedFold = passed.length > 0 && (
    <Fold
      id="passed"
      title={passedTitle}
      meta={passShown ? undefined : "Show"}
      open={passShown}
      onOpenChange={(next) => {
        setPassOpen(next);
        if (!next && linkedPass) clearHash();
      }}
    >
      <ul className="divide-y divide-border">
        {passed.map((it) => (
          <li
            key={it.key}
            id={it.key}
            ref={aim(hash, it.key)}
                  className={cn("grid scroll-mt-4 grid-cols-[1rem_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 px-4 py-3 focus:outline-none sm:grid-cols-[1rem_minmax(0,1fr)_8rem_auto]", hash === it.key && "bg-accent")}
          >
            <span className="flex h-6 items-center">{RESULT_ICON[it.result]}</span>
            <div className="min-w-0">
              <p className="text-small text-muted-foreground">{it.label}</p>
              <p className="text-body break-words">{it.title}</p>
              {it.goal && (
                <p className="text-small text-muted-foreground">
                  <IssueLink repo={r.project.repo} goal={it.goal} />
                </p>
              )}
              {it.result !== "pass" && it.observed && <p className="mt-0.5 text-small break-words text-muted-foreground">{it.observed}</p>}
            </div>
            <div className="col-start-2 row-start-2 w-32 sm:col-start-3 sm:row-start-1 sm:w-auto">{proofOf(it, true)}</div>
            <div className="col-start-3 row-start-1 sm:col-start-4">{copyLink(it)}</div>
          </li>
        ))}
      </ul>
    </Fold>
  );

  /** With many to look at, a short index first: each one a link to its card. */
  const index = many && (
    <nav aria-label="What needs a look" className="rounded-lg border border-border bg-card px-4 py-3 print:hidden">
      <p className="mb-2 text-small text-muted-foreground">{look.length} need a look. Jump to one:</p>
      <ol className="grid gap-x-6 gap-y-1 md:grid-cols-2">
        {look.map((it) => (
          <li key={it.key} className="min-w-0">
            <a href={`#${it.key}`} className="grid min-h-8 grid-cols-[1rem_minmax(0,1fr)] items-start gap-x-2 rounded-md py-1 text-body underline-offset-2 hover:underline">
              <span className="flex h-6 items-center">{RESULT_ICON[it.result]}</span>
              <span className="line-clamp-2 break-words">{it.title}</span>
            </a>
          </li>
        ))}
      </ol>
    </nav>
  );

  const fakes = r.verdict?.access?.filter((a) => !a.real && !a.recorded) ?? [];
  const replays = r.verdict?.access?.filter((a) => !a.real && a.recorded) ?? [];
  const reals = r.verdict?.access?.filter((a) => a.real) ?? [];
  const access = r.verdict?.access ?? [];
  const data = r.verdict?.data ?? [];
  const otherImages = references.filter((x) => !x.target);

  const copySetup = (access.length > 0 || data.length > 0) && (
    <Section title="How the copy was set up" description="What stood in for outside services, and data gespann wrote so the tester could reach the change.">
      <Card className="divide-y divide-border">
        {access.length > 0 && (
          <div className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2.5 px-4 py-3">
            <Plug className="mt-1 size-4 text-muted-foreground" aria-hidden />
            <div className="min-w-0 space-y-1 text-body">
              <p className="font-medium">Outside services: {fakes.length ? `${fakes.length} of ${access.length} faked` : replays.length ? "none faked" : "all real"}</p>
              {fakes.length > 0 && (
                <p className="text-muted-foreground">
                  Faked: {fakes.map((a) => a.about).join(", ")}.{" "}
                  {r.fork ? (
                    <>The PR comes from a fork, and gespann never hands the project's keys to code from a fork.</>
                  ) : (
                    <>
                      <Link to={`/projects/${r.project.id}/setup?access=${fakes[0]?.name ?? ""}`} className="text-info underline-offset-2 hover:underline">
                        Store a key
                      </Link>{" "}
                      to test the real one.
                    </>
                  )}
                </p>
              )}
              {replays.map((a) => (
                <p key={a.name} className="text-muted-foreground">
                  <span className="text-foreground">Recorded answers of {a.about}</span>, replayed by gespann's recording proxy: {a.why}.
                </p>
              ))}
              {reals.map((a) => (
                <p key={a.name} className="text-muted-foreground">
                  <span className="text-foreground">Real {a.about}</span> with the project's key: {a.why}.
                </p>
              ))}
            </div>
          </div>
        )}
        {data.length > 0 && (
          <div className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2.5 px-4 py-3">
            <Database className="mt-1 size-4 text-muted-foreground" aria-hidden />
            <div className="min-w-0 space-y-1 text-body">
              <p className="font-medium">Data set up for this test: {data.length}</p>
              <p className="text-muted-foreground">
                gespann wrote {data.length === 1 ? "this record" : "these records"} straight into the copy, because no user can create {data.length === 1 ? "it" : "them"} there during a test. Checks on{" "}
                {data.length === 1 ? "it" : "them"} show how the app treats such data, not how it comes about.
              </p>
              {data.map((d) => (
                <p key={`${d.what}|${d.source}`} className="text-muted-foreground">
                  <span className="text-foreground">{d.what}</span> <Mono>{d.source}</Mono>
                </p>
              ))}
            </div>
          </div>
        )}
      </Card>
    </Section>
  );

  const flagsSection = flagShots.length > 0 && (
    <Section title={flagShots.length === 1 ? "Feature flag" : "Feature flags"} description="The same app with the flag off, where nothing of this pull request may show, and on.">
      <div className="flex flex-col gap-3">
        {flagShots.map((f, i) => {
          const worst = f.states.some((s) => s.result === "fail") ? "fail" : f.states.some((s) => s.result === "blocked") ? "blocked" : "pass";
          return (
            <div key={f.flag} id={`flag-${i + 1}`} ref={aim(hash, `flag-${i + 1}`)} className="scroll-mt-4 focus:outline-none">
            <Fold
              defaultOpen={worst !== "pass" || hash === `flag-${i + 1}`}
              title={
                <span className="inline-flex items-center gap-2">
                  {RESULT_ICON[worst]} <Mono>{f.flag}</Mono> off and on
                </span>
              }
            >
              <div className="flex flex-col gap-6 p-4">
                {f.states.map((st) => (
                  <section key={st.state} className="min-w-0" aria-label={stateLabel(st.state)}>
                    <h3 className="mb-2 flex items-center gap-2 text-body font-medium">
                      {st.result && <span className="flex h-6 items-center">{RESULT_ICON[st.result]}</span>}
                      <span className="min-w-0">{stateLabel(st.state)}</span>
                    </h3>
                    {st.files.length ? (
                      <ProofShots
                        shots={st.files.map((x) => {
                          const c = checks.find((k) => k.proof?.includes(x) && k.flag === f.flag && k.state === st.state);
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
            </Fold>
            </div>
          );
        })}
      </div>
    </Section>
  );

  const othersFold = (loose.length > 0 || otherImages.length > 0) && (
    <Fold title="Other screenshots" meta={loose.length + otherImages.length} defaultOpen={/^shot-\d+$/.test(hash)}>
      <div className="flex flex-col gap-5 p-4">
        {otherImages.map((x) => (
          <p key={x.image} className="text-small text-muted-foreground">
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
        {loose.map((file, i) => (
          <div key={file} id={`shot-${i + 1}`} ref={aim(hash, `shot-${i + 1}`)} className="scroll-mt-4 focus:outline-none">
            <p className="mb-1.5 font-mono text-small break-all text-muted-foreground">{file}</p>
            <ProofShots shots={[{ file, caption: file }]} files={r.files} src={src} />
          </div>
        ))}
      </div>
    </Fold>
  );

  const logFold = (
    <Fold title="Log" meta={`${logLines.length} lines`} defaultOpen={!v && r.status === "failed"}>
      <div className="p-3">{r.log ? <Log text={r.log} /> : <span className="text-body text-muted-foreground">No log yet.</span>}</div>
    </Fold>
  );

  const problems = r.verdict?.problems ?? [];
  const warnings = r.verdict?.proofWarnings ?? [];

  /** The parts below the title, by state: what was judged, or why nothing was. */
  let body: ReactNode;
  if (live) {
    // While the run runs, its plan fills in live; the log says the rest.
    body = (
      <>
        <StageStrip progress={r.status === "running" ? r.progress : null} queued={r.status === "queued"} checks={r.waitingForChecks} />
        <Card className="mb-6">
          <CardHeader title="Checks" description={livePlan ? liveSummary(livePlan) : undefined} />
          {livePlan ? <LiveChecks progress={livePlan} /> : <Empty>{waitingText(r.status === "running" ? r.progress : null, r.status === "queued", r.waitingForChecks)}</Empty>}
        </Card>
        <Card>
          <CardHeader title="Log" />
          {!fullLog && logLines.length > 1 ? (
            <div className="flex flex-wrap items-center gap-4 p-4">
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
  } else if (conflict) {
    body = (
      <div className="flex flex-col gap-6">
        <Section
          title="Files in conflict"
          description="Resolving them is up to the PR's author or coding agent; gespann says so on the pull request and over MCP. Once the branch is updated and pushed, gespann tests the new head. If no run starts (a draft, or a PR outside the recipe's triggers), use Rerun."
        >
          <Card className="px-4 py-3">
            <ul className="space-y-1">
              {conflict.map((f) => (
                <li key={f}>
                  <Mono className="break-all">{f}</Mono>
                </li>
              ))}
            </ul>
          </Card>
        </Section>
        {logFold}
      </div>
    );
  } else if (band.key === "error" && !v) {
    body = (
      <div className="flex flex-col gap-6">
        <Section title="Where it stopped">
          <StageStrip progress={r.progress} queued={false} stopped={r.finished} />
        </Section>
        <Section title="What to do">
          <ol className="list-decimal space-y-1 pl-5 text-body">
            {ERROR_STEPS[band.errorKind ?? "other"].map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </Section>
        {r.error && (
          <Section title="What gespann saw">
            <Log text={r.error} />
          </Section>
        )}
        {logFold}
      </div>
    );
  } else if (!v && !r.files.length) {
    // Cancelled, superseded or skipped before a verdict: nothing was judged, the log says the rest.
    body = <div className="flex flex-col gap-6">{logFold}</div>;
  } else {
    body = (
      <div className="flex flex-col gap-8">
        {index}
        {group("What failed", failed, band.key === "rejected" ? undefined : "Each one with what the tester expected, what it saw, and its screenshot.")}
        {group(
          "Blocked",
          blocked,
          r.fork ? "The test copy lacked something these needed. A PR from a fork never gets the project's keys." : "The test copy lacked something these needed. Add it in Setup and rerun; it is no fault of the PR.",
        )}
        {group(`Already broken on ${r.base_ref}`, onBase, `These fail on ${r.base_ref} too, without this PR, so they do not count against it.`)}
        {look.length === 0 && !passed.length && !hasVideo && !flagShots.length && !loose.length && (
          <Empty>{r.media_cleared ? `The recording and screenshots were deleted ${ago(r.media_cleared)}, after the pull request closed.` : "The tester reported no checks. The log says why."}</Empty>
        )}
        {look.length === 0 && recordingSection}
        {passedFold}
        {look.length > 0 && recordingSection}
        {flagsSection}
        {othersFold}
        {copySetup}
        {logFold}
      </div>
    );
  }

  // The report reads top to bottom, so it stops widening at 80rem: on a wide screen lines and screenshots stay in reach.
  return (
    <div className="max-w-7xl">
      <nav aria-label="Breadcrumb" className="mb-3 text-small text-muted-foreground print:hidden">
        <Link to={`/projects/${r.project.id}/runs`} className="hover:text-foreground">
          {r.project.repo}
        </Link>
        <span aria-hidden> / </span>
        <Link to={`/projects/${r.project.id}/runs`} className="hover:text-foreground">
          Runs
        </Link>
        <span aria-hidden> / </span>
        <span aria-current="page">Run {r.id}</span>
      </nav>

      <VerdictBand
        outcome={band.outcome}
        form={band.form}
        word={band.word}
        kicker={band.kicker}
        counts={band.counts}
        reason={band.reason}
        notes={
          band.notes.length > 0 &&
          band.notes.map((n) => (
            <p key={n.text} className="break-words">
              {n.text}
              {n.code && (
                <>
                  {" "}
                  <Mono className="break-all">{n.code}</Mono>
                </>
              )}
              {n.run && !(band.primary?.kind === "run" && band.primary.id === n.run) && (
                <>
                  {" "}
                  <Link to={`/runs/${n.run}`} className="font-medium underline underline-offset-2">
                    Open run {n.run}
                  </Link>
                </>
              )}
            </p>
          ))
        }
        actions={actions.length > 0 && actions}
      />
      {rerunError && (
        <Notice tone="warn" className="mt-3">
          {rerunError}
        </Notice>
      )}

      <div className="mt-6 mb-6">
        <h2 className="text-title font-semibold break-words">
          <Mono className="text-title font-normal text-muted-foreground">{changeLabel(r)}</Mono> {r.title}
        </h2>
        <dl className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-small text-muted-foreground">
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
      </div>

      <Timeline spans={r.spans ?? []} />
      {r.tracker_notice && (
        <Notice tone="info" className="mb-4">
          {r.tracker_notice}
        </Notice>
      )}
      {problems.length > 0 && (
        <Card className="mb-6">
          <CardHeader
            title={r.outcome === "BLOCKED" ? "Proof incomplete" : "Why this run counts as failed"}
            description={r.outcome === "BLOCKED" ? undefined : "The tester's report broke these rules. gespann does not trust a report like this, even when its checks passed."}
          />
          <ul className="list-disc space-y-1 py-3 pr-4 pl-9 text-body">
            {problems.map((p) => (
              <li key={p} className="break-words">
                {p}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {warnings.length > 0 && (
        <Card className="mb-6">
          <CardHeader title="Could not show all proof" />
          <ul className="list-disc space-y-1 py-3 pr-4 pl-9 text-body text-muted-foreground">
            {warnings.map((w) => (
              <li key={w} className="break-words">
                {w}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {body}
    </div>
  );
}
