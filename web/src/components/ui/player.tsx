import { Check, Maximize, Minus, Pause, Play, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, type Ref, useCallback, useImperativeHandle, useRef, useState } from "react";
import { cn } from "../../cn.ts";
import { clock, closeUp, type StoryState } from "../../story.ts";
import { Button } from "./button.tsx";
import { MediaFrame, MediaImage, MediaVideo } from "./media.tsx";
import "./ui.css";

/** A part of the video that starts at `at` seconds and runs to the next one. */
export interface PlayerChapter {
  at: number;
  title: string;
  state: StoryState;
}

export interface PlayerHandle {
  /** Plays from `at` seconds. */
  playFrom: (at: number) => void;
}

const SPEEDS = [1, 1.5, 2] as const;
const PART: Record<StoryState, string> = { works: "bg-ok", broken: "bg-bad", blocked: "bg-warn", base: "bg-warn", untested: "bg-stage-foreground/35" };

/**
 * A recording with chapters: the one video of a run page. It opens with a still picture closed in on what the
 * change is about and one button; its bar shows a part per chapter, in the tone of how that chapter went. The
 * bar is a range input, so it works by keyboard and screen reader. Full screen uses the browser's own controls.
 */
export function ChapterPlayer({
  ref,
  src,
  chapters,
  picture,
  action = "Watch the change",
  shape = null,
  quiet,
  startAt = null,
  skip = 0,
  onChapter,
}: {
  ref?: Ref<PlayerHandle>;
  src: string;
  /** In the order they play; none for a video without. */
  chapters: PlayerChapter[];
  picture: { src: string; alt: string; area?: [number, number, number, number] | null } | null;
  /** What the button on the picture says. */
  action?: string;
  /** The video's own size when it is known before it loads: a phone's recording stands upright from the start. */
  shape?: { width: number; height: number } | null;
  /** The page's filled button is elsewhere: this one is outlined. */
  quiet?: boolean;
  /** Plays from here as soon as the video has loaded: the user asked for this moment before it was on the page. */
  startAt?: number | null;
  /** Seconds at the front of the file that are never played or counted: every other time here starts after them. */
  skip?: number;
  /** The chapter that plays now, by index; -1 before the first and before anything plays. */
  onChapter?: (index: number) => void;
}) {
  const video = useRef<HTMLVideoElement | null>(null);
  const [opened, setOpened] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [length, setLength] = useState<number | null>(null);
  const waiting = useRef(startAt);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const [full, setFull] = useState(false);
  const [own, setOwn] = useState(shape);
  const controls = useRef<HTMLDivElement | null>(null);
  // Phones keep to what their browser loads by itself: they may be on mobile data.
  const [whole] = useState(() => !window.matchMedia("(pointer: coarse)").matches);

  const attach = useCallback((el: HTMLVideoElement | null) => {
    if (!el) return;
    video.current = el;
    // Without this a video in full screen has no controls at all: the bar below stays on the page.
    const onFull = () => setFull(document.fullscreenElement === el);
    document.addEventListener("fullscreenchange", onFull);
    return () => {
      document.removeEventListener("fullscreenchange", onFull);
      video.current = null;
    };
  }, []);

  /** The chapter that runs at `t`. A tenth of a second early counts: a jump lands on the frame before the chapter's own. */
  const chapterAt = (t: number) => chapters.findLastIndex((c) => t >= c.at - 0.1);
  const said = useRef(-1);
  /** Where the video stands, for the bar and for whoever marks the chapter that plays. */
  const moved = (t: number) => {
    setTime(t);
    const at = chapterAt(t);
    if (said.current === at) return;
    said.current = at;
    onChapter?.(at);
  };

  const play = (at?: number) => {
    const el = video.current;
    if (!el) return;
    setOpened(true);
    if (at !== undefined) {
      el.currentTime = skip + at;
      moved(at);
    } else if (el.ended || el.currentTime < skip) el.currentTime = skip;
    // Refused without a user's gesture, or replaced by another load: the bar shows it stands still.
    void el.play().catch(() => undefined);
  };
  useImperativeHandle(ref, () => ({ playFrom: (at) => play(at) }));

  const toggle = () => {
    // What the video does, not what the page last heard of it.
    if (video.current && !video.current.paused) video.current.pause();
    else play();
  };
  const seek = (at: number) => {
    const el = video.current;
    if (!el || length === null) return;
    setOpened(true);
    const to = Math.min(Math.max(at, 0), length);
    el.currentTime = skip + to;
    moved(to);
  };
  const setRate = (el: HTMLVideoElement, rate: number) => {
    el.defaultPlaybackRate = rate;
    if (el.playbackRate !== rate) el.playbackRate = rate;
  };
  /** The browser's own controls (full screen, a retry) can go before the start. A jump lands a little beside its time. */
  const keepStart = (el: HTMLVideoElement) => {
    if (el.currentTime < skip - 0.1) el.currentTime = skip;
  };
  const nextSpeed = () => {
    const next = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length] ?? 1;
    setSpeed(next);
    if (video.current) setRate(video.current, next);
  };
  const fullScreen = () => {
    const el = video.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (!el) return;
    setOpened(true);
    // The browser's own play button starts where the video stands.
    keepStart(el);
    // An iPhone puts only the video itself in full screen, by its own call.
    if (typeof el.requestFullscreen === "function") void el.requestFullscreen().catch(() => undefined);
    else el.webkitEnterFullscreen?.();
  };

  const now = opened ? chapterAt(time) : -1;

  const end = length ?? Math.max(time, (chapters.at(-1)?.at ?? 0) + 5);
  const parts = [...((chapters[0]?.at ?? 1) > 0 ? [{ from: 0, to: chapters[0]?.at ?? end, tone: "bg-stage-foreground/35" }] : []), ...chapters.map((c, i) => ({ from: c.at, to: chapters[i + 1]?.at ?? end, tone: PART[c.state] }))];

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const step = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5 }[e.key];
    if (step !== undefined) {
      e.preventDefault();
      seek(time + step);
    } else if (e.key === " " || e.key === "k") {
      e.preventDefault();
      toggle();
    }
  };
  /** Taller than wide: the frame gives it height instead of a strip in the middle. */
  const upright = !!own && own.height > own.width;

  return (
    <MediaFrame className="min-w-0 rounded-lg p-0">
      <div className={cn("relative overflow-hidden", upright ? "h-[min(70vh,40rem)]" : "aspect-video")}>
        <MediaVideo
          errorClassName="absolute inset-x-0 bottom-0 z-10"
          ref={attach}
          src={src}
          playsInline
          controls={full}
          // Smooth jumps need the file in memory and the keyframe every 5 s that videos_script (orchestrator) gives it.
          whole={whole}
          preload="metadata"
          onLoadedMetadata={(e) => {
            setRate(e.currentTarget, speed);
            const { duration, videoWidth: width, videoHeight: height } = e.currentTarget;
            if (Number.isFinite(duration)) setLength(Math.max(0, duration - skip));
            if (width && height) setOwn({ width, height });
            if (waiting.current !== null) play(waiting.current);
            waiting.current = null;
          }}
          // The video loads again after a request that failed: it stands at its start without a `pause`, so go on where it was.
          onEmptied={() => {
            if (playing) waiting.current = time;
            setPlaying(false);
          }}
          onDurationChange={(e) => Number.isFinite(e.currentTarget.duration) && setLength(Math.max(0, e.currentTarget.duration - skip))}
          onTimeUpdate={(e) => opened && moved(Math.max(0, e.currentTarget.currentTime - skip))}
          onSeeking={(e) => opened && keepStart(e.currentTarget)}
          onPlay={(e) => {
            keepStart(e.currentTarget);
            setRate(e.currentTarget, speed);
            setOpened(true);
            setPlaying(true);
          }}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          // In full screen the browser's own controls answer the click.
          onClick={() => !full && toggle()}
          className="size-full cursor-pointer object-contain"
        />
        {!opened && (
          <div className={cn("absolute inset-0", picture && "bg-mat")}>
            {picture && <CloseUp key={picture.src} {...picture} whole={upright} />}
            <Button
              variant={quiet ? "outline" : "default"}
              size={null}
              onClick={() => {
                // This button goes away: whoever pressed it by keyboard stays on the one that pauses.
                controls.current?.querySelector("button")?.focus({ preventScroll: true });
                play();
              }}
              className="absolute bottom-4 left-4 h-12 gap-2.5 rounded-full pr-5 pl-4 font-semibold sm:bottom-5 sm:left-5 print:hidden"
            >
              <Play className="size-5 fill-current" aria-hidden="true" /> {action}
              {length !== null && <span className="font-normal tabular-nums">{clock(length)}</span>}
            </Button>
          </div>
        )}
      </div>
      {/* The night values, as in the screenshot viewer: the bar is the stage in both themes. */}
      <div ref={controls} role="group" aria-label="Video controls" className="dark flex items-center gap-2 bg-stage px-2 text-small text-stage-foreground tabular-nums sm:gap-3 print:hidden">
        <Button variant="ghost" size="icon" className="hover:bg-stage-foreground/15" aria-label={playing ? "Pause" : "Play"} onClick={toggle}>
          {playing ? <Pause className="size-4.5 fill-current" aria-hidden="true" /> : <Play className="size-4.5 fill-current" aria-hidden="true" />}
        </Button>
        <span className="min-w-8 text-right">{clock(time)}</span>
        <div className="relative flex h-11 min-w-0 flex-1 items-center">
          <div aria-hidden="true" className="flex h-1.5 w-full gap-0.75">
            {parts.map((p) => (
              <span key={p.from} className={cn("min-w-0.5 rounded-full", p.tone)} style={{ flex: `${Math.max(0.1, p.to - p.from)} 1 0%` }} />
            ))}
          </div>
          <input
            type="range"
            className="ui-seek absolute inset-0 size-full"
            aria-label="Position in the video"
            aria-valuetext={`${clock(time)} of ${length === null ? "an unknown length" : clock(length)}${now >= 0 ? `: ${chapters[now]?.title}` : ""}`}
            min={0}
            max={end}
            step={0.1}
            value={Math.min(time, end)}
            disabled={length === null}
            onChange={(e) => seek(Number(e.currentTarget.value))}
            onKeyDown={onKey}
          />
        </div>
        <span className="min-w-8 max-sm:hidden">{length === null ? "–:––" : clock(length)}</span>
        <Button variant="ghost" size={null} className="h-11 min-w-11 px-2 text-small hover:bg-stage-foreground/15 sm:h-9" aria-label={`Speed ${speed} times. Change the speed`} onClick={nextSpeed}>
          {speed}×
        </Button>
        <Button variant="ghost" size="icon" className="hover:bg-stage-foreground/15" aria-label="Full screen" onClick={fullScreen}>
          <Maximize className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </MediaFrame>
  );
}

/** The still picture: closed in on `area` once the image says how large it is, the whole screenshot otherwise. */
function CloseUp({ src, alt, area, whole }: { src: string; alt: string; area?: [number, number, number, number] | null; /** The frame stands upright, as the video does: show all of it. */ whole: boolean }) {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const near = size && !whole && closeUp(size, area ?? null);
  return (
    <MediaImage
      src={src}
      alt={alt}
      onLoad={(e) => setSize({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
      className={cn(near ? "absolute h-auto max-w-none" : cn("size-full", whole ? "object-contain" : "object-cover object-left-top"), area && !size && "invisible")}
      style={near || undefined}
    />
  );
}

export interface ChapterRow {
  key: string;
  title: ReactNode;
  detail?: ReactNode;
  state: StoryState;
  /** Seconds into the video: the row plays from there. */
  at?: number | null;
  /** Where the row leads when the video has no moment for it. */
  href?: string | null;
}

const WORDS: Record<StoryState, string> = { works: "Works", broken: "Does not work", blocked: "Could not be tested", base: "Already broken before", untested: "Not tested" };

/** How a change went, as a disc: filled for what does not work, soft for what does, hollow for what nobody tested. */
function StateDisc({ state }: { state: StoryState }) {
  const G = state === "works" ? Check : state === "broken" ? X : Minus;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid size-6 shrink-0 place-items-center rounded-full",
        state === "works" ? "bg-ok-soft text-ok" : state === "broken" ? "bg-bad text-background" : state === "untested" ? "border-2 border-dashed border-muted-foreground text-muted-foreground" : "bg-warn-soft text-warn",
      )}
    >
      {state !== "untested" && <G className="size-3.5" strokeWidth={3} />}
    </span>
  );
}

/**
 * What a video shows, a line per chapter with how it went: the row plays from its moment. The rows share the
 * height of what stands beside them. A state other than "works" is said in words, not only by the disc.
 */
export function ChapterList({ label, rows, current, onPlay, className }: { label: string; rows: ChapterRow[]; current?: string | null; onPlay?: (at: number, key: string) => void; className?: string }) {
  return (
    <ul aria-label={label} className={cn("focus-inset flex flex-col divide-y divide-border border-y border-border", className)}>
      {rows.map((r) => {
        const at = r.at ?? null;
        const plays = at !== null && !!onPlay;
        const on = current === r.key;
        const body = (
          <>
            <StateDisc state={r.state} />
            <span className="min-w-0">
              <span className={cn("block font-semibold break-words", r.state === "broken" && "text-bad")}>
                <span className="sr-only">{WORDS[r.state]}: </span>
                {r.title}
              </span>
              {(r.detail || r.state !== "works") && (
                <span className="mt-0.5 block text-small break-words text-muted-foreground">
                  {/* A title in the tester's words says what does not work; a check's own text says what was expected. */}
                  {(r.state === "broken" ? !r.detail : r.state !== "works") && <span aria-hidden="true">{WORDS[r.state]}. </span>}
                  {r.detail}
                </span>
              )}
            </span>
            {plays && (
              <span className="inline-flex h-6 items-center gap-1 text-small font-medium text-info tabular-nums">
                <Play className="size-3 fill-current" aria-hidden="true" />
                <span className="sr-only">Play from </span>
                {clock(at)}
              </span>
            )}
          </>
        );
        const look = cn("grid min-h-11 w-full flex-1 grid-cols-[1.5rem_minmax(0,1fr)_auto] content-center items-start gap-x-3 px-1.5 py-3 text-left text-body transition-colors", (plays || r.href) && "cursor-pointer hover:bg-accent", on && "bg-accent");
        return (
          <li key={r.key} className="flex flex-1">
            {plays ? (
              <button type="button" className={look} aria-current={on || undefined} onClick={() => onPlay(at, r.key)}>
                {body}
              </button>
            ) : r.href ? (
              <a href={r.href} className={look}>
                {body}
              </a>
            ) : (
              <div className={look}>{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
