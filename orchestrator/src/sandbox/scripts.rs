//! Shell scripts the providers run, byte-compatible with the ones the former TypeScript worker wrote.
//! orchestrator/tests/sandbox_scripts.rs compares them with its output (fixtures/scripts.json).

/// Shell-quotes one argument (`q` in TypeScript).
pub fn q(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// Sandbox homes end up unquoted in shell commands, so they are limited to these characters.
pub fn safe_path(p: &str) -> bool {
    p.starts_with('/') && p.len() > 1 && p.chars().all(|c| c.is_ascii_alphanumeric() || "._/-".contains(c))
}

/// Size of a sandbox's own virtual screen on an SSH host; the tester's browser viewport is 1440x900. A run
/// that tests larger screen sizes writes a bigger one (`WxHx24`) to `.gespann-screen` first.
const SCREEN: &str = "1440x900x24";

/// Sets up a sandbox's shell: `HOME` is the sandbox, and Codex's sign-in and global npm installs live
/// below it, so a sandbox works without root and projects sharing a machine stay apart. The machine
/// user's own `~/.codex/config.toml` is linked into each sandbox. A sandbox with its own screen
/// (`.gespann-display`) gets that `DISPLAY`.
pub fn prelude(home: &str) -> String {
    let h = q(home);
    [
        r#"_gespann_user_home="$HOME""#.to_string(),
        format!("export HOME={h} CODEX_HOME={h}/.codex NPM_CONFIG_PREFIX={h}/.npm-global"),
        r#"export PATH="$NPM_CONFIG_PREFIX/bin:$PATH""#.to_string(),
        r#"if [ "$_gespann_user_home" != "$HOME" ] && [ -f "$_gespann_user_home/.codex/config.toml" ] && [ ! -e "$CODEX_HOME/config.toml" ]; then mkdir -p "$CODEX_HOME" && ln -s "$_gespann_user_home/.codex/config.toml" "$CODEX_HOME/config.toml"; fi"#.to_string(),
        r#"if [ "$_gespann_user_home" != "$HOME" ] && [ -z "${PLAYWRIGHT_PATH:-}" ] && [ -d "$_gespann_user_home/.local/lib/node_modules/@playwright/mcp/node_modules" ]; then export PLAYWRIGHT_PATH="$_gespann_user_home/.local/lib/node_modules/@playwright/mcp/node_modules"; fi"#.to_string(),
        r#"if [ "$_gespann_user_home" != "$HOME" ] && [ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -d "$_gespann_user_home/.cache/ms-playwright" ]; then export PLAYWRIGHT_BROWSERS_PATH="$_gespann_user_home/.cache/ms-playwright"; fi"#.to_string(),
        "unset _gespann_user_home".to_string(),
        // A sandbox with its own screen (SSH hosts: see Ssh::screen) uses it instead of the machine's.
        r#"if [ -s "$HOME/.gespann-display" ]; then export DISPLAY="$(cat "$HOME/.gespann-display")"; fi"#.to_string(),
        r#"cd "$HOME" || exit 1"#.to_string(),
    ]
    .join("\n")
}

/// Starts ffmpeg on the sandbox's screen in the background, writing an mp4 to `file`. Few frames: the
/// screen mostly stands still, so a long test stays a small file. CRF 26, not the 32 it was: at 32 small
/// text smeared while a page scrolled, at 26 it stays readable for about 40 % more bytes. A keyframe every 5 s
/// (`-g 25` at 5 fps): x264's default of one per 250 frames is one per 50 s, and a seek in the player
/// decodes from the keyframe before it, so scrubbing a 2000-pixel recording froze the run page.
pub fn record_script(file: &str, own_screen: bool) -> String {
    let f = q(file);
    let mut lines = vec![
        r#"p="$HOME/.gespann-recording""#.to_string(),
        r#"command -v ffmpeg >/dev/null 2>&1 || { echo "ffmpeg is not installed on the sandbox's machine" >&2; exit 1; }"#.to_string(),
        r#"[ -n "${DISPLAY:-}" ] || { echo "the sandbox has no screen (DISPLAY is not set)" >&2; exit 1; }"#.to_string(),
    ];
    // On a shared machine the fallback DISPLAY may show other jobs' windows: record only the sandbox's own screen.
    if own_screen {
        lines.push(r#"[ -s "$HOME/.gespann-display" ] || { echo "the sandbox has no screen of its own (Xvfb is not installed on the machine)" >&2; exit 1; }"#.to_string());
    }
    lines.push(stop_record_script());
    lines.push(format!(r#"mkdir -p "$(dirname {f})"; rm -f {f} {f}.start"#));
    lines.push(r#"s="$(command -v setsid || true)""#.to_string());
    lines.push(format!(
        r#"nohup $s ffmpeg -nostdin -hide_banner -nostats -loglevel info -y -f x11grab -draw_mouse 1 -framerate 5 -i "$DISPLAY" -vf "scale=trunc(iw/2)*2:trunc(ih/2)*2" -c:v libx264 -preset veryfast -crf 26 -g 25 -pix_fmt yuv420p {f} > "$p.log" 2>&1 < /dev/null &"#
    ));
    lines.push(r#"echo $! > "$p.pid""#.to_string());
    // ffmpeg fails at once when it cannot open the screen; give it that moment.
    lines.push("sleep 1".to_string());
    lines.push(r#"kill -0 "$(cat "$p.pid")" 2>/dev/null || { echo "ffmpeg stopped right away: $(tail -c 300 "$p.log")" >&2; rm -f "$p.pid"; exit 1; }"#.to_string());
    // x11grab's input start is the wall-clock time of the first frame, on the same machine as the mirror.
    lines.push(format!(r#"sed -n 's/.*start: \([0-9][0-9]*\.[0-9][0-9]*\), bitrate:.*/\1/p' "$p.log" | head -n 1 > {f}.start"#));
    lines.join("\n")
}

/// Ends the recording with SIGTERM, on which ffmpeg writes the mp4's index, and waits up to 30 s for it.
/// Not SIGINT: a shell starts background commands with SIGINT ignored.
pub fn stop_record_script() -> String {
    [
        r#"p="$HOME/.gespann-recording""#,
        r#"r="$(cat "$p.pid" 2>/dev/null)""#,
        r#"if [ -n "$r" ] && kill -TERM "$r" 2>/dev/null; then i=0; while kill -0 "$r" 2>/dev/null && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done; kill -KILL "$r" 2>/dev/null; fi"#,
        r#"rm -f "$p.pid""#,
        "true",
    ]
    .join("\n")
}

/// Marks a video that has the gespann intro and outro.
const BRANDED: &str = "gespann-replay";

/// A part of the recording that becomes a video of its own: `length` seconds from `start`, counted from
/// the recording's first frame (before any black start is trimmed).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Cut {
    pub name: String,
    pub start: f64,
    pub length: f64,
}

/// One screen size of the mirror, in screen pixels (even): cut out of the video of the change as
/// `change`, or, when the run has none, out of the whole recording as `whole`.
#[derive(Debug, Clone, PartialEq)]
pub struct SizeCut {
    /// The viewport ID for a timeline-based cut.
    pub id: String,
    pub change: String,
    pub whole: String,
    pub w: u32,
    pub h: u32,
}

/// Makes every video of a run from its recording in `out`, each encoded once: the clip of the change
/// (`change`), one per feature-flag state (`flags`), each mirror size cut out (`sizes`) and the recording
/// itself from its first frame that is not black (the screen stays black until the tester opens its
/// browser). Each gets the gespann intro (`intro`, the logo fading in and out) and outro (`outro`, logo
/// and gespann.app) on gespann's blue at its own size in the same encode: the videos are linked from
/// public pull requests. Before, every video was encoded twice, once cut and once more with the cards.
///
/// Every video has a keyframe every 5 s by time (the hosted recorder's keyframes are 50 s apart, and a
/// seek decodes from the keyframe before it, so scrubbing a 2000-pixel recording froze the run page) and
/// its index in front. veryfast, because ultrafast makes the files about twice as large at that spacing.
///
/// Speed (the hosted recorder writes 30 frames a second at up to 4K, and six videos of one run took
/// 464 s): the videos keep at most `MAX_FPS` frames a second (`CAP`), black is looked for in the first
/// `BLACK_SCAN` seconds only, and the clip of the change and every size cut out of it come from one
/// decode (`encs`). Encodes do not run side by side: each already uses every core, and four at once
/// took longer than one after the other.
///
/// The original recording stays available while the videos are cut from a hard link in `work`,
/// so an interrupted encode still leaves a playable recording; `work/videos.done` makes a finished one a no-op. A video whose
/// cards fail is encoded without them; a recording that cannot be encoded at all stays as it was.
/// Prints `branded <file>` per video with the cards and `not branded <file>: <reason>` per one without.
///
/// Also makes the PR comment's `GIF` (see `gif_fn`), cut from the raw recording, so it shows the test
/// and not the cards. Without `whole`, only the clips are made (the change, its sizes and the flags), not
/// the GIF or the whole recording: a test whose result stands only through those clips (`work/clips.done`).
///
/// `plan_script` runs first: it narrows each clip to the moments where the app is on the screen and something
/// happens, and starts the whole recording at the app's first page. The windows and `gaps` given here are what a
/// clip keeps when the plan has no line for it.
#[allow(clippy::too_many_arguments)]
pub fn videos_script(out: &str, work: &str, intro: &str, outro: &str, change: Option<&Cut>, flags: &[Cut], sizes: &[SizeCut], whole: bool, keep_whole_if_clipped: bool) -> String {
    videos_script_with_gaps(out, work, intro, outro, change, flags, sizes, whole, keep_whole_if_clipped, &[])
}

// Drop gaps after viewport tracking, which must still use the recording clock.
// Retiming by elapsed gap duration preserves variable frame rates and real waits inside checks.
#[allow(clippy::too_many_arguments)]
pub fn videos_script_with_gaps(out: &str, work: &str, intro: &str, outro: &str, change: Option<&Cut>, flags: &[Cut], sizes: &[SizeCut], whole: bool, keep_whole_if_clipped: bool, gaps: &[(f64, f64)]) -> String {
    let mut skip = String::new();
    let mut removed = 0.0;
    if !gaps.is_empty() && change.is_some() {
        let select = gaps.iter().map(|(a,b)| format!("gte(t,{a:.3})*lt(t,{b:.3})")).collect::<Vec<_>>().join("+");
        let offset = gaps.iter().map(|(a,b)| format!("{:.3}*gte(PTS*TB,{b:.3})", b-a)).collect::<Vec<_>>().join("+");
        skip = format!("select='not({select})',setpts='PTS-({offset})/TB',");
        removed = gaps.iter().map(|(a,b)| b-a).sum::<f64>();
    }

    let (i, o) = (q(intro), q(outro));
    let filter = format!("{};{};${{pre}}format=yuv420p,setsar=1[m];[c1][m][c2]concat=n=3:v=1:a=0[v]", card("[1:v]", "$iw", "$ih", "${w}", "${h}", INTRO_FADE, "c1"), card("[2:v]", "$ow", "$oh", "${w}", "${h}", OUTRO_FADE, "c2"));
    let x264 = x264("\"$crf\"");
    let done = if whole { "videos.done" } else { "clips.done" };
    let mut lines = vec![
        format!("cd {} 2>/dev/null || exit 0", q(out)),
        format!("raw={}; done={}; graph={}", q(&format!("{work}/recording.raw.mp4")), q(&format!("{work}/{done}")), q(&format!("{work}/video.ffgraph"))),
        r#"[ -e "$done" ] && exit 0"#.to_string(),
        // A GIF the tester left there is not gespann's.
        format!("rm -f {GIF} {GIF}.part"),
        // A link could point anywhere; collect() skips links too.
        r#"if [ ! -s "$raw" ]; then { [ -f recording.mp4 ] && [ ! -L recording.mp4 ] && [ -s recording.mp4 ]; } || exit 0; ln recording.mp4 "$raw" || exit 0; fi"#.to_string(),
        // FFmpeg 9 removed -filter_complex_script; FFmpeg 5 needs it.
        r#"graph_opt=-filter_complex_script; if ffmpeg -nostdin -hide_banner -/filter_complex /dev/null -version >/dev/null 2>&1; then graph_opt=-/filter_complex; fi"#.to_string(),
        // The header and first frame suffice when the screen starts on the app. Only an initially
        // black recording needs a scan, and the first actual transition ends it.
        format!(r#"info="$(ffmpeg -nostdin -nostats -hide_banner -i "$raw" -vf 'trim=end_frame=1,{BLACK},metadata=mode=print:key=lavfi.black_start' -frames:v 1 -an -f null - 2>&1)""#),
        r#"b="#.to_string(),
        if whole {
            format!(r#"if printf '%s\n' "$info" | grep -q 'lavfi\.black_start=0$'; then
  b="$(ffmpeg -nostdin -nostats -hide_banner -t {BLACK_SCAN} -i "$raw" -vf '{BLACK},metadata=mode=select:key=lavfi.black_end' -frames:v 1 -an -f null - 2>&1 | sed -n 's/.*black_start:0 black_end:\([0-9.]*\).*/\1/p' | head -n 1)"
fi"#)
        } else { String::new() },
        LENGTH.to_string(),
        // A video that is black throughout keeps its start.
        r#"s=0; if [ -n "$b" ] && [ -n "$d" ] && awk -v b="$b" -v d="$d" 'BEGIN { exit !(b < d - 0.5) }'; then s="$b"; fi"#.to_string(),
        SIZE.to_string(),
        // Read once first: ffmpeg loops a card that does not decode for ever.
        format!(r#"brand=0; if test -s {i} && test -s {o}; then brand=1; for c in {i} {o}; do ffmpeg -nostdin -v error -i "$c" -f null - >/dev/null 2>&1 || {{ echo "not branded: ffmpeg cannot read $c"; brand=0; break; }}; done; fi"#),
        r#"within() { [ -n "$d" ] && awk -v s="$1" -v d="$d" 'BEGIN { exit !(s < d) }'; }"#.to_string(),
        // plan <clip> <from> <seconds> <removed seconds> <filters>: what the next encodes of that clip keep.
        r#"plan() { l="$(grep "^$1 " "$plans" 2>/dev/null | head -n 1)"; if [ -n "$l" ]; then cs="$(printf '%s\n' "$l" | cut -d' ' -f2)"; cl="$(printf '%s\n' "$l" | cut -d' ' -f3)"; removed="$(printf '%s\n' "$l" | cut -d' ' -f4)"; edits="$(printf '%s\n' "$l" | cut -d' ' -f5)"; else cs="$2"; cl="$3"; removed="$4"; edits="$5"; fi; }"#.to_string(),
        // enc <file> <from> <seconds or -> <w> <h> <@viewport, overview, or -> <crf>: one encode of part of the
        // recording, with the cards when they work. `.part`, not `.mp4`: a half file is never collected.
        "cs=; cl=; edits=; removed=0; ge=; gl=0".to_string(),
        r#"enc() {"#.to_string(),
        r#"  f="$1"; ss="$2"; len=; [ "$3" = - ] || len="-t $3"; w="$4"; h="$5"; crf="$7"; pre="#.to_string(),
        r#"  rm -f "$f.part""#.to_string(),
        format!(r#"  case "$6" in -) pre="[0:v]{CAP},";; @*) id="${{6#@}}"; pre="$(cat "$tracks-$id.filter" 2>/dev/null)" && [ -n "$pre" ] || return 1; pre="[0:v]null[$id-in];$pre;[$id-out]";; overview) pre="[0:v]{CAP},scale=$w:$h:force_original_aspect_ratio=decrease,pad=$w:$h:(ow-iw)/2:(oh-ih)/2,";; *) return 1;; esac"#),
        r#"  case "$f" in change*.mp4) pre="$pre$edits";; esac"#.to_string(),
        r#"  if [ "$brand" = 1 ] && [ -n "$w" ] && [ -n "$h" ]; then"#.to_string(),
        r#"    iw=$((w * 6 / 10)); ih=$((h * 3 / 10)); ow=$((w * 9 / 10)); oh=$((h * 6 / 10))"#.to_string(),
        // Variable frame rate: the recording has its own frames a second (at most `MAX_FPS` kept), the cards
        // 25, and neither is resampled. -fps_mode is ffmpeg 5.1 and later, -vsync the same option before it.
        format!(
            r#"    printf '%s\n' "{filter}" > "$graph" || return 1; e=; for m in {MODES}; do r="$(ffmpeg -nostdin -loglevel error -y -ss "$ss" $len -i "$raw" -loop 1 -t {INTRO_SECS} -framerate 25 -i {i} -loop 1 -t 2.8 -framerate 25 -i {o} "$graph_opt" "$graph" -map '[v]' -an $m {x264} -metadata comment={BRANDED} "$f.part" 2>&1)" && test -s "$f.part" && mv "$f.part" "$f" && {{ echo "branded $f"; return 0; }}; e="$e${{e:+ / }}$m: $(printf '%s\n' "$r" | tail -n 1 | cut -c1-150)"; done"#
        ),
        // The last line ffmpeg wrote with each option names the reason.
        r#"    echo "not branded $f: $e""#.to_string(),
        r#"  elif [ "$brand" = 1 ]; then echo "not branded $f: ffmpeg names no video size"; fi"#.to_string(),
        // Without the cards the frames stay variable too: an mp4 is written at a constant rate otherwise, every frame repeated up to the source's.
        format!(r#"  printf '%s\n' "${{pre}}format=yuv420p[v]" > "$graph" || return 1; for m in {MODES}; do ffmpeg -nostdin -loglevel error -y -ss "$ss" $len -i "$raw" "$graph_opt" "$graph" -map '[v]' -an $m {x264} "$f.part" && test -s "$f.part" && mv "$f.part" "$f" && return 0; done"#),
        r#"  rm -f "$f.part"; return 1"#.to_string(),
        "}".to_string(),
    ];
    if whole {
        lines.extend(gif_fn());
    }
    lines.push(format!("plans={}", q(&format!("{work}/{PLAN}"))));
    if whole {
        lines.push(r#"p="$(sed -n 's/^recording\.mp4 \([0-9.]*\)$/\1/p' "$plans" 2>/dev/null | head -n 1)"; if [ -n "$p" ] && awk -v p="$p" -v s="$s" -v d="$d" 'BEGIN { exit !(p > s && p < d - 0.5) }'; then s="$p"; fi"#.to_string());
    }
    let plan = |c: &Cut, skip: &str, removed: f64| format!("plan {} {} {} {removed:.3} {}", q(&c.name), c.start, c.length, q(skip));
    // The clips count from the recording's first frame: cut from it before its black start is trimmed.
    let clip = |c: &Cut, extra: &str| format!("if within \"$cs\"; then enc {} \"$cs\" \"$cl\" \"$W\" \"$H\" - 26{extra}; fi", q(&c.name));
    // The GIF shows the clip of the change, else the flag's on state, else the whole test: the first of them made.
    let gif_from = |c: &Cut| format!("[ -n \"${{g:-}}\" ] || {{ g={}\" $cs $cl\"; ge=\"$edits\"; gl=\"$removed\"; }}", q(&c.name));
    let selector = |z: &SizeCut| format!("@{}", z.id);
    let size_out = |file: &str, z: &SizeCut| Out { file: file.to_string(), w: z.w.to_string(), h: z.h.to_string(), viewport: Some(z.id.clone()), crf: 24 };
    let tracked: Vec<_> = sizes.iter().map(|z| q(&format!("{}:{}:{}", z.id, z.w, z.h))).collect();
    if !tracked.is_empty() {
        lines.push(format!("tracks={}", q(&format!("{work}/mirror-video"))));
        lines.push(format!(r#"duration=
if [ ! -s recording.mp4.start ] && [ -s {before} ] && [ -s {after} ]; then
  duration="$(ffprobe -v error -select_streams v:0 -show_entries stream=duration -of csv=p=0 "$raw" 2>/dev/null)" || duration=
fi
track() {{
  rm -f "$tracks"-*.filter "$tracks"-*.overview
  seconds="$(awk -v d="$d" -v s="$1" -v len="$2" 'BEGIN {{ remaining=d-s; print (len == "-" || remaining < len) ? remaining : len }}')"
  gespann mirror-video-tracks {} recording.mp4.start "$tracks" "$1" "$seconds" "$W" "$H" {} --recording-duration "${{duration:-0}}" || rm -f "$tracks"-*.filter "$tracks"-*.overview
}}"#, q(&format!("{work}/mirror-timeline.jsonl")), tracked.join(" "), before = q(&format!("{work}/recording.before")), after = q(&format!("{work}/recording.after"))));
        lines.push(r#"size_video() {
  if [ -s "$tracks-${6#@}.filter" ] && enc "$@" 24; then return 0; fi
  if enc "$1" "$2" "$3" "$4" "$5" overview 24; then
    : > "$tracks-${6#@}.overview"
  fi
}"#.to_string());
    }
    let track = |ss: &str, len: &str| if tracked.is_empty() { String::new() } else { format!("track {ss} {len}; ") };
    let mut sized = false;
    if let Some(c) = change {
        let found = format!("changed=1; {}", gif_from(c));
        lines.push(plan(c, &skip, removed));
        if sizes.is_empty() {
            lines.push(clip(c, &format!(" && {{ {found}; }}")));
        } else {
            // The clip of the change and every size cut out of it from one decode of that part; when that
            // fails, each on its own as before.
            let outs: Vec<Out> = std::iter::once(Out { file: c.name.clone(), w: "${W}".into(), h: "${H}".into(), viewport: None, crf: 26 }).chain(sizes.iter().map(|z| size_out(&z.change, z))).collect();
            lines.push(format!("if within \"$cs\"; then {}if {}; then sized=1; {found}; else {}; fi; fi", track("\"$cs\"", "\"$cl\""), encs("\"$cs\"", "\"$cl\"", &outs, &i, &o, "${edits}"), clip(c, &format!(" && {{ {found}; }}"))));
            sized = true;
        }
    }
    for c in flags {
        lines.push(plan(c, "", 0.0));
        lines.push(clip(c, &if c.name == FLAG_ON { format!(" && {{ {}; }}", gif_from(c)) } else { String::new() }));
    }
    // Each size from the change's own part of the recording when it has a clip, else from the whole test.
    if !sizes.is_empty() && (whole || change.is_some()) {
        let one_by_one = |file: &str, start: &str, length: &str, z: &SizeCut|
            format!("  size_video {} {start} {length} {} {} {}", q(file), z.w, z.h, q(&selector(z)));
        let change_size = |z: &SizeCut| one_by_one(&z.change, "\"$cs\"", "\"$cl\"", z);
        let notice = |file: &str, id: &str| format!(
            r#"if [ ! -s {f} ]; then echo 'size video {file} encode-failed'; elif [ -e "$tracks-{id}.overview" ]; then echo 'size video {file} overview'; fi"#,
            f = q(file),
        );
        if let Some(c) = change {
            lines.push(plan(c, &skip, removed));
        }
        lines.push("if [ -n \"${changed:-}\" ]; then".to_string());
        if sized {
            lines.push("  if [ -z \"${sized:-}\" ]; then".to_string());
            lines.extend(sizes.iter().map(|z| format!("  {}", change_size(z))));
            lines.push("  fi".to_string());
        } else {
            lines.extend(sizes.iter().map(change_size));
        }
        lines.extend(sizes.iter().map(|z| notice(&z.change, &z.id)));
        if whole {
            lines.push("else".to_string());
            let outs: Vec<Out> = sizes.iter().map(|z| size_out(&z.whole, z)).collect();
            lines.push(format!("  {}{} || {{", track("\"$s\"", "-"), encs("\"$s\"", "-", &outs, &i, &o, "")));
            lines.extend(sizes.iter().map(|z| one_by_one(&z.whole, "\"$s\"", "-", z)));
            lines.push("  }".to_string());
            lines.extend(sizes.iter().map(|z| notice(&z.whole, &z.id)));
        }
        lines.push("fi".to_string());
    }
    lines.push(r#"if [ -n "${tracks:-}" ]; then rm -f "$tracks"-*.filter "$tracks"-*.overview; fi; rm -f "$plans""#.to_string());
    if !whole {
        // Nothing else is ever cut from this recording: it goes, or it would stay in `work` (the proof's
        // cleanup deletes only `out`).
        lines.extend([r#": > "$done"; rm -f "$raw" "$graph" recording.mp4"#.to_string(), "true".to_string()]);
        return lines.join("\n");
    }
    // From the raw recording before it is encoded: the GIF has no cards.
    lines.push(r#"if [ -n "${g:-}" ]; then gif $g; else gif recording.mp4 "$s" -; fi"#.to_string());
    if keep_whole_if_clipped {
        lines.extend([
            // Last, from the black start. When ffmpeg cannot encode it, its index still goes to the front, or
            // it stays as it was recorded.
            r#"enc recording.mp4 "$s" - "$W" "$H" - 26 || { ffmpeg -nostdin -loglevel error -y -i "$raw" -c copy -movflags +faststart -f mp4 recording.mp4.part && test -s recording.mp4.part && mv recording.mp4.part recording.mp4; } || mv -f "$raw" recording.mp4"#.to_string(),
            r#"rm -f recording.mp4.part "$graph"; [ -s recording.mp4 ] && rm -f "$raw"; : > "$done""#.to_string(),
            "true".to_string(),
        ]);
    } else {
        // On a passing run that already has a clip of the change (or flag clips), skip encoding and
        // storing the full recording: change.mp4 + GIF carry the proof at a fraction of the time and disk.
        lines.extend([
            r#"if [ -n "${changed:-}" ] || [ -s change-flag-on.mp4 ]; then"#.to_string(),
            r#"  rm -f "$raw" "$graph" recording.mp4; : > "$done""#.to_string(),
            r#"else"#.to_string(),
            r#"  enc recording.mp4 "$s" - "$W" "$H" - 26 || { ffmpeg -nostdin -loglevel error -y -i "$raw" -c copy -movflags +faststart -f mp4 recording.mp4.part && test -s recording.mp4.part && mv recording.mp4.part recording.mp4; } || mv -f "$raw" recording.mp4"#.to_string(),
            r#"  rm -f recording.mp4.part "$graph"; [ -s recording.mp4 ] && rm -f "$raw"; : > "$done""#.to_string(),
            r#"fi"#.to_string(),
            "true".to_string(),
        ]);
    }
    lines.join("\n")
}

/// The plan `plan_script` leaves for `videos_script`, in the work dir.
pub const PLAN: &str = "clips.plan";
/// What `ffmpeg -i` says in `$info`: the length in seconds as `$d`, the size as `$W` and `$H`.
const LENGTH: &str = r#"d="$(printf '%s\n' "$info" | sed -n 's/.*Duration: \([0-9]*\):\([0-9]*\):\([0-9.]*\).*/\1 \2 \3/p' | head -n 1 | awk '{ print $1 * 3600 + $2 * 60 + $3 }')""#;
const SIZE: &str = r#"wh="$(printf '%s\n' "$info" | sed -n 's/.*Video: .*, \([0-9][0-9]*\)x\([0-9][0-9]*\)[] ,[].*/\1 \2/p' | head -n 1)"; W=; H=; [ -n "$wh" ] && { W="${wh% *}"; H="${wh#* }"; }"#;

/// Plans the clips from what the recording shows (`gespann clip-plan`, src/verify/clip-plan.ts) and leaves the plan
/// for `videos_script`. Prints `planned <clip> <seconds>` per clip it has a plan for, `chapter <seconds> <check>` per
/// check in the clip of the change, and `no clip plan: <reason>`. Best effort: an older gespann in the sandbox, or a
/// recording it cannot read, leaves no plan.
pub fn plan_script(out: &str, work: &str, change: Option<&Cut>, flags: &[Cut], whole: bool) -> String {
    let windows: String = change.iter().map(|c| (*c, "change")).chain(flags.iter().map(|c| (c, if c.name == FLAG_ON { "on" } else { "off" })))
        .map(|(c, pick)| format!(" {}", q(&format!("{}:{pick}:{}:{}", c.name, c.start, c.length)))).collect();
    [
        format!("cd {} 2>/dev/null || exit 0", q(out)),
        format!("plans={}; rm -f \"$plans\"", q(&format!("{work}/{PLAN}"))),
        find_raw(work),
        r#"info="$(ffmpeg -nostdin -hide_banner -i "$raw" 2>&1)""#.to_string(),
        LENGTH.to_string(),
        SIZE.to_string(),
        r#"{ [ -n "$d" ] && [ -n "$W" ]; } || exit 0"#.to_string(),
        format!(
            r#"why="$(gespann clip-plan {} "$raw" recording.mp4.start "$plans" "$d" "$W" "$H"{windows}{} 2>&1 >/dev/null)" || {{ rm -f "$plans"; why="clip plan: $(printf '%s\n' "$why" | tail -n 1)"; }}"#,
            q(work), if whole { " --whole" } else { "" },
        ),
        r#"why="$(printf '%s\n' "$why" | sed -n 's/^clip plan: //p' | tail -n 1 | cut -c1-200)"; [ -z "$why" ] || echo "no clip plan: $why""#.to_string(),
        r#"awk '/^change/ { print "planned", $1, $3 - $4 } /^chapter /' "$plans" 2>/dev/null"#.to_string(),
        "true".to_string(),
    ]
    .join("\n")
}

/// The recording as `$raw`. `videos_script` links it into the work dir; a run taken over meanwhile finds it there.
fn find_raw(work: &str) -> String {
    format!("raw={}; [ -s \"$raw\" ] || raw=recording.mp4\n{{ [ -f \"$raw\" ] && [ ! -L \"$raw\" ]; }} || exit 0", q(&format!("{work}/recording.raw.mp4")))
}

/// Finds the stretches of the clip of the change (`length` seconds of the recording from `start`) in which the
/// screen stands still for `STILL` seconds or more, and prints each as `still <from> <to>`, in seconds from the
/// clip's start. A frame counts as still when it differs from the last one that did not in at most `STILL_BLOCKS`
/// 8x8 blocks, whatever the size of the screen: a blinking caret and the recording's own noise do not count; a new
/// number, a ticked box, a toast, a spinner or the pointer does. Prints nothing when ffmpeg cannot read the
/// recording: the clip then keeps its waits.
pub fn still_script(out: &str, work: &str, start: f64, length: f64) -> String {
    [
        format!("cd {} 2>/dev/null || exit 0", q(out)),
        find_raw(work),
        // mpdecimate takes the blocks as a share of (w/16)*(h/16), so the share depends on the screen.
        format!(r#"frac="$(ffmpeg -nostdin -hide_banner -i "$raw" 2>&1 | sed -nE 's/.*Video: .*[ ,]([0-9]{{2,5}})x([0-9]{{2,5}})[ ,].*/\1 \2/p' | head -n 1 | awk '{{ n = int($1 / 16) * int($2 / 16); if (n > 0) printf "%.7f", ({STILL_BLOCKS} + 0.5) / n }}')""#),
        r#"[ -n "$frac" ] || exit 0"#.to_string(),
        format!(r#"ffmpeg -nostdin -nostats -hide_banner -ss {start} -t {length} -i "$raw" -an -vf "{CAP},mpdecimate=hi=16320:lo=768:frac=$frac,showinfo" -f null - 2>&1 | sed -nE 's/.*pts_time:([0-9.]+).*/\1/p' | awk -v end={length} '{{ if (NR > 1 && $1 - p >= {STILL}) print "still", p, $1; p = $1 }} END {{ if (NR && end - p >= {STILL}) print "still", p, end }}'"#),
        "true".to_string(),
    ]
    .join("\n")
}

/// Measured on browser pixels: a caret of 2 x 20 pixels touches up to 10 of mpdecimate's overlapping blocks, the
/// pointer 14, a total that goes from 40.00 to 36.00 18, a ticked box 22.
const STILL_BLOCKS: u32 = 12;
/// Shorter pauses stay in the clip of the change.
const STILL: f64 = 2.2;
/// How long the intro card runs in front of a video that has the cards.
pub const INTRO_SECS: f64 = 1.6;

/// The most frames a second a video keeps. The hosted recorder writes 30, and encoding scales with the
/// frames: at 10 a 2176x2160 recording of 10 minutes took 32 s instead of 59 s, with files about as large.
/// A screen that mostly stands still loses nothing to see; the self-hosted recorder writes 5.
pub const MAX_FPS: u32 = 10;
/// Drops frames closer than 1/`MAX_FPS` s to the last one kept, and never repeats one (the `fps` filter
/// would double each frame of a 5-frame recording). The output must then be written with variable frame rate.
const CAP: &str = "select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.099)'";
const BLACK: &str = "blackdetect=d=1:pix_th=0.02:pic_th=0.999";
/// `-fps_mode vfr` is ffmpeg 5.1 and later, `-vsync vfr` the same option before it.
const MODES: &str = r#""-fps_mode vfr" "-vsync vfr""#;
/// The screen is black only until the tester opens its browser: the first 5 minutes are looked at.
const BLACK_SCAN: u32 = 300;
const INTRO_FADE: &str = "fade=t=in:st=0.1:d=0.5:alpha=1,fade=t=out:st=1.2:d=0.4:alpha=1";
const OUTRO_FADE: &str = "fade=t=in:st=0.1:d=0.5:alpha=1";

/// H.264 High at level 5.1, which every iPhone since 2015 decodes in hardware (up to 4096x2304). The level is
/// set, not derived: with variable frame rate the cards' concat gives a time base of 1/1000000, x264 takes that
/// for the frame rate and wrote level 6.2, and Safari on iOS refuses to play anything above 5.2.
/// Use the same quantizer ratio for I and P frames. The forced seek points on a stationary
/// screen otherwise repeatedly encode the same text at a higher bitrate.
fn x264(crf: &str) -> String {
    format!("-c:v libx264 -preset veryfast -crf {crf} -profile:v high -level:v 5.1 -x264-params ipratio=1 -force_key_frames 'expr:gte(t,n_forced*5)' -pix_fmt yuv420p -movflags +faststart -f mp4")
}

/// A card: the image `input` fitted into a `bw` x `bh` box at the center of a `w` x `h` field of gespann's
/// blue, as `[out]`. The intro logo is small, the outro has text to read.
fn card(input: &str, bw: &str, bh: &str, w: &str, h: &str, fade: &str, out: &str) -> String {
    format!("{input}scale=w={bw}:h={bh}:force_original_aspect_ratio=decrease,format=rgba,{fade}[{out}l];color=c=0x3a27e8:s={w}x{h}:r=25[{out}b];[{out}b][{out}l]overlay=(W-w)/2:(H-h)/2:shortest=1,format=yuv420p,setsar=1[{out}]")
}

/// One video `encs` makes: `w` x `h` (shell words), cut with the viewport filter or the whole screen.
struct Out {
    file: String,
    w: String,
    h: String,
    viewport: Option<String>,
    crf: u32,
}

/// A command that makes every video of `outs` from one decode of the recording from `ss` for `len`
/// seconds (`-`: to its end), with the cards when they work, else plain. Succeeds only when all came out;
/// otherwise it leaves none, and the caller makes each on its own (`enc`), which says why one has no cards.
fn encs(ss: &str, len: &str, outs: &[Out], i: &str, o: &str, skip: &str) -> String {
    let n = outs.len();
    let labels = |p: &str| (1..=n).map(|k| format!("[{p}{k}]")).collect::<String>();
    let len = if len == "-" { String::new() } else { format!("-t {len} ") };
    let mut branded = vec![format!("[1:v]split={n}{}", labels("i")), format!("[2:v]split={n}{}", labels("o")), format!("[0:v]split={n}{}", labels("r"))];
    let mut plain = vec![format!("[0:v]split={n}{}", labels("r"))];
    for (k, out) in outs.iter().enumerate().map(|(k, out)| (k + 1, out)) {
        let (w, h) = (&out.w, &out.h);
        let crop = match out.viewport.as_deref() {
            Some(id) => format!(r#"[r{k}]null[{id}-in];$(cat "$tracks-{id}.filter");[{id}-out]"#),
            None => format!("[r{k}]{CAP},"),
        };
        branded.push(card(&format!("[i{k}]"), &format!("$(({w} * 6 / 10))"), &format!("$(({h} * 3 / 10))"), w, h, INTRO_FADE, &format!("a{k}")));
        branded.push(card(&format!("[o{k}]"), &format!("$(({w} * 9 / 10))"), &format!("$(({h} * 6 / 10))"), w, h, OUTRO_FADE, &format!("z{k}")));
        branded.push(format!("{crop}{skip}format=yuv420p,setsar=1[m{k}];[a{k}][m{k}][z{k}]concat=n=3:v=1:a=0[v{k}]"));
        plain.push(format!("{crop}{skip}format=yuv420p[v{k}]"));
    }
    let files = |suffix: &str| outs.iter().map(|out| q(&format!("{}{suffix}", out.file))).collect::<Vec<_>>().join(" ");
    let parts = files(".part");
    let written = outs.iter().map(|out| format!("test -s {}", q(&format!("{}.part", out.file)))).collect::<Vec<_>>().join(" && ");
    let moved = outs.iter().map(|out| format!("mv {} {}", q(&format!("{}.part", out.file)), q(&out.file))).collect::<Vec<_>>().join(" && ");
    let said = outs.iter().map(|out| format!("echo {}", q(&format!("branded {}", out.file)))).collect::<Vec<_>>().join("; ");
    // Done only when every file was moved into place; else none is left and each is made on its own.
    let fin = |say: &str| format!("if {moved}; then {say}ok=1; fi; break");
    let maps = |meta: &str| outs.iter().enumerate().map(|(k, out)| format!("-map '[v{}]' -an $m {}{meta} {}", k + 1, x264(&out.crf.to_string()), q(&format!("{}.part", out.file)))).collect::<Vec<_>>().join(" ");
    let ready = outs.iter().filter_map(|out| out.viewport.as_deref())
        .map(|id| format!(r#"[ -s "$tracks-{id}.filter" ] && "#)).collect::<String>();
    let run = |inputs: &str, graph: &[String], meta: &str| format!(r#"{ready}printf '%s\n' "{}" > "$graph" && ffmpeg -nostdin -loglevel error -y -ss {ss} {len}-i "$raw" {inputs}"$graph_opt" "$graph" {} >/dev/null 2>&1 && {written}"#, graph.join(";"), maps(meta));
    let cards = format!("-loop 1 -t {INTRO_SECS} -framerate 25 -i {i} -loop 1 -t 2.8 -framerate 25 -i {o} ");
    let wh = outs.iter().filter(|out| out.w.starts_with('$')).map(|out| format!(" && [ -n \"{}\" ] && [ -n \"{}\" ]", out.w, out.h)).collect::<String>();
    format!(
        r#"{{ rm -f {all} {parts}; ok=; if [ "$brand" = 1 ]{wh}; then for m in {MODES}; do if {}; then {}; fi; done; else for m in {MODES}; do if {}; then {}; fi; done; fi; rm -f {parts}; [ -n "$ok" ] || {{ rm -f {all}; false; }}; }}"#,
        run(&cards, &branded, &format!(" -metadata comment={BRANDED}")),
        fin(&format!("{said}; ")),
        run("", &plain, ""),
        fin(""),
        all = files(""),
    )
}

/// The short animated GIF of the tester's path that the PR comment shows at its top (`GIF` in
/// src/server/comment.ts): GitHub plays no video in a comment, but it shows a GIF.
pub const GIF: &str = "change.gif";
/// GitHub shows a larger image from another site only as a link; the GIF stays well below.
pub const GIF_MAX: u64 = 4 * 1024 * 1024;
/// The flag's on state, which the GIF shows when the run has no clip of the change.
const FLAG_ON: &str = "change-flag-on.mp4";

/// `gif <name> <from> <seconds or ->`: makes `GIF` from that part of the raw recording `$raw` (length
/// `$d`), the part the video `<name>` shows, without the cards. Sped up to about 16 s (at least 2x; a long
/// test becomes a time-lapse, since a tester's screen mostly stands still), at most 720 pixels wide. A GIF
/// over `GIF_MAX` is made again narrower and with fewer frames; when none fits, or ffmpeg fails, there is
/// none and the PR comment stays as it was. Prints `gif <name> <speed> <width> <bytes>` or `no gif: <reason>`.
fn gif_fn() -> Vec<String> {
    vec![
        "gif() {".to_string(),
        r#"  gn="$1"; gs="$2"; gt=; [ "$3" = - ] || gt="-t $3""#.to_string(),
        r#"  [ -n "$d" ] || { echo "no gif: ffmpeg names no length for $gn"; return 0; }"#.to_string(),
        r#"  edit="$ge"; lost="$gl""#.to_string(),
        r#"  gx="$(awk -v lost="$lost" -v d="$d" -v s="$gs" -v l="$3" 'BEGIN { e = d - s; if (l != "-" && l + 0 < e) e = l + 0; x = (e - lost) / 16; if (x < 2) x = 2; printf "%.2f", x }')""#.to_string(),
        // A screen mostly stands still: the palette counts only what changes, and only changed rectangles are stored.
        r#"  for a in "720 8" "560 6" "400 5"; do"#.to_string(),
        r#"    gw="${a% *}"; gr="${a#* }""#.to_string(),
        format!(r#"    ffmpeg -nostdin -loglevel error -y -ss "$gs" $gt -i "$raw" -an -vf "${{edit}}setpts=PTS/$gx,fps=$gr,scale=w='min($gw,iw)':h=-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle" -t 20 -loop 0 -f gif {GIF}.part || {{ rm -f {GIF}.part; echo "no gif: ffmpeg could not make one from $gn"; return 0; }}"#),
        format!(r#"    gb="$(wc -c < {GIF}.part | tr -d ' ')""#),
        format!(r#"    if [ -n "$gb" ] && [ "$gb" -gt 0 ] && [ "$gb" -le {GIF_MAX} ]; then mv {GIF}.part {GIF} && echo "gif $gn $gx $gw $gb"; return 0; fi"#),
        "  done".to_string(),
        format!("  rm -f {GIF}.part"),
        format!(r#"  echo "no gif: larger than {GIF_MAX} bytes even at 400 pixels""#),
        "}".to_string(),
    ]
}

/// Starts a virtual screen for the sandbox at `dir` unless it has a live one, and writes its display to
/// `dir/.gespann-display` (which `prelude` exports). Does nothing on a machine without `DISPLAY` or Xvfb.
pub fn screen_script(dir: &str) -> String {
    let f = q(&format!("{dir}/.gespann-display"));
    let screen = q(&format!("{dir}/.gespann-screen"));
    [
        format!("f={f}"),
        r#"if [ -z "${DISPLAY:-}" ] || ! command -v Xvfb >/dev/null 2>&1; then rm -f "$f" "$f.pid" "$f.size"; exit 0; fi"#.to_string(),
        format!(r#"size="$(grep -xE '[0-9]{{3,4}}x[0-9]{{3,4}}x24' {screen} 2>/dev/null || echo {SCREEN})""#),
        r#"if [ -s "$f" ] && [ -s "$f.pid" ] && kill -0 "$(cat "$f.pid")" 2>/dev/null; then"#.to_string(),
        format!(r#"  [ "$(cat "$f.size" 2>/dev/null || echo {SCREEN})" = "$size" ] && exit 0"#),
        // Another size: this screen goes, the new one gets a new display number.
        r#"  kill "$(cat "$f.pid")" 2>/dev/null"#.to_string(),
        "fi".to_string(),
        r#"rm -f "$f" "$f.pid" "$f.n" "$f.size""#.to_string(),
        r#"s="$(command -v setsid || true)""#.to_string(),
        r#"nohup $s Xvfb -displayfd 3 -screen 0 "$size" -nolisten tcp 3> "$f.n" > /dev/null 2>&1 < /dev/null &"#.to_string(),
        r#"echo $! > "$f.pid""#.to_string(),
        r#"echo "$size" > "$f.size""#.to_string(),
        r#"i=0; while [ ! -s "$f.n" ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done"#.to_string(),
        r#"n="$(tr -dc 0-9 < "$f.n")"; rm -f "$f.n""#.to_string(),
        r#"if [ -z "$n" ]; then kill "$(cat "$f.pid")" 2>/dev/null; rm -f "$f.pid"; echo "Xvfb did not start" >&2; exit 1; fi"#.to_string(),
        r#"echo ":$n" > "$f""#.to_string(),
    ]
    .join("\n")
}

/// Lite's existing display stays available for health checks. An override has its own display,
/// which the browser and recorder read through the sandbox prelude.
pub fn lite_screen_script(dir: &str) -> String {
    [
        format!("f={}; requested={}", q(&format!("{dir}/.gespann-display")), q(&format!("{dir}/.gespann-screen"))),
        r#"if [ ! -s "$requested" ]; then"#.to_string(),
        format!(r#"  if [ -e "$f" ] || [ -e "$f.pid" ]; then ( {} ); fi"#, stop_screen_script(dir)),
        "  exit 0".to_string(),
        "fi".to_string(),
        // A custom image can still supply its own display without Lite's X11 utilities.
        r#"[ -n "${DISPLAY:-}" ] && command -v Xvfb >/dev/null 2>&1 && command -v xdpyinfo >/dev/null 2>&1 || exit 0"#.to_string(),
        format!("(\n{}\n) || exit $?", screen_script(dir)),
        r#"size="$(cat "$f.size")""#.to_string(),
        r#"actual="$(xdpyinfo -display "$(cat "$f")" 2>/dev/null | awk '/dimensions:/ {print $2; exit}')""#.to_string(),
        r#"[ -n "$size" ] && [ "$actual" = "${size%x24}" ] || { echo "could not open the Lite display at ${size%x24} (found ${actual:-no display}); check the requested size and the sandbox display" >&2; exit 1; }"#.to_string(),
    ]
    .join("\n")
}

/// Also forgets a bigger size a run asked for, so the next job starts with the default screen.
pub fn stop_screen_script(dir: &str) -> String {
    format!(
        r#"f={}; p="$(cat "$f.pid" 2>/dev/null)"; [ -n "$p" ] && kill "$p" 2>/dev/null; rm -f "$f" "$f.pid" "$f.size" {}; exit 0"#,
        q(&format!("{dir}/.gespann-display")),
        q(&format!("{dir}/.gespann-screen"))
    )
}

/// Checks out gespann at `git_ref` (the commit the worker resolved, runner.rs) and runs it by Node directly.
/// A warm sandbox's checkout is never trusted as it is: an earlier job's code ran there and could have changed
/// it. An install of a full commit that is already installed is kept only when the checkout is still exactly
/// that commit with no change and no extra file, the dependencies are there and the command is an executable regular
/// file that runs it: no network,
/// no checkout. Otherwise the install fetches from `url` itself, not from the checkout's configured remote, with
/// the checkout's hooks off, then checks the commit out again over any change and removes files that are not part
/// of it. `npm ci` runs only when the commit's lockfile changed or the dependencies are missing.
pub fn install_script(git_ref: &str, core: &str, url: &str, bin: &str) -> String {
    let shown: String = git_ref.chars().filter(|c| c.is_ascii_alphanumeric() || "._/-".contains(*c)).collect();
    let git = format!("git -C {core} -c core.hooksPath=/dev/null -c core.fsmonitor=false");
    let launcher = format!(r#"#!/bin/sh\nexec node {core}/src/bin.ts "$@"\n"#);
    let commit = git_ref.len() == 40 && git_ref.bytes().all(|b| b.is_ascii_hexdigit());
    let kept = format!(
        r#"[ "$old" = {r} ] && [ "$({git} rev-parse HEAD 2>/dev/null)" = {r} ] && [ -z "$({git} status --porcelain --ignored --untracked-files=all -- . ':!.gespann-installed' ':!node_modules' 2>&1)" ] && [ -d {core}/node_modules ] && [ -f "$bin" ] && [ ! -L "$bin" ] && [ -x "$bin" ] && [ "$(cat "$bin" 2>/dev/null)" = "$(printf '{launcher}')" ]"#,
        r = q(git_ref),
    );
    let install = [
        format!("{git} fetch --quiet {} {}", q(url), q(git_ref)),
        format!(r#"new="$({git} rev-parse FETCH_HEAD)""#),
        format!(r#"if [ "$old" != "$new" ] || [ ! -x "$bin" ] || [ ! -d {core}/node_modules ]; then echo "gespann: installing gespann {shown} in the sandbox"; fi"#),
        format!("rm -f {core}/.gespann-installed; {git} checkout --quiet --force FETCH_HEAD; {git} clean -qffdx -e node_modules"),
        format!(r#"if [ -z "$old" ] || [ ! -d {core}/node_modules ] || ! {git} diff --quiet "$old" "$new" -- package-lock.json 2>/dev/null; then (cd {core} && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent); fi"#),
        format!(r#"mkdir -p "$(dirname "$bin")"; rm -f "$bin"; printf '{launcher}' > "$bin"; chmod +x "$bin"; [ "$old" = "$new" ] || "$bin" --version; echo "$new" > {core}/.gespann-installed"#),
    ]
    .join("\n");
    [
        format!("set -e; mkdir -p {}", q(&dirname(core))),
        format!("if [ ! -d {core}/.git ]; then git clone --quiet {} {core}; fi", q(url)),
        // The commit of the last complete install; removed before a checkout, written after npm ci succeeded.
        format!(r#"old="$(cat {core}/.gespann-installed 2>/dev/null || true)""#),
        format!("bin={bin}"),
        if commit { format!("if {kept}; then :; else\n{install}\nfi") } else { install },
    ]
    .join("\n")
}

/// Node's `path.posix.dirname`, which `installScript` uses (its algorithm, so odd slashes match too).
fn dirname(p: &str) -> String {
    let b = p.as_bytes();
    if b.is_empty() {
        return ".".into();
    }
    let rooted = b[0] == b'/';
    let mut end = None;
    let mut matched_slash = true;
    for i in (1..b.len()).rev() {
        if b[i] == b'/' {
            if !matched_slash {
                end = Some(i);
                break;
            }
        } else {
            matched_slash = false;
        }
    }
    match end {
        None => if rooted { "/" } else { "." }.into(),
        Some(1) if rooted => "//".into(),
        Some(e) => p[..e].to_string(),
    }
}

/// JavaScript's `\s`, which `words` splits on (Rust's `char::is_whitespace` differs at U+0085 and U+FEFF).
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0b}' | '\u{0c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

/// `words` from TypeScript: splits `SANDBOX_DOCKER_ARGS`-style text; single and double quotes group.
pub fn words(text: &str) -> anyhow::Result<Vec<String>> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut has = false;
    for ch in text.chars() {
        if let Some(qc) = quote {
            if ch == qc {
                quote = None;
            } else {
                cur.push(ch);
            }
        } else if ch == '\'' || ch == '"' {
            quote = Some(ch);
            has = true;
        } else if js_space(ch) {
            if has || !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            has = false;
        } else {
            cur.push(ch);
        }
    }
    if let Some(qc) = quote {
        anyhow::bail!("unclosed {qc} in: {text}");
    }
    if has || !cur.is_empty() {
        out.push(cur);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::dirname;

    #[test]
    fn dirname_as_node() {
        for (p, d) in [("/a/b/c", "/a/b"), ("/a/b/", "/a"), ("/a", "/"), ("/", "/"), ("a", "."), ("a/b", "a"), ("", "."), ("//a", "//"), ("/a//b", "/a/"), ("//", "/"), ("a//b/", "a/")] {
            assert_eq!(dirname(p), d, "{p}");
        }
    }
}
