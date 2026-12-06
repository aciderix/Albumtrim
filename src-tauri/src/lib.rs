//! AlbumTrim — application Tauri (Android / Windows).

use albumtrim_core::analysis::{self, TrackAnalysis};
use albumtrim_core::decode;
use albumtrim_core::detect::{self, Cuts, DetectParams, Detection, TrackData};
use albumtrim_core::export::{self, ExportItem, ExportOptions};
use albumtrim_core::fingerprint::HOP_S;
use albumtrim_core::library::Library;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

// ---------------------------------------------------------------------------
// Types échangés avec l'interface
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackState {
    pub path: String,
    pub file: String,
    pub name: String,
    pub duration: f64,
    pub cuts: Cuts,
    pub auto: Detection,
    pub validated: bool,
    pub skip: bool,
    #[serde(default)]
    pub error: Option<String>,
    /// Parties ajustées à la main sur cette piste : le découpage de l'album ne les modifie plus.
    #[serde(default)]
    pub manual: Manual,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Manual {
    pub intro: bool,
    pub title: bool,
    pub gap: bool,
    pub outro: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumOptions {
    pub remove_intro: bool,
    pub extract_title: bool,
    pub remove_outro: bool,
}

/// Durées imposées à toutes les pistes d'un album (None : valeur propre à chaque piste).
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Parts {
    pub intro: Option<f64>,
    pub title: Option<f64>,
    pub gap: Option<f64>,
    pub outro: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumState {
    pub path: String,
    pub name: String,
    pub tracks: Vec<TrackState>,
    pub options: AlbumOptions,
    pub validated: bool,
    #[serde(default)]
    pub exported_to: Option<String>,
    #[serde(default)]
    pub analysis_ms: u64,
    #[serde(default)]
    pub parts: Parts,
    /// Nom du dossier exporté (par défaut : nom de l'album).
    #[serde(default)]
    pub out_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumSummary {
    pub path: String,
    pub name: String,
    pub rel: String,
    pub n_tracks: usize,
    pub status: String,
    pub n_validated: usize,
    pub out_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub export_dir: Option<String>,
    pub export: ExportOptions,
    pub last_root: Option<String>,
    pub detect: DetectParams,
    /// Albums retenus par l'utilisateur (chemins).
    pub selected: Vec<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { export_dir: None, export: ExportOptions::default(), last_root: None, detect: DetectParams::default(), selected: Vec::new() }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress {
    task: String,
    album: String,
    done: usize,
    total: usize,
    label: String,
}

// ---------------------------------------------------------------------------
// État de l'application
// ---------------------------------------------------------------------------

pub struct AppState {
    data_dir: PathBuf,
    cache: Mutex<HashMap<PathBuf, Arc<TrackAnalysis>>>,
    library: Mutex<Library>,
    settings: Mutex<Settings>,
    cancel: AtomicBool,
}

type Res<T> = Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

fn hash_path(s: &str) -> String {
    // FNV-1a 64 bits : nom de fichier stable pour l'état d'un album.
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

impl AppState {
    fn album_file(&self, album: &str) -> PathBuf {
        self.data_dir.join("albums").join(format!("{}.json", hash_path(album)))
    }
    fn load_album(&self, album: &str) -> Option<AlbumState> {
        let data = std::fs::read(self.album_file(album)).ok()?;
        serde_json::from_slice(&data).ok()
    }
    fn store_album(&self, a: &AlbumState) -> Res<()> {
        let data = serde_json::to_vec_pretty(a).map_err(err)?;
        export::write_atomic(&self.album_file(&a.path), &data).map_err(err)
    }
    fn save_settings(&self) -> Res<()> {
        let s = self.settings.lock().unwrap().clone();
        let data = serde_json::to_vec_pretty(&s).map_err(err)?;
        export::write_atomic(&self.data_dir.join("settings.json"), &data).map_err(err)
    }
    fn save_library(&self) -> Res<()> {
        let l = self.library.lock().unwrap().clone();
        let data = serde_json::to_vec(&l).map_err(err)?;
        export::write_atomic(&self.data_dir.join("library.json"), &data).map_err(err)
    }
    fn analysis(&self, path: &Path) -> Res<Arc<TrackAnalysis>> {
        if let Some(a) = self.cache.lock().unwrap().get(path) {
            return Ok(a.clone());
        }
        let a = Arc::new(analysis::analyze_track(path).map_err(|e| format!("{}: {e:#}", path.display()))?);
        self.cache.lock().unwrap().insert(path.to_path_buf(), a.clone());
        Ok(a)
    }
}

// ---------------------------------------------------------------------------
// Fichiers et dossiers
// ---------------------------------------------------------------------------

fn audio_files(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| p.is_file() && decode::is_audio_file(p) && !is_hidden(p))
                .collect()
        })
        .unwrap_or_default();
    v.sort_by_key(|p| natural_key(&p.file_name().unwrap_or_default().to_string_lossy()));
    v
}

fn is_hidden(p: &Path) -> bool {
    p.file_name().map(|n| n.to_string_lossy().starts_with('.')).unwrap_or(false)
}

/// Tri « naturel » : « 2 » avant « 10 ».
fn natural_key(s: &str) -> Vec<(u8, u64, String)> {
    let mut out = Vec::new();
    let mut num = String::new();
    let mut txt = String::new();
    for c in s.chars() {
        if c.is_ascii_digit() {
            if !txt.is_empty() {
                out.push((1, 0, txt.to_lowercase()));
                txt.clear();
            }
            num.push(c);
        } else {
            if !num.is_empty() {
                out.push((0, num.parse().unwrap_or(u64::MAX), String::new()));
                num.clear();
            }
            txt.push(c);
        }
    }
    if !num.is_empty() {
        out.push((0, num.parse().unwrap_or(u64::MAX), String::new()));
    }
    if !txt.is_empty() {
        out.push((1, 0, txt.to_lowercase()));
    }
    out
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DirEntry {
    name: String,
    path: String,
    audio: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DirListing {
    path: String,
    parent: Option<String>,
    dirs: Vec<DirEntry>,
    audio_here: usize,
}

#[tauri::command]
fn app_info() -> serde_json::Value {
    serde_json::json!({
        "platform": std::env::consts::OS,
        "version": env!("CARGO_PKG_VERSION"),
        "mobile": cfg!(mobile),
    })
}

#[tauri::command]
fn list_roots() -> Vec<DirEntry> {
    let mut v = Vec::new();
    let mut push = |name: &str, p: PathBuf| {
        if p.is_dir() {
            v.push(DirEntry { name: name.into(), path: p.to_string_lossy().into(), audio: 0 });
        }
    };
    #[cfg(target_os = "android")]
    {
        push("Stockage interne", PathBuf::from("/storage/emulated/0"));
        push("Téléchargements", PathBuf::from("/storage/emulated/0/Download"));
        push("Musique", PathBuf::from("/storage/emulated/0/Music"));
        if let Ok(rd) = std::fs::read_dir("/storage") {
            for e in rd.flatten() {
                let n = e.file_name().to_string_lossy().to_string();
                if n != "emulated" && n != "self" {
                    push(&format!("Carte SD ({n})"), e.path());
                }
            }
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
            let home = PathBuf::from(home);
            push("Dossier personnel", home.clone());
            push("Musique", home.join("Music"));
            push("Téléchargements", home.join("Downloads"));
            push("Bureau", home.join("Desktop"));
        }
        #[cfg(windows)]
        for l in b'A'..=b'Z' {
            let p = PathBuf::from(format!("{}:\\", l as char));
            if p.exists() {
                push(&format!("Disque {}:", l as char), p);
            }
        }
        #[cfg(not(windows))]
        push("Racine", PathBuf::from("/"));
    }
    v
}

#[tauri::command]
fn list_dir(path: String) -> Res<DirListing> {
    let p = PathBuf::from(&path);
    let rd = std::fs::read_dir(&p).map_err(|e| format!("Impossible d'ouvrir {path} : {e}"))?;
    let mut dirs: Vec<DirEntry> = Vec::new();
    let mut audio_here = 0;
    for e in rd.flatten() {
        let ep = e.path();
        if is_hidden(&ep) {
            continue;
        }
        if ep.is_dir() {
            let audio = audio_files(&ep).len();
            dirs.push(DirEntry { name: e.file_name().to_string_lossy().into(), path: ep.to_string_lossy().into(), audio });
        } else if decode::is_audio_file(&ep) {
            audio_here += 1;
        }
    }
    dirs.sort_by_key(|d| natural_key(&d.name));
    Ok(DirListing { path: p.to_string_lossy().into(), parent: p.parent().map(|x| x.to_string_lossy().into()), dirs, audio_here })
}

fn find_albums(root: &Path, depth: usize, out: &mut Vec<PathBuf>, skip: Option<&Path>) {
    if depth > 6 {
        return;
    }
    if let Some(s) = skip {
        if root == s {
            return;
        }
    }
    if !audio_files(root).is_empty() {
        out.push(root.to_path_buf());
    }
    let mut subs: Vec<PathBuf> = std::fs::read_dir(root)
        .map(|rd| rd.flatten().map(|e| e.path()).filter(|p| p.is_dir() && !is_hidden(p)).collect())
        .unwrap_or_default();
    subs.sort_by_key(|p| natural_key(&p.file_name().unwrap_or_default().to_string_lossy()));
    for s in subs {
        find_albums(&s, depth + 1, out, skip);
    }
}

fn album_status(a: &Option<AlbumState>) -> (String, usize) {
    match a {
        None => ("new".into(), 0),
        Some(a) => {
            let nv = a.tracks.iter().filter(|t| t.validated || t.skip).count();
            let st = if a.exported_to.is_some() {
                "exported"
            } else if a.validated {
                "validated"
            } else {
                "analyzed"
            };
            (st.into(), nv)
        }
    }
}

#[tauri::command]
fn scan_library(state: State<'_, Arc<AppState>>, root: String) -> Res<Vec<AlbumSummary>> {
    let rootp = PathBuf::from(&root);
    if !rootp.is_dir() {
        return Err(format!("Dossier introuvable : {root}"));
    }
    {
        let mut s = state.settings.lock().unwrap();
        s.last_root = Some(root.clone());
    }
    let _ = state.save_settings();
    let export_dir = export_base(&state);
    let mut albums = Vec::new();
    find_albums(&rootp, 0, &mut albums, Some(&export_dir));
    Ok(albums
        .into_iter()
        .map(|p| {
            let ps = p.to_string_lossy().to_string();
            let stored = state.load_album(&ps);
            let (status, nv) = album_status(&stored);
            let rel = p.strip_prefix(&rootp).map(|r| r.to_string_lossy().to_string()).unwrap_or_default();
            let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| ps.clone());
            let out_name = Some(folder_name(&ps, &name, stored.as_ref().and_then(|a| a.out_name.as_deref()), &rootp));
            AlbumSummary {
                out_name,
                name,
                rel: if rel.is_empty() { ".".into() } else { rel },
                n_tracks: audio_files(&p).len(),
                path: ps,
                status,
                n_validated: nv,
            }
        })
        .collect())
}

// ---------------------------------------------------------------------------
// Analyse
// ---------------------------------------------------------------------------

fn run_analysis(app: &AppHandle, st: &AppState, album: &str) -> Res<AlbumState> {
    let t0 = std::time::Instant::now();
    let dir = PathBuf::from(album);
    let files = audio_files(&dir);
    if files.is_empty() {
        return Err("Aucun fichier audio dans ce dossier".into());
    }
    let total = files.len();
    let done = std::sync::atomic::AtomicUsize::new(0);
    st.cancel.store(false, Ordering::SeqCst);
    let results: Vec<Result<Arc<TrackAnalysis>, String>> = files
        .par_iter()
        .map(|p| {
            if st.cancel.load(Ordering::SeqCst) {
                return Err("annulé".to_string());
            }
            let r = st.analysis(p);
            let d = done.fetch_add(1, Ordering::SeqCst) + 1;
            let _ = app.emit(
                "progress",
                Progress { task: "analyse".into(), album: album.into(), done: d, total, label: p.file_name().unwrap_or_default().to_string_lossy().into() },
            );
            r
        })
        .collect();
    if st.cancel.load(Ordering::SeqCst) {
        return Err("Analyse annulée".into());
    }
    let ok: Vec<(usize, Arc<TrackAnalysis>)> = results.iter().enumerate().filter_map(|(i, r)| r.as_ref().ok().map(|a| (i, a.clone()))).collect();
    let params = st.settings.lock().unwrap().detect;
    let td: Vec<TrackData> = ok.iter().map(|(_, a)| TrackData { head: &a.head, tail: &a.tail, duration: a.duration }).collect();
    let mut det = detect::detect_album(&td, &params);
    {
        let lib = st.library.lock().unwrap();
        detect::apply_templates(&td, &mut det, &lib.intros(), &lib.outros(), &params);
    }
    let mut det_map: HashMap<usize, Detection> = HashMap::new();
    for ((i, _), d) in ok.iter().zip(det) {
        det_map.insert(*i, d);
    }
    let tracks: Vec<TrackState> = files
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let stem = p.file_stem().unwrap_or_default().to_string_lossy().to_string();
            let (duration, auto, error) = match &results[i] {
                Ok(a) => (a.duration, det_map.remove(&i).unwrap_or_default(), None),
                Err(e) => (0.0, Detection::default(), Some(e.clone())),
            };
            TrackState {
                path: p.to_string_lossy().into(),
                file: p.file_name().unwrap_or_default().to_string_lossy().into(),
                name: export::clean_title(&stem),
                duration,
                cuts: auto.cuts,
                auto,
                validated: false,
                skip: error.is_some(),
                error,
                manual: Manual::default(),
            }
        })
        .collect();
    let n_ok = tracks.iter().filter(|t| t.error.is_none()).count().max(1);
    let any_intro = tracks.iter().any(|t| t.auto.intro_found);
    let titles = tracks.iter().filter(|t| t.auto.title_found).count();
    let any_outro = tracks.iter().any(|t| t.auto.outro_found);
    Ok(AlbumState {
        path: album.into(),
        name: dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        tracks,
        options: AlbumOptions { remove_intro: any_intro, extract_title: titles * 2 >= n_ok, remove_outro: any_outro },
        validated: false,
        exported_to: None,
        analysis_ms: t0.elapsed().as_millis() as u64,
        parts: Parts::default(),
        out_name: None,
    })
}

#[tauri::command]
async fn open_album(app: AppHandle, state: State<'_, Arc<AppState>>, path: String, force: bool) -> Res<AlbumState> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if !force {
            if let Some(a) = st.load_album(&path) {
                let files: Vec<String> = audio_files(Path::new(&path)).iter().map(|p| p.to_string_lossy().to_string()).collect();
                let stored: Vec<String> = a.tracks.iter().map(|t| t.path.clone()).collect();
                if files == stored {
                    return Ok(a);
                }
            }
        }
        if force {
            // Ré-analyse complète : on vide le cache de cet album.
            let mut c = st.cache.lock().unwrap();
            c.retain(|k, _| k.parent().map(|p| p != Path::new(&path)).unwrap_or(true));
        }
        let a = run_analysis(&app, &st, &path)?;
        st.store_album(&a)?;
        Ok(a)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
fn cancel_task(state: State<'_, Arc<AppState>>) {
    state.cancel.store(true, Ordering::SeqCst);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Wave {
    t0: f64,
    hop: f64,
    peaks: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TrackView {
    duration: f64,
    head: Wave,
    tail: Wave,
}

fn wave(fp: &albumtrim_core::fingerprint::Fp) -> Wave {
    Wave { t0: fp.t0, hop: HOP_S, peaks: fp.peak.iter().map(|v| (v.sqrt() * 255.0).round().min(255.0) as u8).collect() }
}

#[tauri::command]
async fn track_view(state: State<'_, Arc<AppState>>, path: String) -> Res<TrackView> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let a = st.analysis(Path::new(&path))?;
        Ok(TrackView { duration: a.duration, head: wave(&a.head), tail: wave(&a.tail) })
    })
    .await
    .map_err(err)?
}

/// Extrait audio pour la lecture : [fréquence u32][i16 mono…] (little-endian).
#[tauri::command]
async fn clip(path: String, start: f64, end: f64) -> Res<tauri::ipc::Response> {
    tauri::async_runtime::spawn_blocking(move || {
        let start = start.max(0.0);
        let end = end.max(start + 0.05).min(start + 120.0);
        let (x, sr) = decode::decode_mono(Path::new(&path), start, end).map_err(err)?;
        let mut out = Vec::with_capacity(4 + x.len() * 2);
        out.extend_from_slice(&sr.to_le_bytes());
        for v in x {
            out.extend_from_slice(&((v.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes());
        }
        Ok(tauri::ipc::Response::new(out))
    })
    .await
    .map_err(err)?
}

#[tauri::command]
fn save_album(state: State<'_, Arc<AppState>>, album: AlbumState) -> Res<()> {
    let mut a = album;
    for t in a.tracks.iter_mut() {
        t.cuts.sanitize(t.duration);
    }
    state.store_album(&a)
}

#[tauri::command]
fn forget_album(state: State<'_, Arc<AppState>>, path: String) -> Res<()> {
    let _ = std::fs::remove_file(state.album_file(&path));
    Ok(())
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

fn default_export_dir() -> PathBuf {
    #[cfg(target_os = "android")]
    {
        PathBuf::from("/storage/emulated/0/AlbumTrim")
    }
    #[cfg(not(target_os = "android"))]
    {
        let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
        let music = home.join("Music");
        if music.is_dir() { music.join("AlbumTrim") } else { home.join("AlbumTrim") }
    }
}

fn export_base(st: &AppState) -> PathBuf {
    st.settings.lock().unwrap().export_dir.clone().map(PathBuf::from).unwrap_or_else(default_export_dir)
}

/// Marqueurs effectifs selon les options de l'album.
/// - intro conservée : l'histoire commence à 0 (pas de titre séparé) ;
/// - intro retirée sans extraction du titre : l'histoire commence au titre ;
/// - sinon : titre exporté à part, histoire après la pause.
fn effective(t: &TrackState, o: &AlbumOptions) -> (Cuts, bool) {
    let mut c = t.cuts;
    c.sanitize(t.duration);
    let mut with_title = o.extract_title && o.remove_intro && c.title_end - c.intro_end > 0.2;
    if !o.remove_intro {
        c.story_start = 0.0;
        with_title = false;
    } else if !o.extract_title {
        c.story_start = c.intro_end;
    }
    if !o.remove_outro {
        c.outro_start = t.duration;
    }
    (c, with_title)
}

/// Nom du dossier d'export : nom choisi, sinon chemin relatif à la bibliothèque
/// à plat (« Série - Tome 1 »), sinon nom de l'album.
fn out_folder_name(a: &AlbumState, root: &Path) -> String {
    folder_name(&a.path, &a.name, a.out_name.as_deref(), root)
}

fn folder_name(path: &str, name: &str, out_name: Option<&str>, root: &Path) -> String {
    if let Some(n) = out_name.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        return export::sanitize_name(n);
    }
    let rel = Path::new(path)
        .strip_prefix(root)
        .ok()
        .map(|r| r.components().map(|c| c.as_os_str().to_string_lossy().to_string()).collect::<Vec<_>>().join(" - "))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| name.to_string());
    export::sanitize_name(&rel)
}

/// Supprime les fichiers « NN - ….mp3 » laissés par un export précédent.
fn clean_previous_export(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        let digits = name.chars().take_while(|c| c.is_ascii_digit()).count();
        if p.is_file() && (2..=3).contains(&digits) && name[digits..].starts_with(" - ") && name.to_lowercase().ends_with(".mp3") {
            let _ = std::fs::remove_file(p);
        }
    }
}

#[tauri::command]
fn set_selected(state: State<'_, Arc<AppState>>, paths: Vec<String>) -> Res<()> {
    state.settings.lock().unwrap().selected = paths;
    state.save_settings()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportSummary {
    dir: String,
    count: usize,
    titles: usize,
    errors: Vec<String>,
    ms: u64,
}

#[tauri::command]
async fn export_album(app: AppHandle, state: State<'_, Arc<AppState>>, album: AlbumState) -> Res<ExportSummary> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let t0 = std::time::Instant::now();
        let (opts, root) = {
            let s = st.settings.lock().unwrap();
            (s.export.clone(), s.last_root.clone())
        };
        let base = export_base(&st);
        let rootp = root.map(PathBuf::from).unwrap_or_default();
        let out_dir = base.join(out_folder_name(&album, &rootp));
        let src = Path::new(&album.path);
        if out_dir.starts_with(src) || src.starts_with(&out_dir) {
            return Err("Le dossier d'export ne peut pas contenir l'album source (ni l'inverse) : changez-le dans les réglages.".into());
        }
        // Dossier propre : on retire les fichiers d'un export précédent (« NN - ….mp3 »),
        // sans toucher à rien d'autre.
        clean_previous_export(&out_dir);
        clean_previous_export(&out_dir.join("titres"));
        let items: Vec<(usize, ExportItem)> = album
            .tracks
            .iter()
            .filter(|t| !t.skip && t.error.is_none())
            .enumerate()
            .map(|(k, t)| {
                let (cuts, with_title) = effective(t, &album.options);
                (k, ExportItem { source: PathBuf::from(&t.path), cuts, index: k as u32 + 1, name: t.name.clone(), album: album.name.clone(), with_title })
            })
            .collect();
        let total = items.len();
        let done = std::sync::atomic::AtomicUsize::new(0);
        st.cancel.store(false, Ordering::SeqCst);
        let results: Vec<Result<export::ExportResult, String>> = items
            .par_iter()
            .map(|(_, it)| {
                if st.cancel.load(Ordering::SeqCst) {
                    return Err("annulé".into());
                }
                let r = export::export_track(it, &opts, &out_dir).map_err(|e| format!("{} : {e:#}", it.name));
                let d = done.fetch_add(1, Ordering::SeqCst) + 1;
                let _ = app.emit("progress", Progress { task: "export".into(), album: album.path.clone(), done: d, total, label: it.name.clone() });
                r
            })
            .collect();
        let errors: Vec<String> = results.iter().filter_map(|r| r.as_ref().err().cloned()).collect();
        let count = results.iter().filter(|r| r.is_ok()).count();
        let titles = results.iter().filter(|r| r.as_ref().map(|x| x.title.is_some()).unwrap_or(false)).count();
        if errors.is_empty() {
            let mut a = album.clone();
            a.exported_to = Some(out_dir.to_string_lossy().into());
            a.validated = true;
            st.store_album(&a)?;
        }
        Ok(ExportSummary { dir: out_dir.to_string_lossy().into(), count, titles, errors, ms: t0.elapsed().as_millis() as u64 })
    })
    .await
    .map_err(err)?
}

// ---------------------------------------------------------------------------
// Réglages et modèles
// ---------------------------------------------------------------------------

#[tauri::command]
fn get_settings(state: State<'_, Arc<AppState>>) -> serde_json::Value {
    let s = state.settings.lock().unwrap().clone();
    let mut v = serde_json::to_value(&s).unwrap();
    v["defaultExportDir"] = serde_json::json!(default_export_dir().to_string_lossy());
    v
}

#[tauri::command]
fn set_settings(state: State<'_, Arc<AppState>>, settings: Settings) -> Res<()> {
    *state.settings.lock().unwrap() = settings;
    state.save_settings()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TemplateInfo {
    id: String,
    name: String,
    kind: String,
    duration: f64,
}

#[tauri::command]
fn list_templates(state: State<'_, Arc<AppState>>) -> Vec<TemplateInfo> {
    state
        .library
        .lock()
        .unwrap()
        .templates
        .iter()
        .map(|t| TemplateInfo { id: t.id.clone(), name: t.name.clone(), kind: t.kind.clone(), duration: t.duration })
        .collect()
}

#[tauri::command]
async fn add_template(state: State<'_, Arc<AppState>>, track: TrackState, kind: String, name: String) -> Res<()> {
    let st = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let a = st.analysis(Path::new(&track.path))?;
        let ok = {
            let mut lib = st.library.lock().unwrap();
            if kind == "intro" {
                lib.add(&name, "intro", &a.head, 0.0, track.cuts.intro_end)
            } else {
                lib.add(&name, "outro", &a.tail, track.cuts.outro_start, a.duration)
            }
        };
        if ok.is_none() {
            return Err("Segment trop court pour être mémorisé".into());
        }
        st.save_library()
    })
    .await
    .map_err(err)?
}

#[tauri::command]
fn delete_template(state: State<'_, Arc<AppState>>, id: String) -> Res<()> {
    state.library.lock().unwrap().templates.retain(|t| t.id != id);
    state.save_library()
}

#[tauri::command]
fn reveal(app: AppHandle, path: String) -> Res<()> {
    #[cfg(desktop)]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener().open_path(path, None::<&str>).map_err(err)
    }
    #[cfg(mobile)]
    {
        let _ = (app, path);
        Ok(())
    }
}

// ---------------------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir().unwrap_or_else(|_| PathBuf::from("."));
            let _ = std::fs::create_dir_all(data_dir.join("albums"));
            let settings: Settings = std::fs::read(data_dir.join("settings.json"))
                .ok()
                .and_then(|d| serde_json::from_slice(&d).ok())
                .unwrap_or_default();
            let library: Library = std::fs::read(data_dir.join("library.json"))
                .ok()
                .and_then(|d| serde_json::from_slice(&d).ok())
                .unwrap_or_default();
            app.manage(Arc::new(AppState {
                data_dir,
                cache: Mutex::new(HashMap::new()),
                library: Mutex::new(library),
                settings: Mutex::new(settings),
                cancel: AtomicBool::new(false),
            }));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            list_roots,
            list_dir,
            scan_library,
            open_album,
            cancel_task,
            track_view,
            clip,
            save_album,
            forget_album,
            export_album,
            set_selected,
            get_settings,
            set_settings,
            list_templates,
            add_template,
            delete_template,
            reveal
        ])
        .run(tauri::generate_context!())
        .expect("erreur au lancement d'AlbumTrim");
}
