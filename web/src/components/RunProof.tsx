import { ExternalLink, ImageOff, Maximize2 } from "lucide-react";
import { type CSSProperties, type ReactNode, useState } from "react";
import { aspect, cutsOf, proofCut, type Size } from "../sizes.ts";
import { type Shot, type ShotResult, ShotViewer } from "./Shots.tsx";
import { cn, MediaFrame, MediaImage } from "./ui.tsx";

/**
 * One size in a row of sizes. From a small tablet up, every size of a row has the same height and each is as wide as
 * its shape needs, in one line, so no size grows past the others. On a phone the wide sizes take the full width and
 * the phone sizes go two to a line.
 */
export function sizeCell(size: Size): { className: string; style: CSSProperties } {
  const wide = size.width >= size.height;
  return {
    className: cn("min-w-0 sm:flex-[var(--size-aspect)_1_0%]", wide ? "max-sm:basis-full" : "max-sm:basis-[calc(50%-0.375rem)]"),
    style: { "--size-aspect": aspect(size) } as CSSProperties,
  };
}

/** One screenshot of the run as the proof pane shows it: cut to each screen size side by side, or whole. */
export interface ProofShot {
  /** The file as the tester saved it (`projects.png`). */
  file: string;
  caption: string;
  result?: ShotResult;
}

/**
 * The screenshots of one check, goal or target. A screenshot of the mirror shows its sizes next to each other at the
 * same height, so every size is large enough to judge; on a narrow screen they wrap. Any image opens the full-screen viewer.
 */
export function ProofShots({ shots, files, src, label }: { shots: ProofShot[]; files: string[]; src: (f: string) => string; label?: (s: ProofShot) => ReactNode }) {
  const [open, setOpen] = useState<number | null>(null);
  const rows = shots.map((s) => {
    const cuts = cutsOf(files, s.file);
    return { shot: s, cuts };
  });
  const flat: Shot[] = rows.flatMap(({ shot, cuts }) =>
    cuts.length > 1
      ? [...cuts].reverse().map((c) => ({ src: src(c.file), caption: `${c.size.name} ${c.size.width}x${c.size.height}: ${shot.caption}`, ...(shot.result ? { result: shot.result } : {}) }))
      : [{ src: src(shot.file), caption: shot.caption, ...(shot.result ? { result: shot.result } : {}) }],
  );
  let n = 0;
  return (
    <>
      <div className="flex flex-col gap-5">
        {rows.map(({ shot, cuts }) => {
          const heading = label?.(shot);
          if (cuts.length > 1) {
            // Largest first: the screen a person reads this page on comes first, phones last.
            const ordered = [...cuts].reverse();
            const first = n;
            n += ordered.length;
            return (
              <div key={shot.file}>
                <div className="flex items-end gap-3">
                  <div className="min-w-0 flex-1">{heading}</div>
                  <a
                    href={src(shot.file)}
                    target="_blank"
                    rel="noreferrer"
                    title="The screenshot with every size, as the tester saw it"
                    className="mb-1.5 inline-flex shrink-0 items-center gap-1 text-small text-muted-foreground hover:text-foreground"
                  >
                    All sizes <ExternalLink className="size-3.5" />
                  </a>
                </div>
                <div className="flex flex-wrap items-start gap-3 sm:flex-nowrap">
                  {ordered.map((c, i) => (
                    <figure key={c.file} {...sizeCell(c.size)}>
                      <figcaption className="mb-1.5 text-small leading-tight text-muted-foreground">
                        <span className="block truncate font-medium text-foreground">{c.size.name}</span>
                        <span className="block truncate font-mono">{`${c.size.width}x${c.size.height}`}</span>
                      </figcaption>
                      <Zoom label={`View full screen: ${c.size.name}, ${shot.caption}`} onClick={() => setOpen(first + i)}>
                        <MediaImage src={src(c.file)} alt={`${c.size.name}: ${shot.caption}`} loading="lazy" className="h-auto w-full" />
                      </Zoom>
                    </figure>
                  ))}
                </div>
              </div>
            );
          }
          const at = n++;
          return (
            <div key={shot.file}>
              {heading}
              <Zoom label={`View full screen: ${shot.caption}`} onClick={() => setOpen(at)}>
                <MediaImage src={src(shot.file)} alt={shot.caption} loading="lazy" className="h-auto w-full" />
              </Zoom>
            </div>
          );
        })}
      </div>
      {open !== null && <ShotViewer shots={flat} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />}
    </>
  );
}

function Zoom({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <MediaFrame as="button" type="button" onClick={onClick} aria-label={label} className="group relative w-full cursor-zoom-in transition-colors hover:border-info/60">
      {children}
      <span className="pointer-events-none absolute right-2 bottom-2 inline-flex size-8 items-center justify-center rounded-md border border-stage-foreground/15 bg-stage/60 text-stage-foreground backdrop-blur-sm transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-visible:opacity-100">
        <Maximize2 className="size-4" />
      </span>
    </MediaFrame>
  );
}

/** The largest cut of a screenshot of the mirror, or the screenshot itself: what a thumbnail shows. */
export function thumbOf(files: string[], file: string): string {
  return cutsOf(files, file).at(-1)?.file ?? file;
}

/**
 * A row of thumbnails under the proof, one per item with a screenshot. The selected one is outlined and its
 * caption is in full colour; the images themselves are never dimmed or tinted, so a customer's colours stay true.
 */
export function ProofStrip({ items, selected, onSelect }: { items: { key: string; label: string; thumb: string; icon?: ReactNode }[]; selected: string; onSelect: (key: string) => void }) {
  return (
    <div className="flex gap-3 overflow-x-auto border-t border-border p-3">
      {items.map((it) => {
        const on = it.key === selected;
        return (
          <button key={it.key} type="button" aria-pressed={on} onClick={() => onSelect(it.key)} className="group w-36 shrink-0 cursor-pointer text-left">
            <MediaImage
              src={it.thumb}
              alt=""
              loading="lazy"
              className="aspect-video w-full object-cover object-left-top"
              frameClassName={cn("p-0.5", on ? "border-info ring-2 ring-info ring-offset-1 ring-offset-card" : "group-hover:border-muted-foreground")}
            />
            <span className={cn("mt-1.5 flex items-center gap-1.5 text-small", on ? "font-medium text-foreground" : "text-muted-foreground")}>
              {it.icon}
              <span className="truncate">{it.label}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** Every image of a list of screenshots for the full-screen viewer: each size of a mirror shot, largest first. */
function viewerShots(shots: ProofShot[], files: string[], src: (f: string) => string): Shot[] {
  return shots.flatMap((s) => {
    const cuts = cutsOf(files, s.file);
    return cuts.length > 1
      ? [...cuts].reverse().map((c) => ({ src: src(c.file), caption: `${c.size.name} ${c.size.width}x${c.size.height}: ${s.caption}`, ...(s.result ? { result: s.result } : {}) }))
      : [{ src: src(s.file), caption: s.caption, ...(s.result ? { result: s.result } : {}) }];
  });
}

/**
 * The proof of one check, readable where it stands: the cut of the size the check names (or the smallest one),
 * shown at three quarters of its own pixels or more, so the app's text can be read on the page. The frame has
 * its height before the image loads, so nothing below it moves; what does not fit is cropped from the top
 * left, and the whole screenshot, every size of it and the check's other screenshots are one click away.
 * `compact` is the small thumbnail of a folded row; `short` a lower frame for a long list of cards.
 */
export function ProofPreview({ shots, files, src, named = [], compact, short, className }: { shots: ProofShot[]; files: string[]; src: (f: string) => string; named?: Size[]; compact?: boolean; short?: boolean; className?: string }) {
  const [open, setOpen] = useState<number | null>(null);
  const first = shots[0];
  if (!first) return null;
  const flat = viewerShots(shots, files, src);
  const more = flat.length - 1;
  const cut = proofCut(files, first.file, named);
  const at = Math.max(0, flat.findIndex((x) => x.src === src(cut.file)));
  const viewer = open !== null && <ShotViewer shots={flat} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />;
  if (compact)
    return (
      <figure className={cn("min-w-0", className)}>
        <Zoom label={`View full screen: ${first.caption}`} onClick={() => setOpen(at)}>
          <img src={src(cut.file)} alt={first.caption} loading="lazy" className="block aspect-4/3 w-full object-cover object-left-top" />
        </Zoom>
        {viewer}
      </figure>
    );
  const size = cut.size;
  const frame = (size ? { "--shot-w": size.width, "--shot-h": size.height } : {}) as CSSProperties;
  return (
    <figure className={cn("proof-lens min-w-0", short && "proof-lens-short", className)}>
      <Zoom label={`View full screen: ${size ? `${size.name}, ` : ""}${first.caption}`} onClick={() => setOpen(at)}>
        <span className="proof-lens-frame block" style={frame}>
          <img
            src={src(cut.file)}
            alt={`${size ? `${size.name}: ` : ""}${first.caption}`}
            loading="lazy"
            className="block"
            // A screenshot of unknown size learns its size once it loads; its frame keeps its height either way.
            onLoad={
              size
                ? undefined
                : (e) => {
                    e.currentTarget.style.setProperty("--shot-w", String(e.currentTarget.naturalWidth));
                    e.currentTarget.style.setProperty("--shot-h", String(e.currentTarget.naturalHeight));
                  }
            }
          />
        </span>
      </Zoom>
      <figcaption className="mt-1.5 text-small text-muted-foreground">
        {size ? `${size.name}, ${size.width}x${size.height}. ` : ""}Select it for the whole screen{more > 0 ? ` and ${more === 1 ? "1 more image" : `${more} more images`}` : ""}.
      </figcaption>
      {viewer}
    </figure>
  );
}

/**
 * Where a screenshot should be but is not: the verdict stands without it. Says why, in the same frame
 * as a screenshot, so a missing one never looks like a layout gap.
 */
export function MissingProof({ children, compact, className }: { children: ReactNode; compact?: boolean; className?: string }) {
  return (
    <div className={cn("flex flex-col items-center justify-center gap-2 rounded-md border border-dashed border-input bg-mat text-center text-small text-muted-foreground", compact ? "aspect-4/3 p-2" : "min-h-40 p-5", className)}>
      <ImageOff className="size-5 shrink-0" aria-hidden="true" />
      {!compact && <p className="max-w-xs">{children}</p>}
      {compact && <span className="sr-only">{children}</span>}
    </div>
  );
}
