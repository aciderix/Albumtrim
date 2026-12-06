//! Outil en ligne de commande pour tester le moteur.
//! albumtrim-cli analyze <dossier_album>
//! albumtrim-cli export <dossier_album> <dossier_sortie> [--reencode]

use albumtrim_core::{analysis, decode, detect, export};
use rayon::prelude::*;
use std::path::PathBuf;
use std::time::Instant;

fn list(dir: &PathBuf) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir).unwrap().filter_map(|e| e.ok()).map(|e| e.path()).filter(|p| p.is_file() && decode::is_audio_file(p)).collect();
    v.sort();
    v
}

fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let cmd = args.get(1).map(|s| s.as_str()).unwrap_or("");
    if cmd == "pair" {
        let a = analysis::analyze_track(std::path::Path::new(&args[2]))?;
        let b = analysis::analyze_track(std::path::Path::new(&args[3]))?;
        let upto: f64 = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(40.0);
        let (lag, prof) = detect::debug_pair(&a.head, &b.head, 8.0, 8.0);
        println!("décalage = {} trames ({:.2} s)", lag, lag as f64 * 0.0116);
        for (t, ber, ea, eb) in prof.into_iter().filter(|p| p.0 < upto) {
            let bar = "#".repeat(((0.5 - ber.min(0.5)) * 80.0) as usize);
            println!("{t:6.1}s  ber={ber:.2}  eA={ea:6.1} eB={eb:6.1}  {bar}");
        }
        return Ok(());
    }
    if cmd == "blocks" {
        let a = analysis::analyze_track(std::path::Path::new(&args[2]))?;
        let b = analysis::analyze_track(std::path::Path::new(&args[3]))?;
        let t0: f64 = args[4].parse()?;
        let t1: f64 = args[5].parse()?;
        for (ta, tb, ber) in detect::debug_blocks(&a.head, &b.head, t0, t1) {
            println!("A {ta:6.1}s -> B {tb:6.1}s  ber={ber:.2} {}", if ber < 0.25 { "<== commun" } else { "" });
        }
        return Ok(());
    }
    let dir = PathBuf::from(args.get(2).expect("dossier"));
    let files = list(&dir);
    let t = Instant::now();
    let an: Vec<analysis::TrackAnalysis> = files.par_iter().map(|p| analysis::analyze_track(p).unwrap()).collect();
    eprintln!("analyse : {:.2}s", t.elapsed().as_secs_f64());
    let t = Instant::now();
    let td: Vec<detect::TrackData> = an.iter().map(|a| detect::TrackData { head: &a.head, tail: &a.tail, duration: a.duration }).collect();
    let det = detect::detect_album(&td, &detect::DetectParams::default());
    eprintln!("détection : {:.2}s", t.elapsed().as_secs_f64());
    for (a, d) in an.iter().zip(&det) {
        let c = d.cuts;
        println!(
            "{:<40} dur={:7.2} intro_end={:6.2}({}{:.0}%) title_end={:6.2}({}) story={:6.2}{} outro={:7.2}({}{:.0}%)",
            a.path.file_name().unwrap().to_string_lossy(),
            a.duration,
            c.intro_end,
            if d.intro_found { "✓" } else { "✗" },
            d.intro_conf * 100.0,
            c.title_end,
            if d.title_found { "✓" } else { "✗" },
            c.story_start,
            if d.transition_found { " [jingle]" } else { "" },
            c.outro_start,
            if d.outro_found { "✓" } else { "✗" },
            d.outro_conf * 100.0
        );
    }
    if cmd == "export" {
        let out = PathBuf::from(args.get(3).expect("sortie"));
        let mut opts = export::ExportOptions::default();
        if args.iter().any(|a| a == "--reencode") {
            opts.lossless = false;
            opts.normalize = true;
        }
        let t = Instant::now();
        for (k, (a, d)) in an.iter().zip(&det).enumerate() {
            let item = export::ExportItem {
                source: a.path.clone(),
                cuts: d.cuts,
                index: k as u32 + 1,
                name: a.path.file_stem().unwrap().to_string_lossy().into(),
                album: dir.file_name().unwrap().to_string_lossy().into(),
                with_title: d.title_found,
            };
            let r = export::export_track(&item, &opts, &out)?;
            println!("-> {} ({:.1}s, sans perte={})", r.story.display(), r.story_duration, r.lossless);
        }
        eprintln!("export : {:.2}s", t.elapsed().as_secs_f64());
    }
    Ok(())
}
