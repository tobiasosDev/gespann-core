import { type ComponentProps, createContext, createElement, type ImgHTMLAttributes, type ReactNode, useCallback, useContext, useRef, useState } from "react";
import { cn } from "../../cn.ts";
import { Button } from "./button.tsx";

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

/** A larger recording streams: the whole test on a big screen can take tens of megabytes. */
const WHOLE_FILE = 32 * 1024 * 1024;

/** All of `src` in memory, or null when it is too large or does not load. */
async function wholeFile(src: string, stop: AbortController): Promise<string | null> {
  // Not through the cache: Chrome lets the player wait for a file that is still being written there.
  const res = await fetch(src, { signal: stop.signal, cache: "no-store" });
  if (Number(res.headers.get("content-length")) > WHOLE_FILE) {
    stop.abort();
    return null;
  }
  const body = res.ok ? res.body?.getReader() : undefined;
  const chunks: BlobPart[] = [];
  // Counted while it loads: a proxy may leave out Content-Length.
  for (let size = 0; body; ) {
    const { done, value } = await body.read();
    if (done) break;
    size += value.length;
    if (size > WHOLE_FILE) {
      stop.abort();
      return null;
    }
    chunks.push(value);
  }
  return chunks.length && !stop.signal.aborted ? URL.createObjectURL(new Blob(chunks, { type: res.headers.get("content-type") ?? "video/mp4" })) : null;
}

/**
 * Loads the whole recording right away and plays it from memory. A browser buffers only the next part of a
 * video however it is asked (Chrome stops after about 4 MB), so every jump past it waits for the network.
 * A video that plays already changes to the loaded file when it next jumps, runs dry or is started again. Not
 * when it pauses: the browser's own controls pause it for a drag along the bar, and Chrome in a hidden tab.
 */
function playWhole(el: HTMLVideoElement) {
  const src = el.getAttribute("src");
  const stop = new AbortController();
  const gone = new AbortController();
  const signal = gone.signal;
  let file: string | null = null;
  let waiting = false;
  const change = (play: boolean) => {
    if (!file || !waiting) return;
    waiting = false;
    const at = el.currentTime;
    const rate = el.playbackRate;
    el.addEventListener("loadedmetadata", () => {
      // A jump made meanwhile is where it already stands.
      if (at && !el.currentTime) el.currentTime = at;
      // A speed chosen in the browser's own menu goes with the old source.
      if (play) void el.play().then(() => { el.playbackRate = rate; }, () => undefined);
    }, { once: true, signal });
    el.src = file;
  };
  el.addEventListener("seeking", () => { if (!el.paused) change(true); }, { signal });
  el.addEventListener("waiting", () => change(true), { signal });
  el.addEventListener("play", () => change(true), { signal });
  if (src) {
    wholeFile(src, stop).then((url) => {
      if (!url) return;
      if (signal.aborted) return URL.revokeObjectURL(url);
      file = url;
      waiting = true;
      const stuck = el.seeking || el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA;
      const resumes = document.hidden && el.currentTime > 0;
      if (el.paused ? !el.seeking && !resumes : stuck) change(!el.paused);
    }, () => undefined);
  }
  return {
    /** The loaded file does not play: back to the one on the server. False when that is what failed. */
    fellBack: () => {
      if (!file || !src || el.src !== file) return false;
      el.src = src;
      return true;
    },
    end: () => {
      gone.abort();
      stop.abort();
      if (file) URL.revokeObjectURL(file);
    },
  };
}

/**
 * A customer recording. Letterbox bars and the moment before the first frame show the mat, not the stage.
 * Releases the media resource on unmount (iOS Safari leaks hardware decoders across SPA navigations otherwise),
 * retries transient load errors, and recovers when a backgrounded iOS tab returns with a broken player.
 * `whole` loads it completely up front (`playWhole`); give each such video a `key` of its own.
 */
export function MediaVideo({ frameClassName, className, errorClassName, ref, onError, onLoadedMetadata, onCanPlay, src, whole = false, ...video }: ComponentProps<"video"> & { frameClassName?: string; /** Places the line that says it could not load, for a video that fills its frame. */ errorClassName?: string; whole?: boolean }) {
  const nodeRef = useRef<HTMLVideoElement | null>(null);
  const wholeRef = useRef(whole);
  const loadedRef = useRef<ReturnType<typeof playWhole> | null>(null);
  const callerRef = useRef(ref);
  callerRef.current = ref;
  const retries = useRef(0);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const failed = failedSrc !== null && failedSrc === (src ?? "");

  const attach = useCallback((el: HTMLVideoElement | null) => {
    if (!el) return;
    nodeRef.current = el;
    const ext = callerRef.current;
    loadedRef.current = wholeRef.current ? playWhole(el) : null;
    const extCleanup = typeof ext === "function" ? ext(el) : ext ? ((ext.current = el), undefined) : undefined;
    const recover = () => {
      if (!el.isConnected || !el.getAttribute("src")) return;
      if (el.error || el.networkState === HTMLMediaElement.NETWORK_NO_SOURCE) {
        retries.current = 0;
        setFailedSrc(null);
        el.load();
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") recover();
    };
    window.addEventListener("pageshow", recover);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      nodeRef.current = null;
      loadedRef.current?.end();
      loadedRef.current = null;
      window.removeEventListener("pageshow", recover);
      document.removeEventListener("visibilitychange", onVisible);
      if (typeof extCleanup === "function") extCleanup();
      else {
        const currentExt = callerRef.current;
        if (typeof currentExt === "function") currentExt(null);
        else if (currentExt) currentExt.current = null;
      }
      el.pause();
      el.removeAttribute("src");
      el.load();
    };
  }, []);

  const reload = () => {
    const el = nodeRef.current;
    retries.current = 0;
    setFailedSrc(null);
    if (!el) return;
    el.load();
    void el.play().catch(() => undefined);
  };

  return (
    <Framed frameClassName={frameClassName}>
      <video
        {...video}
        src={src}
        // The file that plays, also once its address is that of the copy in memory.
        data-file={src}
        ref={attach}
        onLoadedMetadata={(e) => {
          retries.current = 0;
          setFailedSrc(null);
          onLoadedMetadata?.(e);
        }}
        onCanPlay={(e) => {
          retries.current = 0;
          setFailedSrc(null);
          onCanPlay?.(e);
        }}
        onError={(e) => {
          const el = e.currentTarget;
          if (loadedRef.current?.fellBack()) return;
          if (el.getAttribute("src") && retries.current < 2) {
            retries.current += 1;
            el.load();
            return;
          }
          setFailedSrc(src ?? "");
          onError?.(e);
        }}
        className={cn("block bg-transparent", className)}
      />
      {failed && (
        <div className={cn("flex items-center justify-between gap-3 border-t border-border bg-card px-3 py-2 text-small text-muted-foreground", errorClassName)}>
          <span>Video could not load.</span>
          <Button size="sm" variant="outline" onClick={reload}>
            Reload video
          </Button>
        </div>
      )}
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
