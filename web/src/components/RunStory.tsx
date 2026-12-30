import { useRef, useState } from "react";
import { changeLabel, type RunDetail } from "../api.ts";
import { cn } from "../cn.ts";
import { momentsOf, pictureOf, sourcesOf, type Story } from "../story.ts";
import { ChapterList, ChapterPlayer, Headline, Mono, type PlayerHandle, Segmented } from "./ui.tsx";

/**
 * What the PR is about, before anything else: the tester's headline and the sentence under it, then the video
 * beside one line per change with how it went. A line plays the video from its moment. A run from before testers
 * wrote a headline leads with the PR's title and lists its checks of the change.
 */
export function RunStory({ r, story, src, quiet }: { r: RunDetail; story: Story; src: (file: string) => string; /** The band has the page's filled button. */ quiet: boolean }) {
  const player = useRef<PlayerHandle>(null);
  const sources = sourcesOf(r.files, r.base_ref, story.sizes);
  const [picked, setPicked] = useState<string | null>(null);
  /** A line played while another video was on stage: the clip starts there once it has loaded. */
  const [startAt, setStartAt] = useState<number | null>(null);
  const [chapter, setChapter] = useState<string | null>(null);
  const source = sources.find((s) => s.id === picked) ?? sources[0];
  const clip = sources.find((s) => s.chapters);

  const moments = momentsOf(story.rows);
  const chapters = source?.chapters ? moments.map(({ at, rows, state }) => ({ at, title: rows.map((x) => x.title).join(", "), state })) : [];
  const picture = source ? pictureOf(r, story.rows, source) : null;
  /** The line last played: it is the one marked where two share a moment. */
  const asked = useRef<string | null>(null);

  const choose = (id: string, at: number | null = null) => {
    setPicked(id);
    setStartAt(at);
    setChapter(null);
  };
  const playFrom = (at: number, key: string) => {
    asked.current = key;
    if (source?.chapters) {
      player.current?.playFrom(at);
      setChapter(key);
    } else if (clip) choose(clip.id, at);
  };

  const stage = source && (
    <div className="min-w-0">
      <ChapterPlayer
        key={source.id}
        ref={player}
        src={src(source.file)}
        chapters={chapters}
        picture={picture && { src: src(picture.file), alt: picture.alt, area: picture.area ?? null }}
        shape={source.size}
        action={source.chapters || source.state ? "Watch the change" : "Watch the test"}
        quiet={quiet}
        startAt={startAt}
        skip={source.chapters ? story.start : 0}
        onChapter={(i) => {
          const rows = moments[i]?.rows ?? [];
          setChapter((rows.find((x) => x.key === asked.current) ?? rows[0])?.key ?? null);
        }}
      />
      {sources.length > 1 && <Segmented label="Video" size="sm" className="mt-3 print:hidden" value={source.id} options={sources.map((s) => ({ value: s.id, label: s.label, ...(s.size ? { title: `${s.size.width}x${s.size.height}` } : {}) }))} onChange={(id) => choose(id)} />}
      {!!r.sizeVideoNotices?.length && (
        <ul aria-label="Screen-size videos" className="mt-3 space-y-1 text-small text-muted-foreground">
          {r.sizeVideoNotices.map((notice) => (
            <li key={notice}>{notice}</li>
          ))}
        </ul>
      )}
    </div>
  );
  const list = story.rows.length > 0 && (
    <ChapterList
      label="What changed"
      current={chapter}
      onPlay={clip ? playFrom : undefined}
      rows={story.rows.map((x) => ({ key: x.key, title: x.title, detail: x.detail, state: x.state, at: x.at, href: x.item && x.state !== "untested" ? `#${x.item}` : null }))}
    />
  );
  const pr = (
    <>
      <Mono className={cn("font-normal text-muted-foreground", story.headline ? "text-small" : "text-title")}>{changeLabel(r)}</Mono> {r.title}
    </>
  );

  return (
    <div className="mt-6 mb-7">
      {story.headline ? (
        <Headline title={story.headline} lead={story.lead} source={pr} />
      ) : (
        <h2 className="text-title font-semibold break-words">{pr}</h2>
      )}
      {(stage || list) && (
        <div className={cn("mt-6 grid gap-x-6 gap-y-5", stage && list && "lg:grid-cols-[minmax(0,1.8fr)_minmax(0,1fr)]")}>
          {stage}
          {list}
        </div>
      )}
    </div>
  );
}
