import { type ComponentProps, createContext, createElement, type ImgHTMLAttributes, type ReactNode, type VideoHTMLAttributes, useContext } from "react";
import { cn } from "../../cn.ts";

/**
 * Customer media: every screenshot, recording, GIF, size cut and thumbnail the tester or a customer made. It
 * sits on a neutral `mat` (white by day, neutral grey by night) inside a `border-border` frame, never straight on
 * the tinted paper or night, and is never dimmed, tinted or filtered. Pages show it only through MediaImage and
 * MediaVideo: on their own each brings its frame, inside a MediaFrame they use that one. So a new kind of media
 * cannot land on the wrong ground. `ui-lint` fails on a raw <img> or <video> in a page.
 *
 * The full-screen viewer is the one exception: it is the dark `stage` in both themes, so its frames say
 * `surface="stage"`.
 */
export type MediaSurface = "mat" | "stage";

const SURFACE: Record<MediaSurface, string> = {
  mat: "block overflow-hidden rounded-md border border-border bg-mat p-1",
  stage: "bg-stage",
};

const InFrame = createContext(false);

type FrameProps =
  | ({ as?: "div" | "span" } & ComponentProps<"div">)
  | ({ as: "button" } & ComponentProps<"button">)
  | ({ as: "a" } & ComponentProps<"a">);

/** The frame customer media sits in. Give it `as="button"` or `as="a"` when the whole frame opens the media. */
export function MediaFrame({ surface = "mat", className, children, ...props }: FrameProps & { surface?: MediaSurface; children: ReactNode }) {
  const { as = "div", ...rest } = props as FrameProps;
  return createElement(as, { ...rest, "data-media-frame": surface, className: cn(SURFACE[surface], className) }, <InFrame.Provider value>{children}</InFrame.Provider>);
}

/** Frames the media unless a MediaFrame around it already does. */
function Framed({ children, frameClassName }: { children: ReactNode; frameClassName: string | undefined }) {
  return useContext(InFrame) ? children : <MediaFrame className={frameClassName}>{children}</MediaFrame>;
}

/** A customer screenshot or GIF. Its own background stays clear, so the mat shows while it loads or if it fails. */
export function MediaImage({ frameClassName, className, ...img }: ImgHTMLAttributes<HTMLImageElement> & { alt: string; frameClassName?: string }) {
  return (
    <Framed frameClassName={frameClassName}>
      <img {...img} className={cn("block bg-transparent", className)} />
    </Framed>
  );
}

/** A customer recording. Letterbox bars and the moment before the first frame show the mat, not the stage. */
export function MediaVideo({ frameClassName, className, ...video }: VideoHTMLAttributes<HTMLVideoElement> & { frameClassName?: string }) {
  return (
    <Framed frameClassName={frameClassName}>
      <video {...video} className={cn("block bg-transparent", className)} />
    </Framed>
  );
}

/** Reads how long a recording is without showing it, e.g. for a tab label. */
export function VideoLength({ src, onLength }: { src: string; onLength: (seconds: number) => void }) {
  return (
    <video
      hidden
      preload="metadata"
      src={src}
      onLoadedMetadata={(e) => {
        const d = e.currentTarget.duration;
        if (Number.isFinite(d)) onLength(d);
      }}
    />
  );
}

/** Gespann's own pictures and people's avatars: never customer media, so no mat. */
export function Artwork(props: ImgHTMLAttributes<HTMLImageElement> & { alt: string }) {
  return <img {...props} />;
}
