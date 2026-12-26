//! The scripts stay byte-identical to the ones the former TypeScript worker wrote (fixtures/scripts.json):
//! sandboxes it made, with their screens, recordings and installed gespann, keep working as they are.

use gespann_orchestrator::sandbox::scripts::*;
use serde_json::Value;

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/scripts.json")).expect("scripts.json")
}

fn s(v: &Value) -> &str {
    v.as_str().expect("string")
}

fn rows<'a>(f: &'a Value, key: &str) -> &'a Vec<Value> {
    let r = f[key].as_array().unwrap_or_else(|| panic!("{key} in scripts.json"));
    assert!(!r.is_empty(), "{key} has no cases");
    r
}

#[test]
fn quoting() {
    for row in rows(&fixture(), "q") {
        assert_eq!(q(s(&row[0])), s(&row[1]));
    }
}

#[test]
fn splitting_words() {
    for row in rows(&fixture(), "words") {
        let want: Vec<String> = row[1].as_array().unwrap().iter().map(|w| s(w).to_string()).collect();
        assert_eq!(words(s(&row[0])).unwrap(), want, "{:?}", row[0]);
    }
    assert_eq!(words("a 'b").unwrap_err().to_string(), "unclosed ' in: a 'b");
}

#[test]
fn prelude_matches() {
    for row in rows(&fixture(), "prelude") {
        assert_eq!(prelude(s(&row[0])), s(&row[1]));
    }
}

#[test]
fn recording_scripts_match() {
    let f = fixture();
    for row in rows(&f, "record") {
        assert_eq!(record_script(s(&row[0]), false), s(&row[1]));
        assert_eq!(record_script(s(&row[0]), true), s(&row[2]));
    }
    assert_eq!(stop_record_script(), s(&f["stopRecord"]));
}

#[test]
fn screen_scripts_match() {
    let f = fixture();
    for row in rows(&f, "screen") {
        assert_eq!(screen_script(s(&row[0])), s(&row[1]));
    }
    for row in rows(&f, "stopScreen") {
        assert_eq!(stop_screen_script(s(&row[0])), s(&row[1]));
    }
}

/// The install no longer matches the TypeScript worker's: it re-checks a warm sandbox's runner every job
/// (the commit the worker resolved, fetched from the URL itself, hooks off, changes discarded). An older
/// sandbox's checkout is simply checked out again.
#[test]
fn install_script_matches() {
    for row in rows(&fixture(), "install") {
        assert_eq!(install_script(s(&row[0]), s(&row[1]), s(&row[2]), s(&row[3])), s(&row[4]));
    }
}

/// The sandbox's screen starts at the size a run asks for, keeps a matching one, and stop forgets the size.
#[test]
fn screen_script_starts_keeps_and_resizes_the_screen() {
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;
    let dir = tempfile::tempdir().unwrap();
    let bin = tempfile::tempdir().unwrap();
    let d = dir.path().to_str().unwrap().to_string();
    // A stand-in Xvfb: reports display 42 + its start count on fd 3, notes its size and stays up.
    let xvfb = bin.path().join("Xvfb");
    std::fs::write(&xvfb, format!("#!/bin/bash\nn=$(( $(wc -l < {d}/starts 2>/dev/null || echo 0) + 42 ))\necho \"$5\" >> {d}/starts\necho $n >&3\nexec sleep 30\n")).unwrap();
    std::fs::set_permissions(&xvfb, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = format!("{}:{}", bin.path().display(), std::env::var("PATH").unwrap_or_default());
    let run = |script: String| {
        let out = Command::new("bash").arg("-c").arg(script).env("PATH", &path).env("DISPLAY", ":77").output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    };
    let starts = || std::fs::read_to_string(dir.path().join("starts")).unwrap().trim().lines().map(String::from).collect::<Vec<_>>();
    let screen = dir.path().join(".gespann-screen");
    run(screen_script(&d));
    assert_eq!(starts(), ["1440x900x24"]);
    run(screen_script(&d));
    assert_eq!(starts().len(), 1, "a live screen of the right size stays");
    std::fs::write(&screen, "1940x1200x24\n").unwrap();
    run(screen_script(&d));
    assert_eq!(starts(), ["1440x900x24", "1940x1200x24"]);
    assert_eq!(std::fs::read_to_string(dir.path().join(".gespann-display")).unwrap().trim(), ":43", "the new screen's display");
    run(screen_script(&d));
    assert_eq!(starts().len(), 2);
    run(stop_screen_script(&d));
    run(screen_script(&d));
    assert_eq!(starts(), ["1440x900x24", "1940x1200x24", "1440x900x24"], "after stop the next job gets the default screen");
    std::fs::write(&screen, "1940x1200x24; rm -rf /\n").unwrap();
    run(screen_script(&d));
    assert_eq!(starts().len(), 3, "a malformed size is ignored");
    run(stop_screen_script(&d));
}


/// Makes every video of a run in one encode each, from a real 60 s recording that starts black, when
/// ffmpeg is installed (skipped without it).
#[test]
fn each_video_is_cut_and_branded_in_one_encode() {
    let sh = |script: &str| std::process::Command::new("bash").arg("-c").arg(script).output().expect("bash");
    if !sh("command -v ffmpeg").status.success() {
        eprintln!("ffmpeg is not installed: skipped");
        return;
    }
    let dir = std::env::temp_dir().join(format!("gespann-videos-{}", std::process::id()));
    let (out, work) = (dir.join("out"), dir.join("work"));
    std::fs::create_dir_all(&out).unwrap();
    std::fs::create_dir_all(&work).unwrap();
    let (o, w) = (out.to_str().unwrap().to_string(), work.to_str().unwrap().to_string());
    let assets = concat!(env!("CARGO_MANIFEST_DIR"), "/assets/replay");
    let (intro, outro) = (format!("{assets}/replay-intro.png"), format!("{assets}/replay-outro.png"));
    let rec = format!("{o}/recording.mp4");
    let record = || assert!(sh(&format!("ffmpeg -nostdin -loglevel error -y -f lavfi -i color=black:size=640x360:rate=5:d=8 -f lavfi -i testsrc=size=640x360:rate=5:d=52 -filter_complex '[0:v][1:v]concat=n=2:v=1[v]' -map '[v]' -pix_fmt yuv420p {}", q(&rec))).status.success());
    record();
    let probe = |f: &str| String::from_utf8_lossy(&sh(&format!("ffprobe -v error -select_streams v:0 -show_entries stream=width,height -show_entries format=duration -of csv=p=0 {}", q(f))).stdout).split_whitespace().collect::<Vec<_>>().join(" ");
    let secs = |f: &str| probe(f).split_once(' ').and_then(|(_, s)| s.parse::<f64>().ok()).unwrap_or(0.0);
    // gespann's blue (0x3a27e8) fills the corner of the frame at `t`.
    let blue_at = |f: &str, t: f64| {
        let px = sh(&format!("ffmpeg -nostdin -loglevel error -ss {t} -i {} -frames:v 1 -vf crop=2:2:0:0,scale=1:1 -f rawvideo -pix_fmt rgb24 -", q(f))).stdout;
        px.len() == 3 && (px[0] as i32 - 0x3a).abs() < 12 && (px[1] as i32 - 0x27).abs() < 12 && (px[2] as i32 - 0xe8).abs() < 12
    };
    let encodes = |f: &str| String::from_utf8_lossy(&sh(&format!("ffprobe -v error -show_entries format_tags=comment -of csv=p=0 {}", q(f))).stdout).trim().to_string();
    let h264 = |f: &str| String::from_utf8_lossy(&sh(&format!("ffprobe -v error -select_streams v:0 -show_entries stream=profile,level,pix_fmt -of csv=p=0 {}", q(f))).stdout).trim().to_string();
    let change = Cut { name: "change.mp4".into(), start: 20.0, length: 12.5 };
    let flags = [Cut { name: "change-flag-on.mp4".into(), start: 40.0, length: 5.0 }, Cut { name: "change-flag-off.mp4".into(), start: 70.0, length: 5.0 }];
    let sizes = [SizeCut { change: "change.size-phone.mp4".into(), whole: "recording.size-phone.mp4".into(), w: 120, h: 200, id: "phone".into() }];
    std::fs::write(work.join("recording.before"), "1800000000").unwrap();
    std::fs::write(work.join("recording.after"), "1800000060").unwrap();
    let script = videos_script_with_gaps(&o, &w, &intro, &outro, Some(&change), &flags, &sizes, true, true, &[(3.0, 8.0)]);
    // Stand in for the layout planner so this test exercises the worker's real FFmpeg invocation
    // and cards. The Linux viewport test exercises the planner with a recorded browser resize.
    let script = format!(r#"gespann() {{
  [ "$1" = mirror-video-tracks ] && [ "$5" = 20 ] && [ "$6" = 12.5 ] || return 1
  [ "${{10}}" = --recording-duration ] && [ "${{11}}" = 60.000000 ] || return 1
  echo "used the recording's video stream duration"
  printf '%s\n' '[phone-in]fps=5,split=2[a][b];[a]trim=end_frame=30,crop=120:200:10:20,setpts=PTS-STARTPTS[a0];[b]trim=start_frame=30,crop=160:240:128:10,scale=120:200,setsar=1,setpts=PTS-STARTPTS[b0];[a0][b0]concat=n=2:v=1:a=0,setpts=N/(5*TB)[phone-out]' > "$4-phone.filter"
}}
{script}"#);
    let said = String::from_utf8_lossy(&sh(&script).stdout).to_string();
    assert!(said.contains("used the recording's video stream duration"), "{said}");
    for f in ["recording.mp4", "change.mp4", "change-flag-on.mp4", "change.size-phone.mp4"] {
        assert!(said.contains(&format!("branded {f}\n")), "{f}: {said}");
        assert_eq!(encodes(&format!("{o}/{f}")), "gespann-replay", "{f}: branded in its one encode");
        assert!(blue_at(&format!("{o}/{f}"), 0.8), "{f}: the intro");
        // Safari on iOS plays H.264 up to level 5.2 only.
        assert_eq!(h264(&format!("{o}/{f}")), "High,yuv420p,51", "{f}: plays on iOS");
    }
    // 1.6 s intro and 2.8 s outro around each part.
    assert!((secs(&rec) - 56.4).abs() < 0.5, "the black start is trimmed: {}", secs(&rec));
    assert!((secs(&format!("{o}/change.mp4")) - 11.9).abs() < 0.5, "12.5 s from 0:20 minus a 5 s gap: {}", secs(&format!("{o}/change.mp4")));
    assert!(probe(&format!("{o}/change.size-phone.mp4")).starts_with("120,200 "), "{}", probe(&format!("{o}/change.size-phone.mp4")));
    assert!((secs(&format!("{o}/change.size-phone.mp4")) - 11.9).abs() < 0.5, "the gap is cut across both tracked segments");
    assert!((secs(&format!("{o}/change-flag-on.mp4")) - 9.4).abs() < 0.5, "the flag clip keeps all its frames");
    assert!(probe(&rec).starts_with("640,360 "));
    assert!(!blue_at(&rec, 3.0), "the test itself, not a black screen, follows the intro");
    assert!(!std::path::Path::new(&format!("{o}/change-flag-off.mp4")).exists(), "a window past the end gives no video");
    assert!(!std::path::Path::new(&format!("{o}/recording.size-phone.mp4")).exists(), "with a clip of the change, the sizes come from it");
    assert!(!std::path::Path::new(&format!("{w}/recording.raw.mp4")).exists());
    let names = |d: &str| {
        let mut v: Vec<String> = std::fs::read_dir(d).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        v.sort();
        v
    };
    assert!(said.contains("gif change.mp4 2.00 720 "), "the GIF shows the change, plain: {said}");
    assert!(!blue_at(&format!("{o}/{GIF}"), 0.0), "the GIF has no cards");
    assert_eq!(names(&o), ["change-flag-on.mp4", "change.gif", "change.mp4", "change.size-phone.mp4", "recording.mp4"], "no half files stay");
    // Run again (a replayed step): nothing changes.
    let before = secs(&rec);
    assert!(sh(&script).stdout.is_empty());
    assert!((secs(&rec) - before).abs() < 0.01, "branded and trimmed once");

    // Without a clip of the change the sizes come from the whole test; cards ffmpeg cannot read leave the
    // videos plain, and nothing loops for ever.
    std::fs::remove_dir_all(&out).unwrap();
    std::fs::remove_dir_all(&work).unwrap();
    std::fs::create_dir_all(&out).unwrap();
    std::fs::create_dir_all(&work).unwrap();
    record();
    let cut_card = format!("{}/cut.png", dir.display());
    std::fs::write(&cut_card, &std::fs::read(&intro).unwrap()[..100]).unwrap();
    let script = videos_script(&o, &w, &cut_card, &outro, None, &[], &sizes, true, true);
    let said = String::from_utf8_lossy(&sh(&format!("gespann() {{ return 1; }}\n{script}")).stdout).to_string();
    assert!(said.starts_with(&format!("not branded: ffmpeg cannot read {cut_card}\nsize video recording.size-phone.mp4 overview\ngif recording.mp4 3.25 720 ")), "{said}");
    assert_eq!(names(&o), ["change.gif", "recording.mp4", "recording.size-phone.mp4"]);
    assert!((secs(&rec) - 52.0).abs() < 0.5, "trimmed, no cards: {}", secs(&rec));
    assert!(probe(&format!("{o}/recording.size-phone.mp4")).starts_with("120,200 52"));

    // A recording ffmpeg cannot read stays as it was; no recording: nothing to do.
    std::fs::remove_dir_all(&work).unwrap();
    std::fs::create_dir_all(&work).unwrap();
    std::fs::write(&rec, b"not a video").unwrap();
    assert!(sh(&videos_script(&o, &w, &intro, &outro, Some(&change), &[], &[], true, true)).status.success());
    assert_eq!(std::fs::read(&rec).unwrap(), b"not a video");
    assert!(sh(&videos_script(&format!("{o}/missing"), &w, &intro, &outro, None, &[], &[], true, true)).status.success());
    std::fs::remove_dir_all(&dir).unwrap();
}

/// The stretches in which the screen stands still, from a real recording: a page that changes at 6 s and at 20 s,
/// with a caret that blinks throughout, which is no movement (skipped without ffmpeg).
#[test]
fn still_stretches_of_a_recording_are_found() {
    let sh = |script: &str| std::process::Command::new("bash").arg("-c").arg(script).output().expect("bash");
    if !sh("command -v ffmpeg").status.success() {
        eprintln!("ffmpeg is not installed: skipped");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path().to_str().unwrap();
    let (out, work) = (format!("{d}/out"), format!("{d}/work"));
    std::fs::create_dir_all(&out).unwrap();
    std::fs::create_dir_all(&work).unwrap();
    let page = "drawbox=x=100:y=100:w=300:h=80:color=black:t=fill:enable='gte(t,6)',drawbox=x=100:y=300:w=500:h=60:color=blue:t=fill:enable='gte(t,20)',drawbox=x=700:y=500:w=2:h=16:color=black:t=fill:enable='lt(mod(t,1),0.5)'";
    let made = sh(&format!("ffmpeg -nostdin -loglevel error -y -f lavfi -i color=white:size=1280x720:rate=5:d=32 -vf \"{page}\" -c:v libx264 -preset veryfast -crf 26 -g 25 -pix_fmt yuv420p {}", q(&format!("{out}/recording.mp4"))));
    assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
    let found = |start: f64, length: f64| gespann_orchestrator::verify::still_stretches(&String::from_utf8_lossy(&sh(&still_script(&out, &work, start, length)).stdout));
    let near = |a: &[(f64, f64)], b: &[(f64, f64)]| a.len() == b.len() && a.iter().zip(b).all(|(x, y)| (x.0 - y.0).abs() < 0.35 && (x.1 - y.1).abs() < 0.35);
    let got = found(2.0, 24.0);
    assert!(near(&got, &[(0.0, 4.0), (4.0, 18.0), (18.0, 24.0)]), "counted from the clip's start: {got:?}");
    // A run taken over while its videos were made finds the recording in the work dir; none at all is no error.
    std::fs::rename(format!("{out}/recording.mp4"), format!("{work}/recording.raw.mp4")).unwrap();
    assert_eq!(found(2.0, 24.0).len(), 3);
    std::fs::remove_file(format!("{work}/recording.raw.mp4")).unwrap();
    assert!(found(2.0, 24.0).is_empty());
}

/// The hosted recorder writes 30 frames a second: the videos keep at most `MAX_FPS`, cut from one decode;
/// a test whose result stands only through its clips gets those alone (when ffmpeg is installed).
#[test]
fn videos_keep_ten_frames_a_second_and_clips_alone_skip_the_rest() {
    let sh = |script: &str| std::process::Command::new("bash").arg("-c").arg(script).output().expect("bash");
    if !sh("command -v ffmpeg").status.success() {
        eprintln!("ffmpeg is not installed: skipped");
        return;
    }
    let dir = std::env::temp_dir().join(format!("gespann-fps-{}", std::process::id()));
    let (out, work) = (dir.join("out"), dir.join("work"));
    let (o, w) = (out.to_str().unwrap().to_string(), work.to_str().unwrap().to_string());
    let assets = concat!(env!("CARGO_MANIFEST_DIR"), "/assets/replay");
    let (intro, outro) = (format!("{assets}/replay-intro.png"), format!("{assets}/replay-outro.png"));
    let rec = format!("{o}/recording.mp4");
    let fresh = || {
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&out).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        assert!(sh(&format!("ffmpeg -nostdin -loglevel error -y -f lavfi -i testsrc=size=640x360:rate=30:d=20 -pix_fmt yuv420p {}", q(&rec))).status.success());
    };
    // Frames of the recording's part of a video: without the cards (1.6 s + 2.8 s at 25 frames) when branded.
    let frames = |f: &str| String::from_utf8_lossy(&sh(&format!("ffprobe -v error -select_streams v:0 -count_packets -show_entries stream=nb_read_packets -of csv=p=0 {}", q(f))).stdout).trim().parse::<u32>().unwrap_or(0);
    let change = Cut { name: "change.mp4".into(), start: 2.0, length: 10.0 };
    let sizes = [SizeCut { change: "change.size-phone.mp4".into(), whole: "recording.size-phone.mp4".into(), w: 120, h: 200, id: "phone".into() }];
    fresh();
    let script = videos_script(&o, &w, &intro, &outro, Some(&change), &[], &sizes, true, true);
    let no_layout = |script: &str| sh(&format!("gespann() {{ return 1; }}\n{script}"));
    let said = String::from_utf8_lossy(&no_layout(&script).stdout).to_string();
    for f in ["change.mp4", "change.size-phone.mp4", "recording.mp4"] {
        assert!(said.contains(&format!("branded {f}\n")), "{f}: {said}");
    }
    let cards = 40 + 70;
    assert_eq!(MAX_FPS, 10);
    for (f, secs) in [("change.mp4", 10), ("change.size-phone.mp4", 10), ("recording.mp4", 20)] {
        let n = frames(&format!("{o}/{f}")) - cards;
        assert!(n.abs_diff(secs * MAX_FPS) <= 2, "{f}: {n} frames of the recording for {secs} s");
    }
    // Both sandbox shells must keep the requested size and branding when the planner is absent.
    let script = videos_script(&o, &w, &intro, &outro, Some(&change), &[], &sizes, false, false);
    for shell in ["bash", "dash"] {
        fresh();
        let run = || std::process::Command::new(shell).args(["-c", &format!("gespann() {{ return 1; }}\n{script}")]).output().unwrap();
        let said = String::from_utf8_lossy(&run().stdout).to_string();
        assert_eq!(said, "branded change.mp4\nbranded change.size-phone.mp4\nsize video change.size-phone.mp4 overview\n", "{shell}");
        let size = sh(&format!("ffprobe -v error -show_entries stream=width,height -of csv=p=0 {o}/change.size-phone.mp4"));
        assert_eq!(String::from_utf8_lossy(&size.stdout).trim(), "120,200", "{shell}");
        let mut names: Vec<String> = std::fs::read_dir(&out).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, ["change.mp4", "change.size-phone.mp4"]);
        assert!(!std::path::Path::new(&format!("{w}/recording.raw.mp4")).exists(), "nothing else is cut from the recording: it does not stay in work");
        assert!(run().stdout.is_empty(), "made once");
    }

    // A file that cannot be moved into place: the one decode does not count, each is made on its own.
    fresh();
    let blocked = format!("{o}/change.size-phone.mp4");
    // `mv x.part x` fails when x is a directory holding a directory x.part (as root too).
    std::fs::create_dir_all(format!("{blocked}/change.size-phone.mp4.part/keep")).unwrap();
    let said = String::from_utf8_lossy(&sh(&videos_script(&o, &w, &intro, &outro, Some(&change), &[], &sizes, false, false)).stdout).to_string();
    assert!(said.starts_with("branded change.mp4\n"), "the clip of the change made again on its own: {said}");
    assert!(said.contains("not branded change.size-phone.mp4: "), "{said}");
    assert!(frames(&format!("{o}/change.mp4")) > 0);
    let parts: Vec<String> = std::fs::read_dir(&o).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).filter(|f| f.ends_with(".part")).collect();
    assert!(parts.is_empty(), "{parts:?}");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// The plan of `gespann clip-plan` decides what each clip keeps and where the whole recording starts; a clip
/// it does not name, and every clip without a plan, keeps the window it was given.
#[test]
fn clips_follow_the_plan_and_fall_back_to_their_windows() {
    let sh = |script: &str| std::process::Command::new("sh").arg("-c").arg(script).output().expect("sh");
    if !sh("command -v ffmpeg").status.success() {
        eprintln!("ffmpeg is not installed: skipped");
        return;
    }
    let dir = std::env::temp_dir().join(format!("gespann-plan-{}", std::process::id()));
    let (o, w) = (format!("{}/out", dir.display()), format!("{}/work", dir.display()));
    let cut = |name: &str, start: f64, length: f64| Cut { name: name.into(), start, length };
    let (change, flags) = (cut("change.mp4", 2.0, 30.0), [cut("change-flag-off.mp4", 5.0, 6.0), cut("change-flag-on.mp4", 20.0, 7.0)]);
    let sizes = [SizeCut { change: "change.size-phone.mp4".into(), whole: "recording.size-phone.mp4".into(), w: 120, h: 200, id: "phone".into() }];
    let run = |gespann: &str, change: Option<&Cut>, flags: &[Cut], sizes: &[SizeCut]| {
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&o).unwrap();
        std::fs::create_dir_all(&w).unwrap();
        assert!(sh(&format!("ffmpeg -nostdin -loglevel error -y -f lavfi -i testsrc=size=320x180:rate=10:d=40 -pix_fmt yuv420p {}", q(&format!("{o}/recording.mp4")))).status.success());
        let plan = sh(&format!("gespann() {{ {gespann}\n}}\n{}", plan_script(&o, &w, change, flags, true)));
        assert!(plan.status.success(), "{plan:?}");
        let r = sh(&format!("gespann() {{ return 1; }}\n{}", videos_script(&o, &w, "/no/intro.png", "/no/outro.png", change, flags, sizes, true, true)));
        assert!(r.status.success(), "{r:?}");
        format!("{}{}", String::from_utf8_lossy(&plan.stdout), String::from_utf8_lossy(&r.stdout))
    };
    let secs = |f: &str| String::from_utf8_lossy(&sh(&format!("ffprobe -v error -show_entries format=duration -of csv=p=0 {}", q(&format!("{o}/{f}")))).stdout).trim().parse::<f64>().unwrap_or(0.0);
    let near = |f: &str, want: f64| assert!((secs(f) - want).abs() < 0.35, "{f}: {} s, not {want}", secs(f));

    // 20 s from 0:04 without 12 s of it; the flag on for 3 s; no line for the flag off.
    let plan = r#"[ "$1" = clip-plan ] || return 1
  echo "$*" > "$2/args"
  { echo "change.mp4 4.000 20.000 12.000 select='not(gte(t,5.000)*lt(t,17.000))',setpts='PTS+(0-12.000*gte(PTS*TB,17.000))/TB',"
    echo "change-flag-on.mp4 22.000 3.000 0.000 "
    echo "recording.mp4 6.500"
    printf '%s\n' 'chapter 1.500 {"id":"a","expect":"It'"'"'s \"open\""}'; } > "$5""#;
    let said = run(plan, Some(&change), &flags, &sizes);
    near("change.mp4", 8.0);
    near("change.size-phone.mp4", 8.0);
    near("change-flag-off.mp4", 6.0);
    near("change-flag-on.mp4", 3.0);
    near("recording.mp4", 33.5);
    let plan = gespann_orchestrator::verify::clip_plan(&said);
    assert_eq!(plan.clips, vec![("change.mp4".to_string(), 8.0), ("change-flag-on.mp4".to_string(), 3.0)]);
    assert_eq!(plan.checks, vec![(1.5, Some("a".to_string()), "It's \"open\"".to_string())]);
    assert!(said.contains("gif change.mp4 2.00 "), "the GIF counts the seconds that stay: {said}");
    near(GIF, 4.0);
    let args = std::fs::read_to_string(format!("{w}/args")).unwrap();
    assert_eq!(args.trim(), format!("clip-plan {w} recording.mp4 recording.mp4.start {w}/clips.plan 40 320 180 change.mp4:change:2:30 change-flag-off.mp4:off:5:6 change-flag-on.mp4:on:20:7 --whole"));
    assert!(!std::path::Path::new(&format!("{w}/clips.plan")).exists());

    // A plan that failed half way counts as none, and the job log gets the reason.
    let said = run("echo 'change.mp4 9.000 1.000 0.000 ' > \"$5\"; echo 'a warning' >&2; echo 'unknown command clip-plan' >&2; return 1;", Some(&change), &flags, &[]);
    assert!(said.contains("no clip plan: unknown command clip-plan\n") && !said.contains("planned "), "{said}");
    near("change.mp4", 30.0);
    near("recording.mp4", 40.0);
    // One clip that could not be planned leaves the others theirs; a warning alone is no reason.
    let said = run("echo 'change.mp4 9.000 5.000 0.000 ' > \"$5\"; echo 'clip plan: ffmpeg could not read the recording' >&2;", Some(&change), &flags, &[]);
    assert!(said.contains("no clip plan: ffmpeg could not read the recording\n"), "{said}");
    near("change.mp4", 5.0);
    let said = run("echo 'change.mp4 9.000 5.000 0.000 ' > \"$5\"; echo 'a warning' >&2;", Some(&change), &flags, &[]);
    assert!(!said.contains("no clip plan"), "{said}");
    // Without any clip only the start of the whole test is planned, and one past the end is ignored.
    run("echo 'recording.mp4 60.000' > \"$5\";", None, &[], &[]);
    near("recording.mp4", 40.0);
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Makes the PR comment's GIF from a real 60 s clip when ffmpeg is installed (skipped without it).
#[test]
fn the_comment_gets_a_short_gif_of_the_change() {
    let sh = |script: &str| std::process::Command::new("bash").arg("-c").arg(script).output().expect("bash");
    if !sh("command -v ffmpeg").status.success() {
        eprintln!("ffmpeg is not installed: skipped");
        return;
    }
    let dir = std::env::temp_dir().join(format!("gespann-gif-{}", std::process::id()));
    let (out, work) = (dir.join("out"), dir.join("work"));
    let (o, w) = (out.to_str().unwrap().to_string(), work.to_str().unwrap().to_string());
    let (gif, rec) = (format!("{o}/{GIF}"), format!("{o}/recording.mp4"));
    let fresh = || {
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&out).unwrap();
        std::fs::create_dir_all(&work).unwrap();
    };
    // A screen that mostly stands still, like a tester's: a page, and a box that moves now and then.
    let screen = format!("ffmpeg -nostdin -loglevel error -y -f lavfi -i color=c=white:size=1440x900:rate=5 -f lavfi -i testsrc=size=320x200:rate=5 -filter_complex \"[0][1]overlay=x='200+100*floor(t/6)':y=300\" -t 90 -pix_fmt yuv420p {}", q(&rec));
    // Plain videos (no cards): the GIF is the subject here.
    let videos = |change: Option<&Cut>| String::from_utf8_lossy(&sh(&videos_script(&o, &w, "/no/intro.png", "/no/outro.png", change, &[], &[], true, true)).stdout).to_string();
    fresh();
    assert!(sh(&screen).status.success());
    // A GIF the tester wrote there goes.
    std::fs::write(&gif, b"theirs").unwrap();
    let said = videos(Some(&Cut { name: "change.mp4".into(), start: 10.0, length: 60.0 }));
    assert!(said.starts_with("gif change.mp4 3.75 720 "), "from the clip, 60 s at 3.75x: {said}");
    let probe = String::from_utf8_lossy(&sh(&format!("ffprobe -v error -select_streams v:0 -show_entries stream=width,height -show_entries format=duration -of csv=p=0 {}", q(&gif))).stdout).split_whitespace().collect::<Vec<_>>().join(" ");
    let mut p = probe.split([',', ' ']);
    let (gw, gh, secs): (u32, u32, f64) = (p.next().unwrap().parse().unwrap(), p.next().unwrap().parse().unwrap(), p.next().unwrap().parse().unwrap());
    assert_eq!((gw, gh), (720, 450), "{probe}");
    assert!((secs - 16.0).abs() < 1.0, "about 16 s: {probe}");
    let size = std::fs::metadata(&gif).unwrap().len();
    assert!(size > 1000 && size <= GIF_MAX, "{size} bytes");
    fresh();
    assert!(sh(&screen).status.success());
    let cut = Cut { name: "change.mp4".into(), start: 10.0, length: 60.0 };
    let script = gespann_orchestrator::sandbox::scripts::videos_script_with_gaps(
        &o, &w, "/no/intro.png", "/no/outro.png", Some(&cut), &[], &[], true, false, &[(5.0, 55.0)]
    );
    let result = sh(&script);
    let said = String::from_utf8_lossy(&result.stdout);
    assert!(said.contains("gif change.mp4 2.00 "), "{result:?}");
    for (file, expected) in [("change.mp4", 10.0), (GIF, 5.0)] {
        let probe = sh(&format!("ffprobe -v error -show_entries format=duration -of csv=p=0 {}", q(&format!("{o}/{file}"))));
        let length: f64 = String::from_utf8_lossy(&probe.stdout).trim().parse().unwrap();
        assert!((length - expected).abs() < 0.6, "{file}: {length}");
    }
    // Without the clip, the whole test; a recording ffmpeg cannot read leaves no GIF and no half file.
    fresh();
    assert!(sh(&screen).status.success());
    assert!(videos(None).starts_with("gif recording.mp4 5.62 720 "));
    fresh();
    std::fs::write(&rec, b"not a video").unwrap();
    let said = videos(None);
    assert!(said.starts_with("no gif: "), "{said}");
    assert!(!std::path::Path::new(&gif).exists() && !std::path::Path::new(&format!("{gif}.part")).exists());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn prelude_exports_host_playwright_paths_under_overridden_home() {
    use std::process::Command;
    let host_home = tempfile::tempdir().unwrap();
    let sandbox = tempfile::tempdir().unwrap();
    let pw = host_home.path().join(".local/lib/node_modules/@playwright/mcp/node_modules");
    let browsers = host_home.path().join(".cache/ms-playwright");
    std::fs::create_dir_all(&pw).unwrap();
    std::fs::create_dir_all(&browsers).unwrap();

    let script = format!(
        "set -euo pipefail\n{}\nprintf '%s\\n%s\\n%s\\n' \"$HOME\" \"${{PLAYWRIGHT_PATH:-}}\" \"${{PLAYWRIGHT_BROWSERS_PATH:-}}\"",
        prelude(sandbox.path().to_str().unwrap())
    );
    let out = Command::new("bash")
        .arg("-c")
        .arg(&script)
        .env("HOME", host_home.path())
        .env_remove("PLAYWRIGHT_PATH")
        .env_remove("PLAYWRIGHT_BROWSERS_PATH")
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let lines: Vec<String> = String::from_utf8_lossy(&out.stdout).lines().map(String::from).collect();
    assert_eq!(lines[0], sandbox.path().to_str().unwrap());
    assert_eq!(lines[1], pw.to_str().unwrap());
    assert_eq!(lines[2], browsers.to_str().unwrap());

    // Explicit overrides from the host environment are preserved.
    let kept = Command::new("bash")
        .arg("-c")
        .arg(&script)
        .env("HOME", host_home.path())
        .env("PLAYWRIGHT_PATH", "/custom/pw")
        .env("PLAYWRIGHT_BROWSERS_PATH", "/custom/browsers")
        .output()
        .unwrap();
    assert!(kept.status.success(), "{}", String::from_utf8_lossy(&kept.stderr));
    let kept_lines: Vec<String> = String::from_utf8_lossy(&kept.stdout).lines().map(String::from).collect();
    assert_eq!(kept_lines[1], "/custom/pw");
    assert_eq!(kept_lines[2], "/custom/browsers");
}
