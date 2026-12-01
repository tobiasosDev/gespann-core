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
    for row in rows(&f, "finishRecording") {
        assert_eq!(finish_recording_script(s(&row[0])), s(&row[1]));
    }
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

/// Runs the clip script on a real 60 s video when ffmpeg is installed (skipped without it).
#[test]
fn the_clip_of_the_change_is_cut_from_the_recording() {
    let sh = |script: &str| std::process::Command::new("bash").arg("-c").arg(script).output().expect("bash");
    if !sh("command -v ffmpeg").status.success() {
        eprintln!("ffmpeg is not installed: skipped");
        return;
    }
    let dir = std::env::temp_dir().join(format!("gespann-clip-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (rec, clip) = (dir.join("recording.mp4"), dir.join("change.mp4"));
    let (rec, clip) = (rec.to_str().unwrap(), clip.to_str().unwrap());
    assert!(sh(&format!("ffmpeg -nostdin -loglevel error -y -f lavfi -i testsrc=size=320x240:rate=5 -t 60 -pix_fmt yuv420p {}", q(rec))).status.success());
    let seconds = |f: &str| -> f64 {
        let o = sh(&format!("ffprobe -v error -show_entries format=duration -of csv=p=0 {}", q(f)));
        String::from_utf8_lossy(&o.stdout).trim().parse().unwrap_or(0.0)
    };
    assert!(sh(&clip_recording_script(rec, clip, 20.0, 12.5)).status.success());
    assert!((seconds(clip) - 12.5).abs() < 0.5, "12.5 s from 0:20, got {}", seconds(clip));
    assert!((seconds(rec) - 60.0).abs() < 0.5, "the recording stays whole");
    // A window past the end: no file, and a clip from before stays gone.
    assert!(sh(&clip_recording_script(rec, clip, 70.0, 5.0)).status.success());
    assert!(!std::path::Path::new(clip).exists());
    assert!(sh(&clip_recording_script(&format!("{rec}.missing"), clip, 1.0, 5.0)).status.success(), "no recording: nothing to do");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Cuts two sizes out of a real 10 s video when ffmpeg is installed (skipped without it).
#[test]
fn each_size_of_the_mirror_is_cut_out_of_the_video() {
    let sh = |script: &str| std::process::Command::new("bash").arg("-c").arg(script).output().expect("bash");
    if !sh("command -v ffmpeg").status.success() {
        eprintln!("ffmpeg is not installed: skipped");
        return;
    }
    let dir = std::env::temp_dir().join(format!("gespann-sizes-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let rec = dir.join("change.mp4");
    let rec = rec.to_str().unwrap();
    assert!(sh(&format!("ffmpeg -nostdin -loglevel error -y -f lavfi -i testsrc=size=640x360:rate=5 -t 10 -pix_fmt yuv420p {}", q(rec))).status.success());
    let (phone, desk) = (format!("{rec}.phone.mp4"), format!("{rec}.desk.mp4"));
    assert!(sh(&crop_sizes_script(rec, &[(phone.clone(), 120, 200, 10, 20), (desk.clone(), 400, 240, 200, 100)])).status.success());
    let probe = |f: &str| String::from_utf8_lossy(&sh(&format!("ffprobe -v error -select_streams v:0 -show_entries stream=width,height -show_entries format=duration -of csv=p=0 {}", q(f))).stdout).split_whitespace().collect::<Vec<_>>().join(" ");
    assert!(probe(&phone).starts_with("120,200 10"), "phone: {}", probe(&phone));
    assert!(probe(&desk).starts_with("400,240 10"), "desktop: {}", probe(&desk));
    // A video ffmpeg cannot read: nothing is written, and no half file stays.
    let (broken, bad) = (format!("{rec}.broken.mp4"), format!("{rec}.bad.mp4"));
    std::fs::write(&broken, b"not a video").unwrap();
    assert!(sh(&crop_sizes_script(&broken, &[(bad.clone(), 64, 64, 0, 0)])).status.success());
    assert!(!std::path::Path::new(&bad).exists() && !std::path::Path::new(&format!("{bad}.tmp.mp4")).exists());
    assert!(sh(&crop_sizes_script(&format!("{rec}.missing"), &[(bad, 16, 16, 0, 0)])).status.success(), "no video: nothing to do");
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
    std::fs::create_dir_all(&dir).unwrap();
    let o = dir.to_str().unwrap();
    let (gif, clip, rec) = (format!("{o}/{GIF}"), format!("{o}/change.mp4"), format!("{o}/recording.mp4"));
    // A screen that mostly stands still, like a tester's: a page, and a box that moves now and then.
    let screen = |f: &str, secs: u32| format!("ffmpeg -nostdin -loglevel error -y -f lavfi -i color=c=white:size=1440x900:rate=5 -f lavfi -i testsrc=size=320x200:rate=5 -filter_complex \"[0][1]overlay=x='200+100*floor(t/6)':y=300\" -t {secs} -pix_fmt yuv420p {}", q(f));
    assert!(sh(&screen(&rec, 90)).status.success());
    assert!(sh(&screen(&clip, 60)).status.success());
    // A GIF the tester wrote there goes.
    std::fs::write(&gif, b"theirs").unwrap();
    let said = String::from_utf8_lossy(&sh(&gif_script(o)).stdout).to_string();
    assert!(said.starts_with("gif change.mp4 3.75 720 "), "from the clip, 60 s at 3.75x: {said}");
    let probe = String::from_utf8_lossy(&sh(&format!("ffprobe -v error -select_streams v:0 -show_entries stream=width,height -show_entries format=duration -of csv=p=0 {}", q(&gif))).stdout).split_whitespace().collect::<Vec<_>>().join(" ");
    let mut p = probe.split([',', ' ']);
    let (w, h, secs): (u32, u32, f64) = (p.next().unwrap().parse().unwrap(), p.next().unwrap().parse().unwrap(), p.next().unwrap().parse().unwrap());
    assert_eq!((w, h), (720, 450), "{probe}");
    assert!((secs - 16.0).abs() < 1.0, "about 16 s: {probe}");
    let size = std::fs::metadata(&gif).unwrap().len();
    assert!(size > 1000 && size <= GIF_MAX, "{size} bytes");
    // Without the clip, the whole test; a video ffmpeg cannot read leaves no GIF and no half file.
    std::fs::remove_file(&clip).unwrap();
    assert!(String::from_utf8_lossy(&sh(&gif_script(o)).stdout).starts_with("gif recording.mp4 5.62 720 "));
    std::fs::write(&rec, b"not a video").unwrap();
    let said = String::from_utf8_lossy(&sh(&gif_script(o)).stdout).to_string();
    assert!(said.starts_with("no gif: "), "{said}");
    assert!(!std::path::Path::new(&gif).exists() && !std::path::Path::new(&format!("{gif}.part")).exists());
    std::fs::remove_file(&rec).unwrap();
    assert!(sh(&gif_script(o)).status.success(), "no video: nothing to do");
    assert!(sh(&gif_script(&format!("{o}/missing"))).status.success());
    std::fs::remove_dir_all(&dir).unwrap();
}

/// Brands a landscape and a phone-sized video with the real cards when ffmpeg is installed (skipped without it).
#[test]
fn every_video_opens_and_ends_with_the_gespann_cards() {
    let sh = |script: &str| std::process::Command::new("bash").arg("-c").arg(script).output().expect("bash");
    if !sh("command -v ffmpeg").status.success() {
        eprintln!("ffmpeg is not installed: skipped");
        return;
    }
    let dir = std::env::temp_dir().join(format!("gespann-brand-{}", std::process::id()));
    let out = dir.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let assets = concat!(env!("CARGO_MANIFEST_DIR"), "/assets/replay");
    let (intro, outro) = (format!("{assets}/replay-intro.png"), format!("{assets}/replay-outro.png"));
    let o = out.to_str().unwrap();
    let (wide, phone) = (format!("{o}/recording.mp4"), format!("{o}/change.size-phone.mp4"));
    for (f, size) in [(&wide, "640x360"), (&phone, "120x200")] {
        assert!(sh(&format!("ffmpeg -nostdin -loglevel error -y -f lavfi -i testsrc=size={size}:rate=5 -t 10 -pix_fmt yuv420p {}", q(f))).status.success());
    }
    // A video gespann did not make, and one ffmpeg cannot read, stay as they are; so does a link.
    let (theirs, broken) = (format!("{o}/tester.mp4"), format!("{o}/change-flag-on.mp4"));
    std::fs::copy(&phone, &theirs).unwrap();
    std::fs::write(&broken, b"not a video").unwrap();
    std::os::unix::fs::symlink(&theirs, format!("{o}/change.mp4")).unwrap();
    std::os::unix::fs::symlink(&theirs, format!("{wide}.part")).unwrap();
    let probe = |f: &str| String::from_utf8_lossy(&sh(&format!("ffprobe -v error -select_streams v:0 -show_entries stream=width,height -show_entries format=duration -of csv=p=0 {}", q(f))).stdout).split_whitespace().collect::<Vec<_>>().join(" ");
    // gespann's blue (0x3a27e8) fills the corner of the frame at `t`.
    let blue_at = |f: &str, t: f64| {
        let px = sh(&format!("ffmpeg -nostdin -loglevel error -ss {t} -i {} -frames:v 1 -vf crop=2:2:0:0,scale=1:1 -f rawvideo -pix_fmt rgb24 -", q(f))).stdout;
        px.len() == 3 && (px[0] as i32 - 0x3a).abs() < 12 && (px[1] as i32 - 0x27).abs() < 12 && (px[2] as i32 - 0xe8).abs() < 12
    };
    let said = String::from_utf8_lossy(&sh(&brand_videos_script(o, &intro, &outro)).stdout).to_string();
    assert!(said.contains("branded recording.mp4\n") && said.contains("branded change.size-phone.mp4\n"), "{said}");
    assert!(said.contains("not branded change-flag-on.mp4: "), "the reason a video stayed plain: {said}");
    for (f, size) in [(&wide, "640,360"), (&phone, "120,200")] {
        let p = probe(f);
        let (dims, secs) = p.split_once(' ').unwrap_or_default();
        assert_eq!(dims, size, "{f}: the size stays");
        let secs: f64 = secs.parse().unwrap_or(0.0);
        assert!((secs - 14.4).abs() < 0.3, "{f}: 1.6 s intro + 10 s + 2.8 s outro, got {secs}");
        assert!(blue_at(f, 0.8), "{f}: the intro");
        assert!(!blue_at(f, 7.0), "{f}: the test itself");
        assert!(blue_at(f, 13.5), "{f}: the outro");
    }
    // Run again (a replayed step): no second intro.
    assert!(sh(&brand_videos_script(o, &intro, &outro)).status.success());
    let again: f64 = probe(&wide).split_once(' ').and_then(|(_, s)| s.parse().ok()).unwrap_or(0.0);
    assert!((again - 14.4).abs() < 0.3, "branded once, got {again}");
    assert_eq!(std::fs::read(&broken).unwrap(), b"not a video", "a video ffmpeg cannot read stays as it is");
    assert_eq!(probe(&theirs).split_once(' ').map(|(_, s)| s.parse::<f64>().unwrap_or(0.0).round()), Some(10.0), "the tester's video and the link stay");
    assert!(std::fs::symlink_metadata(format!("{o}/change.mp4")).unwrap().file_type().is_symlink());
    assert!(!std::fs::symlink_metadata(&wide).unwrap().file_type().is_symlink(), "a link left as .part does not become the recording");
    assert_eq!(std::fs::read_dir(&out).unwrap().count(), 5, "no half files stay");
    assert!(sh(&brand_videos_script(&format!("{o}/missing"), &intro, &outro)).status.success(), "no videos: nothing to do");
    // ffmpeg fails (an odd size, which yuv420p cannot hold): the video stays plain and the reason names both tries.
    let fresh = format!("{o}/change.mp4");
    std::fs::remove_file(&fresh).unwrap();
    assert!(sh(&format!("ffmpeg -nostdin -loglevel error -y -f lavfi -i testsrc=size=121x201:rate=5 -t 2 -pix_fmt yuv444p {}", q(&fresh))).status.success());
    let said = String::from_utf8_lossy(&sh(&brand_videos_script(o, &intro, &outro)).stdout).to_string();
    assert!(said.contains("not branded change.mp4: -fps_mode vfr: ") && said.contains(" / -vsync vfr: "), "{said}");
    assert!(probe(&fresh).starts_with("121,201 2") && !std::path::Path::new(&format!("{fresh}.part")).exists(), "{}", probe(&fresh));
    // A card that does not decode (cut off on the way): nothing is tried, and ffmpeg does not loop it for ever.
    let cut_card = format!("{}/cut.png", dir.display());
    std::fs::write(&cut_card, &std::fs::read(&intro).unwrap()[..100]).unwrap();
    let said = String::from_utf8_lossy(&sh(&brand_videos_script(o, &cut_card, &outro)).stdout).to_string();
    assert_eq!(said.trim(), format!("not branded: ffmpeg cannot read {cut_card}"));
    std::fs::remove_dir_all(&dir).unwrap();
}
