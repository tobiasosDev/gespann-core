import { ChevronLeft, ChevronRight, ChevronUp, Undo2 } from "lucide-react";
import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { api, type RateNext, type RateRun } from "../api.ts";
import { RESULT_ICON } from "../components/Live.tsx";
import { PageState } from "../components/states.tsx";
import { Button, Card, cn, EmptyState, MediaFrame, MediaImage, Notice, PageHeader, Section, Textarea } from "../components/ui.tsx";
import { Link } from "../nav.tsx";
import { useResource } from "../live.ts";

type Rating = "good" | "bad" | "neutral";

/** How far a card has to travel before letting go rates it. */
const SWIPE = 96;

const LABEL: Record<Rating, string> = { bad: "Not needed", neutral: "Neutral", good: "Needed" };
const BORDER: Record<Rating, string> = { bad: "border-bad", neutral: "border-muted-foreground", good: "border-ok" };
const STAMP: Record<Rating, string> = { bad: "right-3 text-bad border-bad", neutral: "left-1/2 -translate-x-1/2 text-foreground border-muted-foreground", good: "left-3 text-ok border-ok" };
const RESULT_WORD = { pass: "Passed", fail: "Failed", blocked: "Blocked", not_applicable: "Not applicable" } as const;

/** Which rating a drag stands for at this offset, if any. */
function dragRating(dx: number, dy: number): Rating | null {
  if (dy < -SWIPE && Math.abs(dy) > Math.abs(dx)) return "neutral";
  if (dx > SWIPE) return "good";
  if (dx < -SWIPE) return "bad";
  return null;
}

/**
 * Rates the tester's plan one check at a time: did this check have to be tested, given what the diff changes?
 * Swipe right, left or up, use the arrow keys, or tap. After a run's last check, one card asks what was missing.
 * `first`: the run the run page's "Rate these checks" opened, while it has parts left to rate.
 */
export function Rate({ first }: { first: number | null }) {
  const path = first ? `/rate?run=${first}` : "/rate";
  const { data, reload } = useResource<RateNext>(path);
  if (!data) return <PageState path={path} what="the checks to rate" />;
  return (
    <div className="mx-auto max-w-md">
      <PageHeader title="Rate checks" meta="Did the tester need each check, given what the pull request changes? The ratings are data for evals of the test plan." />
      {data.run ? (
        <Deck key={data.run.run_id} run={data.run} left={data.left} onDone={reload} />
      ) : (
        <Card>
          <EmptyState title="Nothing left to rate">New runs show up here once they finish.</EmptyState>
        </Card>
      )}
    </div>
  );
}

function Deck({ run, left, onDone }: { run: RateRun; left: number; onDone: () => Promise<void> }) {
  const deckRef = useRef<HTMLDivElement | null>(null);
  const bindDeck = useCallback((el: HTMLDivElement | null) => {
    deckRef.current = el;
    el?.focus({ preventScroll: true });
  }, []);
  const [at, setAt] = useState(0);
  const [drag, setDrag] = useState<{ x0: number; y0: number; dx: number; dy: number } | null>(null);
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const card = run.cards[at];
  const total = run.cards.length;

  const send = (item: string, rating: string | null, text?: string) =>
    api("/rate", { run: run.run_id, item, rating, ...(text ? { note: text } : {}) }).catch((e: Error) => setProblem(`Not saved: ${e.message}`));

  const rate = (r: Rating) => {
    if (!card) return;
    setProblem(null);
    setDrag(null);
    void send(card.item, r);
    setAt(at + 1);
  };

  const finish = async (item: "missing" | "run", rating: string | null, text?: string) => {
    setBusy(true);
    setProblem(null);
    try {
      await api("/rate", { run: run.run_id, item, rating, ...(text ? { note: text } : {}) });
      await onDone();
    } catch (e) {
      setProblem(`Not saved: ${(e as Error).message}`);
      setBusy(false);
    }
  };

  const onKey = (e: KeyboardEvent) => {
    if (!card) return;
    const r = ({ ArrowLeft: "bad", ArrowRight: "good", ArrowUp: "neutral" } as const)[e.key as "ArrowLeft"];
    if (r) {
      e.preventDefault();
      rate(r);
    } else if (e.key === "Backspace" && at > 0) {
      e.preventDefault();
      setAt(at - 1);
    }
  };

  const down = (e: PointerEvent) => {
    if ((e.target as HTMLElement).closest("a, button")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ x0: e.clientX, y0: e.clientY, dx: 0, dy: 0 });
  };
  const move = (e: PointerEvent) => drag && setDrag({ ...drag, dx: e.clientX - drag.x0, dy: e.clientY - drag.y0 });
  const up = () => {
    if (!drag) return;
    const r = dragRating(drag.dx, drag.dy);
    if (r) rate(r);
    else setDrag(null);
  };
  const pending = drag ? dragRating(drag.dx, drag.dy) : null;
  const proof = (f: string) => `/proof/${run.token}/${encodeURIComponent(f)}`;

  return (
    // The deck takes the keyboard while the page is open: ← not needed, → needed, ↑ doesn't matter, ⌫ back.
    <div className="flex flex-col gap-5 outline-none" tabIndex={-1} ref={bindDeck} onKeyDown={onKey}>
      <Card className="p-4">
        <Section
          level={3}
          title={
            <Link to={`/runs/${run.run_id}`} className="break-words hover:underline">
              #{run.pr} {run.title}
            </Link>
          }
          action={<span className="text-small text-muted-foreground">{card ? `Check ${at + 1} of ${total}` : "Last question"}</span>}
          description={`${run.repo} · ${left === 1 ? "last run to rate" : `${left} runs to rate`}`}
        >
          <p className="text-small text-muted-foreground">{run.changes.length ? "What the diff changes" : "What the tester found"}</p>
          {run.changes.length ? (
            <ul className="mt-1 list-disc space-y-0.5 pl-5">
              {run.changes.map((c) => (
                <li key={c} className="break-words">
                  {c}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 break-words">{run.summary}</p>
          )}
        </Section>
      </Card>

      {card ? (
        <>
          <Card
            className={cn("relative touch-none select-none p-4", pending && BORDER[pending], !drag && "transition-transform motion-reduce:transition-none")}
            style={drag ? { transform: `translate(${drag.dx}px, ${Math.min(0, drag.dy)}px) rotate(${drag.dx / 24}deg)` } : undefined}
            onPointerDown={down}
            onPointerMove={move}
            onPointerUp={up}
            onPointerCancel={() => setDrag(null)}
          >
            {pending && <span className={cn("absolute top-3 rounded-md border-2 bg-card px-2 py-0.5 font-semibold", STAMP[pending])}>{LABEL[pending]}</span>}
            <p className="text-muted-foreground">Did the tester need to check this?</p>
            <p className="mt-2 text-title font-semibold break-words">{card.expect}</p>
            {/* A plan from an eval round has no result yet: only the check. */}
            {(card.observed || card.proof) && (
              <div className="mt-4 flex items-start gap-3 rounded-md border border-border p-3">
                {card.proof && (
                  <MediaFrame as="a" href={proof(card.proof)} target="_blank" rel="noreferrer" className="shrink-0" title="Open the screenshot">
                    <MediaImage src={proof(card.proof)} alt="The check's screenshot" className="h-18 w-24 object-cover object-top-left" draggable={false} />
                  </MediaFrame>
                )}
                <div className="min-w-0 text-small">
                  <span className="inline-flex items-center gap-1 font-semibold">
                    {RESULT_ICON[card.result]} {RESULT_WORD[card.result]}
                  </span>
                  <p className="mt-0.5 break-words text-muted-foreground">{card.observed}</p>
                </div>
              </div>
            )}
          </Card>

          <div className="grid grid-cols-3 gap-2">
            <RateButton r="bad" onClick={() => rate("bad")} icon={<ChevronLeft className="size-4" aria-hidden />} />
            <RateButton r="neutral" onClick={() => rate("neutral")} icon={<ChevronUp className="size-4" aria-hidden />} />
            <RateButton r="good" onClick={() => rate("good")} icon={<ChevronRight className="size-4" aria-hidden />} />
          </div>
        </>
      ) : run.missing ? (
        <Card className="p-4">
          <Section level={3} title="Should the tester have checked anything else?" description="One line per missing check. Leave it empty when nothing was missing.">
            <Textarea aria-label="What the tester should have checked" className="min-h-28" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. the total with tax for a Swiss address" autoFocus />
            <div className="mt-3 flex flex-wrap justify-end gap-2">
              <Button variant="outline" disabled={busy} onClick={() => void finish("missing", null)}>
                Nothing missing
              </Button>
              <Button disabled={busy || !note.trim()} onClick={() => void finish("missing", null, note.trim())}>
                Save
              </Button>
            </div>
          </Section>
        </Card>
      ) : (
        <Button className="self-center" disabled={busy} onClick={() => void onDone()}>
          Next run
        </Button>
      )}

      <div className="flex items-center justify-between gap-2 text-small text-muted-foreground">
        <Button
          variant="ghost"
          size="sm"
          disabled={at === 0}
          onClick={() => {
            setAt(at - 1);
            deckRef.current?.focus({ preventScroll: true });
          }}
        >
          <Undo2 className="size-3.5" aria-hidden /> Back
        </Button>
        <span className="hidden sm:inline">← → ↑ to rate</span>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => void finish("run", "skip")}>
          Skip this run
        </Button>
      </div>
      {problem && <Notice tone="bad">{problem}</Notice>}
    </div>
  );
}

/** The three ratings as outlined buttons, each with its arrow key's glyph; none is the page's main action. */
function RateButton({ r, onClick, icon }: { r: Rating; onClick: () => void; icon: ReactNode }) {
  const tone = { bad: "text-bad", neutral: "text-foreground", good: "text-ok" }[r];
  return (
    <Button variant="outline" size={null} onClick={onClick} className={cn("h-14 font-semibold", tone)}>
      {r !== "good" && icon}
      {LABEL[r]}
      {r === "good" && icon}
    </Button>
  );
}
