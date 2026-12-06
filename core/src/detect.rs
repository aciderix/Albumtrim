//! Détection des intros / titres / outros communs à un album.
//!
//! Principe : chaque piste est comparée à ses voisines. On cherche, le long de
//! diagonales (décalage temporel constant), la plus longue zone où les empreintes
//! coïncident (taux d'erreur binaire faible). L'intro d'une piste se termine là où
//! elle cesse de ressembler aux autres ; même chose depuis la fin pour l'outro.
//! Le titre est la première phrase qui suit l'intro, délimitée par une pause
//! (ou par un jingle de transition commun).

use crate::fingerprint::{Fp, HOP_S};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Cuts {
    /// Fin de l'intro = début du titre (s).
    pub intro_end: f64,
    /// Fin du titre (s).
    pub title_end: f64,
    /// Début de l'histoire (s) ; >= title_end (la pause entre les deux est supprimée).
    pub story_start: f64,
    /// Début de l'outro = fin de l'histoire (s).
    pub outro_start: f64,
}

impl Cuts {
    pub fn full(duration: f64) -> Cuts {
        Cuts { intro_end: 0.0, title_end: 0.0, story_start: 0.0, outro_start: duration }
    }
    /// Remet les marqueurs dans un ordre cohérent.
    pub fn sanitize(&mut self, duration: f64) {
        let c = |v: f64| v.clamp(0.0, duration);
        self.intro_end = c(self.intro_end);
        self.title_end = c(self.title_end).max(self.intro_end);
        self.story_start = c(self.story_start).max(self.title_end);
        self.outro_start = c(self.outro_start).max(self.story_start);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Detection {
    pub cuts: Cuts,
    pub intro_found: bool,
    /// Proportion des pistes voisines partageant l'intro (0..1).
    pub intro_conf: f32,
    pub title_found: bool,
    pub transition_found: bool,
    pub outro_found: bool,
    pub outro_conf: f32,
}

/// Données d'analyse d'une piste nécessaires à la détection.
pub struct TrackData<'a> {
    pub head: &'a Fp,
    pub tail: &'a Fp,
    pub duration: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DetectParams {
    /// L'intro doit commencer dans les N premières secondes.
    pub start_window: f64,
    /// Décalage max entre deux pistes (s).
    pub max_lag: f64,
    /// Durée minimale d'une intro/outro (s).
    pub min_len: f64,
    /// Durée max d'un titre (s).
    pub max_title: f64,
    /// Pause minimale qui termine le titre (s).
    pub min_pause: f64,
    /// Nombre max de pistes voisines comparées.
    pub neighbors: usize,
    /// Passage différent toléré au milieu d'une intro/outro (s).
    pub bridge: f64,
}

impl Default for DetectParams {
    fn default() -> Self {
        DetectParams { start_window: 15.0, max_lag: 8.0, min_len: 1.5, max_title: 12.0, min_pause: 0.30, neighbors: 10, bridge: 0.3 }
    }
}

const SILENT_DB: f32 = -50.0;
const WIN: usize = 16; // lissage du BER (~0,19 s)
const BER_MATCH: f32 = 0.30;
const NEUTRAL_COST: u32 = 6;

#[derive(Debug, Clone, Copy)]
pub struct Run {
    pub a_start: usize,
    pub a_end: usize, // exclusif
    pub b_start: usize,
    pub b_end: usize,
    pub ber: f32,
}

impl Run {
    pub fn len(&self) -> usize {
        self.a_end - self.a_start
    }
}

/// Paramètres de recherche d'un segment commun.
struct RunSearch {
    a_start_max: usize,
    b_start_max: usize,
    a_start_min: usize,
    b_start_min: usize,
    max_lag: isize,
    min_solid: usize,
    /// Trou maximal comblé entre deux morceaux d'une même zone commune (trames).
    bridge: usize,
}

fn silent(e: &[f32]) -> Vec<bool> {
    e.iter().map(|&v| v < SILENT_DB).collect()
}

/// Cherche la plus longue zone commune entre `a` et `b`.
fn best_common_run(a: &Fp, a_sil: &[bool], b: &Fp, b_sil: &[bool], p: &RunSearch) -> Option<Run> {
    let (na, nb) = (a.len() as isize, b.len() as isize);
    if na < WIN as isize || nb < WIN as isize {
        return None;
    }
    // 1) Décalages candidats : votes des trames quasi identiques au début.
    let qa = (p.a_start_max + 6 * (1.0 / HOP_S) as usize).min(na as usize);
    let lags: Vec<isize> = (-p.max_lag..=p.max_lag).collect();
    // Score d'un décalage : densité maximale de trames concordantes sur ~0,5 s
    // (un segment commun produit des concordances contiguës, le hasard non).
    const DW: usize = 43;
    let mut votes: Vec<(isize, u32)> = lags
        .par_iter()
        .map(|&lag| {
            let i0 = p.a_start_min.max((-lag).max(0) as usize);
            let i1 = qa.min((nb - lag).max(0) as usize);
            if i1 <= i0 {
                return (lag, 0);
            }
            let mut ring = [0u8; DW];
            let (mut cur, mut best) = (0u32, 0u32);
            for (n, i) in (i0..i1).enumerate() {
                let j = (i as isize + lag) as usize;
                let m = a.mask[i] & b.mask[j];
                let dn = m.count_ones();
                let hit = !a_sil[i] && !b_sil[j] && dn >= 8 && ((a.bits[i] ^ b.bits[j]) & m).count_ones() * 4 <= dn;
                let h = hit as u8;
                cur = cur + h as u32 - ring[n % DW] as u32;
                ring[n % DW] = h;
                best = best.max(cur);
            }
            (lag, best)
        })
        .collect();
    votes.sort_by(|x, y| y.1.cmp(&x.1));
    let mut cands: Vec<isize> = Vec::new();
    if -p.max_lag <= 0 && p.max_lag >= 0 {
        cands.push(0);
    }
    for &(lag, c) in &votes {
        if c < 12 || cands.len() >= 10 {
            break;
        }
        if cands.iter().all(|&l| (l - lag).abs() > 3) {
            cands.push(lag);
        }
    }
    if std::env::var("AT_DEBUG2").is_ok() { eprintln!("  votes {:?} cands {:?}", &votes[..votes.len().min(6)], cands); }
    let mut best: Option<Run> = None;
    for &lag0 in &cands {
        for lag in (lag0 - 2)..=(lag0 + 2) {
            if let Some(r) = run_on_diagonal(a, a_sil, b, b_sil, lag, p) {
                let better = match &best {
                    None => true,
                    Some(b0) => r.len() > b0.len() || (r.len() == b0.len() && r.ber < b0.ber),
                };
                if better {
                    best = Some(r);
                }
            }
        }
    }
    best
}

fn run_on_diagonal(a: &Fp, a_sil: &[bool], b: &Fp, b_sil: &[bool], lag: isize, p: &RunSearch) -> Option<Run> {
    let (na, nb) = (a.len() as isize, b.len() as isize);
    let i0 = (-lag).max(0);
    let i1 = na.min(nb - lag);
    if i1 - i0 < WIN as isize {
        return None;
    }
    let (i0, i1) = (i0 as usize, i1 as usize);
    let n = i1 - i0;
    // cost = bits fiables différents, den = bits fiables comparés.
    let mut cost = Vec::with_capacity(n);
    let mut den = Vec::with_capacity(n);
    let mut neutral = Vec::with_capacity(n);
    for i in i0..i1 {
        let j = (i as isize + lag) as usize;
        let m = a.mask[i] & b.mask[j];
        if (a_sil[i] && b_sil[j]) || m.count_ones() < 4 {
            cost.push(NEUTRAL_COST);
            den.push(32);
            neutral.push(true);
        } else {
            cost.push(((a.bits[i] ^ b.bits[j]) & m).count_ones());
            den.push(m.count_ones());
            neutral.push(false);
        }
    }
    // BER lissé (somme glissante centrée).
    let mut pref = vec![0u32; n + 1];
    let mut pden = vec![0u32; n + 1];
    for k in 0..n {
        pref[k + 1] = pref[k] + cost[k];
        pden[k + 1] = pden[k] + den[k];
    }
    let half = WIN / 2;
    let ok: Vec<bool> = (0..n)
        .map(|k| {
            let lo = k.saturating_sub(half);
            let hi = (k + half).min(n);
            let s = (pref[hi] - pref[lo]) as f32 / (pden[hi] - pden[lo]).max(1) as f32;
            s < BER_MATCH
        })
        .collect();
    // Segments, en fusionnant les trous courts (< 0,3 s).
    let gap_max = (0.12 / HOP_S) as usize;
    let mut segs: Vec<(usize, usize)> = Vec::new();
    let mut k = 0;
    while k < n {
        if ok[k] {
            let s = k;
            while k < n && ok[k] {
                k += 1;
            }
            if let Some(last) = segs.last_mut() {
                if s - last.1 <= gap_max {
                    last.1 = k;
                    continue;
                }
            }
            segs.push((s, k));
        } else {
            k += 1;
        }
    }
    // Affinage des bords : le lissage déborde d'environ WIN/2.
    let good = |k: usize| !neutral[k] && cost[k] * 3 <= den[k];
    let refined: Vec<(usize, usize, usize)> = segs
        .iter()
        .filter_map(|&(s, e)| {
            let mut s2 = s;
            while s2 < e && !good(s2) {
                s2 += 1;
            }
            let mut e2 = e;
            while e2 > s2 && !good(e2 - 1) {
                e2 -= 1;
            }
            if e2 <= s2 {
                return None;
            }
            let solid = (s2..e2).filter(|&k| good(k)).count();
            Some((s2, e2, solid))
        })
        .collect();
    let mut best: Option<Run> = None;
    for (idx, &(s2, e2, solid0)) in refined.iter().enumerate() {
        let a_s = i0 + s2;
        let b_s = (a_s as isize + lag) as usize;
        if a_s > p.a_start_max || b_s > p.b_start_max || a_s < p.a_start_min || b_s < p.b_start_min {
            continue;
        }
        // Chaînage : un passage différent au milieu de l'intro (bruitage, passage calme,
        // mixage) ne doit pas couper la zone commune si elle reprend sur le même décalage.
        let (mut end, mut solid) = (e2, solid0);
        for &(ns, ne, nsolid) in &refined[idx + 1..] {
            if ns - end > p.bridge || nsolid < frames(1.0) {
                if ns - end > p.bridge {
                    break;
                }
                continue;
            }
            end = ne;
            solid += nsolid;
        }
        if solid < p.min_solid {
            continue;
        }
        let ber = (s2..end).map(|k| cost[k]).sum::<u32>() as f32 / (s2..end).map(|k| den[k]).sum::<u32>().max(1) as f32;
        let r = Run { a_start: a_s, a_end: i0 + end, b_start: b_s, b_end: (((i0 + end) as isize) + lag) as usize, ber };
        if best.map(|b0| r.len() > b0.len()).unwrap_or(true) {
            best = Some(r);
        }
    }
    best
}

fn frames(s: f64) -> usize {
    (s / HOP_S).round() as usize
}

fn percentile(v: &[f32], q: f32) -> f32 {
    if v.is_empty() {
        return -90.0;
    }
    let mut s: Vec<f32> = v.iter().copied().filter(|x| x.is_finite()).collect();
    s.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let idx = ((s.len() - 1) as f32 * q).round() as usize;
    s[idx]
}

fn smooth(e: &[f32], w: usize) -> Vec<f32> {
    let n = e.len();
    let mut pref = vec![0f64; n + 1];
    for i in 0..n {
        pref[i + 1] = pref[i] + e[i] as f64;
    }
    (0..n)
        .map(|i| {
            let lo = i.saturating_sub(w / 2);
            let hi = (i + w / 2 + 1).min(n);
            ((pref[hi] - pref[lo]) / (hi - lo) as f64) as f32
        })
        .collect()
}

/// Seuil « pause » adapté au fichier (dB).
fn pause_threshold(e: &[f32]) -> f32 {
    let floor = percentile(e, 0.05);
    let speech = percentile(e, 0.70);
    (floor + 10.0).max(speech - 28.0).min(speech - 12.0)
}

/// Statistique robuste : médiane (haute) des mesures.
fn robust_end(mut v: Vec<f64>) -> Option<f64> {
    if v.is_empty() {
        return None;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    Some(v[v.len() / 2])
}

fn neighbor_pairs(n: usize, k: usize) -> Vec<(usize, usize)> {
    let mut pairs = Vec::new();
    if n <= k + 1 {
        for i in 0..n {
            for j in i + 1..n {
                pairs.push((i, j));
            }
        }
    } else {
        let half = (k / 2).max(1);
        for i in 0..n {
            for d in 1..=half {
                let j = (i + d) % n;
                let (x, y) = if i < j { (i, j) } else { (j, i) };
                if !pairs.contains(&(x, y)) {
                    pairs.push((x, y));
                }
            }
        }
    }
    pairs
}

/// Détection complète sur un album.
pub fn detect_album(tracks: &[TrackData], p: &DetectParams) -> Vec<Detection> {
    let n = tracks.len();
    let mut det: Vec<Detection> = tracks.iter().map(|t| Detection { cuts: Cuts::full(t.duration), ..Default::default() }).collect();
    if n == 0 {
        return det;
    }
    let head_sil: Vec<Vec<bool>> = tracks.iter().map(|t| silent(&t.head.energy)).collect();
    let tails_rev: Vec<Fp> = tracks.iter().map(|t| t.tail.reversed()).collect();
    let tail_sil: Vec<Vec<bool>> = tails_rev.iter().map(|t| silent(&t.energy)).collect();
    let pairs = neighbor_pairs(n, p.neighbors);
    let search = RunSearch {
        a_start_max: frames(p.start_window),
        b_start_max: frames(p.start_window),
        a_start_min: 0,
        b_start_min: 0,
        max_lag: frames(p.max_lag) as isize,
        min_solid: frames(1.0),
        bridge: frames(p.bridge),
    };
    let min_len = frames(p.min_len);

    // --- Intros et outros, comparaisons par paires (en parallèle) ---
    let results: Vec<(usize, usize, Option<Run>, Option<Run>)> = pairs
        .par_iter()
        .map(|&(i, j)| {
            let intro = best_common_run(tracks[i].head, &head_sil[i], tracks[j].head, &head_sil[j], &search);
            if std::env::var("AT_DEBUG").is_ok() { eprintln!("intro {i}-{j}: {:?}", intro.map(|r| (tracks[i].head.time(r.a_start), tracks[i].head.time(r.a_end), r.b_start as isize - r.a_start as isize, r.ber))); }
            let intro = intro.filter(|r| r.len() >= min_len);
            let outro = best_common_run(&tails_rev[i], &tail_sil[i], &tails_rev[j], &tail_sil[j], &search)
                .filter(|r| r.len() >= min_len);
            (i, j, intro, outro)
        })
        .collect();
    let mut compared = vec![0usize; n];
    let mut intro_ends: Vec<Vec<f64>> = vec![Vec::new(); n];
    let mut outro_starts: Vec<Vec<f64>> = vec![Vec::new(); n];
    for (i, j, intro, outro) in &results {
        compared[*i] += 1;
        compared[*j] += 1;
        if let Some(r) = intro {
            intro_ends[*i].push(tracks[*i].head.time(r.a_end));
            intro_ends[*j].push(tracks[*j].head.time(r.b_end));
        }
        if let Some(r) = outro {
            // Indices inversés -> temps direct.
            let ti = &tracks[*i].tail;
            let tj = &tracks[*j].tail;
            outro_starts[*i].push(ti.time(ti.len() - r.a_end));
            outro_starts[*j].push(tj.time(tj.len() - r.b_end));
        }
    }

    for k in 0..n {
        let t = &tracks[k];
        let d = &mut det[k];
        let cmp = compared[k].max(1) as f32;
        if let Some(end) = robust_end(intro_ends[k].clone()) {
            d.intro_found = true;
            d.intro_conf = intro_ends[k].len() as f32 / cmp;
            d.cuts.intro_end = snap_intro_end(t.head, end);
        }
        // Outro : la plus petite des fins (= début d'outro le plus tardif robuste).
        let neg: Vec<f64> = outro_starts[k].iter().map(|v| -v).collect();
        if let Some(neg_start) = robust_end(neg) {
            let start = -neg_start;
            if start > d.cuts.intro_end + 5.0 {
                d.outro_found = true;
                d.outro_conf = outro_starts[k].len() as f32 / cmp;
                d.cuts.outro_start = refine_outro(t.tail, start);
            }
        }
        refine_title(t.head, d, p);
        d.cuts.sanitize(t.duration);
    }

    // --- Jingle de transition commun après le titre ---
    // Le jingle de transition peut exister en plusieurs variantes dans un même album :
    // on compare chaque piste à davantage de pistes que pour l'intro.
    let trans_pairs = neighbor_pairs(n, 24);
    let trans: Vec<(usize, usize, Option<Run>)> = trans_pairs
        .par_iter()
        .filter(|&&(i, j)| det[i].intro_found && det[j].intro_found)
        .map(|&(i, j)| {
            let ha = tracks[i].head;
            let hb = tracks[j].head;
            // Fenêtre autour de la fin de titre trouvée par les pauses.
            // Le jingle commence après le titre : entre fin d'intro + 0,4 s et fin d'intro + durée max d'un titre.
            let win = |h: &Fp, d: &Detection| -> (usize, usize) {
                let lo = h.index(d.cuts.intro_end + 0.4);
                let hi = h.index(d.cuts.intro_end + p.max_title + 1.0);
                (lo, hi.max(lo + 1))
            };
            let (sa, sa_max) = win(ha, &det[i]);
            let (sb, sb_max) = win(hb, &det[j]);
            let s = RunSearch {
                a_start_min: sa,
                b_start_min: sb,
                a_start_max: sa_max,
                b_start_max: sb_max,
                max_lag: frames(p.max_title) as isize,
                min_solid: frames(0.6),
                bridge: frames(0.2),
            };
            // On se limite à une fenêtre après l'intro pour ne pas capter l'histoire.
            let lim_a = (sa_max + frames(8.0)).min(ha.len());
            let lim_b = (sb_max + frames(8.0)).min(hb.len());
            let a = ha.slice(0, lim_a);
            let b = hb.slice(0, lim_b);
            let r = best_common_run(&a, &head_sil[i][..lim_a], &b, &head_sil[j][..lim_b], &s);
            if std::env::var("AT_DEBUG").is_ok() { eprintln!("trans {i}-{j}: {:?}", r.map(|r| (ha.time(r.a_start), ha.time(r.a_end), r.ber))); }
            let r = r.filter(|r| r.len() >= frames(0.7));
            (i, j, r)
        })
        .collect();
    let mut trans_runs: Vec<Vec<(f64, f64, f32)>> = vec![Vec::new(); n];
    for (i, j, r) in trans {
        if let Some(r) = r {
            let (ha, hb) = (tracks[i].head, tracks[j].head);
            trans_runs[i].push((ha.time(r.a_start), ha.time(r.a_end), r.ber));
            trans_runs[j].push((hb.time(r.b_start), hb.time(r.b_end), r.ber));
        }
    }
    for k in 0..n {
        let head = tracks[k].head;
        let d0 = det[k].clone();
        // Seuls les segments qui suivent directement le titre comptent.
        let near = |st: f64| st > d0.cuts.intro_end + 0.3 && st < d0.cuts.intro_end + p.max_title + 1.0;
        let all: Vec<(f64, f64, f32)> = trans_runs[k].iter().copied().filter(|r| near(r.0)).collect();
        // Plus grand groupe de segments qui commencent au même endroit (± 0,5 s).
        let runs: Vec<(f64, f64, f32)> = all
            .iter()
            .map(|r| all.iter().copied().filter(|x| (x.0 - r.0).abs() < 0.5).collect::<Vec<_>>())
            .max_by_key(|g| g.len())
            .unwrap_or_default();
        // Deux confirmations, ou une seule si la correspondance est très nette
        // (variante de jingle partagée par deux pistes seulement).
        let clear_single = runs.len() == 1 && runs[0].2 < 0.12 && runs[0].1 - runs[0].0 >= 1.5;
        if runs.is_empty() || (runs.len() < 2 && n > 2 && !clear_single) {
            continue;
        }
        let mut starts: Vec<f64> = runs.iter().map(|r| r.0).collect();
        let mut ends: Vec<f64> = runs.iter().map(|r| r.1).collect();
        starts.sort_by(|a, b| a.partial_cmp(b).unwrap());
        ends.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let s = starts[starts.len() / 2];
        let e = ends[ends.len() / 2];
        let d = &mut det[k];
        if s > d.cuts.intro_end + 0.4 && e > s {
            d.transition_found = true;
            d.title_found = true;
            // Fin du titre : début du silence qui précède le jingle (+0,15 s).
            let en = smooth(&head.energy, 5);
            let thr = pause_threshold(&head.energy);
            let mut i = head.index(s).min(en.len().saturating_sub(1));
            let lo = head.index(d.cuts.intro_end);
            while i > lo && en[i - 1] < thr {
                i -= 1;
            }
            d.cuts.title_end = (head.time(i) + 0.15).min(s);
            d.cuts.story_start = skip_silence(head, e);
            d.cuts.sanitize(tracks[k].duration);
        }
    }

    // --- Décision au niveau de l'album : y a-t-il des titres parlés ? ---
    let plausible = det
        .iter()
        .filter(|d| d.title_found && (0.5..=9.0).contains(&(d.cuts.title_end - d.cuts.intro_end)))
        .count();
    if n >= 2 && plausible * 10 < n * 6 {
        for d in det.iter_mut() {
            d.title_found = false;
            d.transition_found = false;
            d.cuts.title_end = d.cuts.intro_end;
            d.cuts.story_start = d.cuts.intro_end;
        }
    }
    det
}

/// Si la zone commune s'arrête en pleine parole (ex. : tous les titres commencent
/// par « Histoire… »), on recule l'intro jusqu'à la pause précédente (max 1,5 s).
fn snap_intro_end(head: &Fp, t: f64) -> f64 {
    let e = smooth(&head.energy, 5);
    if e.is_empty() {
        return t;
    }
    let thr = pause_threshold(&head.energy);
    let k = head.index(t).min(e.len() - 1);
    // Parole juste après la fin de la zone commune ?
    // Une vraie pause (>= 0,25 s) commence-t-elle juste là ? Sinon on est au milieu d'une phrase.
    let pause_len = frames(0.25);
    let lo_chk = k.saturating_sub(frames(0.08));
    let hi_chk = (k + frames(0.15)).min(e.len());
    let pause_here = (lo_chk..hi_chk).any(|i| (i..(i + pause_len).min(e.len())).all(|j| e[j] < thr));
    if pause_here {
        return t;
    }
    let lo = k.saturating_sub(frames(1.5));
    let mut i = k;
    while i > lo {
        if e[i] < thr {
            // Fin de pause trouvée : vérifier sa longueur.
            let end = i;
            let mut s = i;
            while s > 0 && e[s - 1] < thr {
                s -= 1;
            }
            if end - s >= frames(0.25) && head.time(s) > 1.0 {
                return head.time(end + 1);
            }
            i = s;
        }
        i -= 1;
    }
    t
}

/// Avance jusqu'au début du son suivant (garde 0,25 s de marge).
fn skip_silence(head: &Fp, t: f64) -> f64 {
    let e = smooth(&head.energy, 5);
    let thr = pause_threshold(&head.energy);
    let k = head.index(t);
    let lim = (k + frames(3.0)).min(e.len());
    match (k..lim).find(|&i| e[i] > thr) {
        Some(i) if i > k + frames(0.3) => head.time(i) - 0.25,
        _ => t,
    }
}

/// Place début/fin du titre à partir de l'enveloppe d'énergie après l'intro.
fn refine_title(head: &Fp, d: &mut Detection, p: &DetectParams) {
    let e = smooth(&head.energy, 5);
    if e.is_empty() {
        return;
    }
    let thr = pause_threshold(&head.energy);
    let a = head.index(d.cuts.intro_end);
    // Début de parole après l'intro (on ignore le silence éventuel).
    let lim = (a + frames(3.0)).min(e.len());
    let onset = (a..lim).find(|&k| e[k] > thr);
    let Some(onset) = onset else {
        d.cuts.title_end = d.cuts.intro_end;
        d.cuts.story_start = d.cuts.intro_end;
        return;
    };
    if onset > a + frames(0.2) {
        d.cuts.intro_end = (head.time(onset) - 0.12).max(d.cuts.intro_end);
    }
    // Première pause suffisante après au moins 0,5 s de parole.
    let from = onset + frames(0.5);
    let to = (onset + frames(p.max_title)).min(e.len());
    let min_pause = frames(p.min_pause);
    let mut k = from;
    let mut pauses: Vec<(usize, usize)> = Vec::new();
    while k < to {
        if e[k] < thr {
            let s = k;
            while k < e.len() && e[k] < thr && k < s + frames(4.0) {
                k += 1;
            }
            if k - s >= min_pause {
                pauses.push((s, k));
            }
        }
        k += 1;
    }
    // La pause titre/histoire est en général la plus marquée : on prend la première
    // pause d'au moins 75 % de la plus longue (évite « Histoire 4. | Le loup »).
    let longest = pauses.iter().map(|p| p.1 - p.0).max().unwrap_or(0);
    let mut found: Option<(usize, usize)> = pauses.iter().copied().find(|p| (p.1 - p.0) * 4 >= longest * 3);
    if found.is_none() {
        // Repli : creux d'énergie marqué (parole sur fond musical).
        let es = smooth(&head.energy, frames(0.3));
        let from2 = onset + frames(0.8);
        if from2 < to {
            let (mut mi, mut mv) = (from2, f32::MAX);
            for (k, &v) in es.iter().enumerate().take(to).skip(from2) {
                if v < mv {
                    mv = v;
                    mi = k;
                }
            }
            let med = percentile(&es[onset..to], 0.5);
            if med - mv > 8.0 {
                found = Some((mi.saturating_sub(frames(0.1)), mi + frames(0.1)));
            }
        }
    }
    match found {
        Some((s, k)) => {
            let ts = head.time(s);
            let te = head.time(k);
            d.title_found = true;
            d.cuts.title_end = (ts + 0.2).min((ts + te) / 2.0);
            d.cuts.story_start = (te - 0.25).max(d.cuts.title_end);
        }
        None => {
            d.cuts.title_end = d.cuts.intro_end;
            d.cuts.story_start = d.cuts.intro_end;
        }
    }
}

/// Si un silence précède l'outro, on coupe juste après la dernière parole.
fn refine_outro(tail: &Fp, start: f64) -> f64 {
    let e = smooth(&tail.energy, 5);
    let thr = pause_threshold(&tail.energy);
    let s = tail.index(start).min(e.len());
    let lo = s.saturating_sub(frames(4.0));
    let mut k = s;
    while k > lo && e[k - 1] < thr {
        k -= 1;
    }
    if k < s && s - k > frames(0.5) {
        (tail.time(k) + 0.4).min(start)
    } else {
        start
    }
}

/// Cherche un modèle (intro mémorisée) au début d'une empreinte.
/// Renvoie le temps de fin du modèle dans la piste si au moins 80 % du modèle est retrouvé.
pub fn find_template(head: &Fp, tpl: &Fp, start_window: f64) -> Option<f64> {
    let a_sil = silent(&head.energy);
    let b_sil = silent(&tpl.energy);
    let p = RunSearch {
        a_start_max: frames(start_window),
        b_start_max: frames(2.0),
        a_start_min: 0,
        b_start_min: 0,
        max_lag: frames(start_window) as isize,
        min_solid: frames(1.0),
        bridge: frames(2.0),
    };
    let r = best_common_run(head, &a_sil, tpl, &b_sil, &p)?;
    if (r.b_end as f64) >= 0.8 * tpl.len() as f64 {
        // Fin du modèle projetée dans la piste.
        let end_idx = r.a_end + (tpl.len().saturating_sub(r.b_end));
        Some(head.time(end_idx.min(head.len())))
    } else {
        None
    }
}

/// Applique les modèles mémorisés aux pistes sans intro/outro détectée.
pub fn apply_templates(tracks: &[TrackData], det: &mut [Detection], intros: &[Fp], outros: &[Fp], p: &DetectParams) {
    for (k, t) in tracks.iter().enumerate() {
        let d = &mut det[k];
        if !d.intro_found {
            if let Some(end) = intros.iter().filter_map(|tpl| find_template(t.head, tpl, p.start_window)).reduce(f64::max) {
                d.intro_found = true;
                d.intro_conf = 1.0;
                d.cuts.intro_end = end;
                refine_title(t.head, d, p);
            }
        }
        if !d.outro_found {
            let rev = t.tail.reversed();
            if let Some(end_rev) = outros.iter().filter_map(|tpl| find_template(&rev, &tpl.reversed(), p.start_window)).reduce(f64::max) {
                // end_rev est un « temps » dans l'empreinte inversée : on reconvertit en indice.
                let idx = ((end_rev - rev.t0) / HOP_S).round() as usize;
                let start = t.tail.time(t.tail.len().saturating_sub(idx));
                if start > d.cuts.story_start + 5.0 {
                    d.outro_found = true;
                    d.outro_conf = 1.0;
                    d.cuts.outro_start = refine_outro(t.tail, start);
                }
            }
        }
        d.cuts.sanitize(t.duration);
    }
}

/// Diagnostic : meilleur décalage entre deux empreintes et profil du taux d'erreur
/// (par tranches de 0,5 s) sur ce décalage.
pub fn debug_pair(a: &Fp, b: &Fp, max_lag_s: f64, probe_s: f64) -> (isize, Vec<(f64, f32, f32, f32)>) {
    let ml = frames(max_lag_s) as isize;
    let probe = frames(probe_s).min(a.len());
    let mut best = (0isize, f32::MAX);
    for lag in -ml..=ml {
        let (mut num, mut den) = (0u32, 0u32);
        for i in 0..probe {
            let j = i as isize + lag;
            if j < 0 || j as usize >= b.len() {
                continue;
            }
            let m = a.mask[i] & b.mask[j as usize];
            num += ((a.bits[i] ^ b.bits[j as usize]) & m).count_ones();
            den += m.count_ones();
        }
        if den > 2000 {
            let ber = num as f32 / den as f32;
            if ber < best.1 {
                best = (lag, ber);
            }
        }
    }
    let lag = best.0;
    let step = frames(0.5);
    let mut prof = Vec::new();
    let mut i = 0;
    while i + step <= a.len() {
        let (mut num, mut den) = (0u32, 0u32);
        for k in i..i + step {
            let j = k as isize + lag;
            if j < 0 || j as usize >= b.len() {
                continue;
            }
            let m = a.mask[k] & b.mask[j as usize];
            num += ((a.bits[k] ^ b.bits[j as usize]) & m).count_ones();
            den += m.count_ones();
        }
        let ea = a.energy[i..i + step].iter().sum::<f32>() / step as f32;
        let jb = ((i as isize + lag).max(0) as usize).min(b.len().saturating_sub(step));
        let eb = b.energy[jb..jb + step].iter().sum::<f32>() / step as f32;
        prof.push((a.time(i), num as f32 / den.max(1) as f32, ea, eb));
        i += step;
    }
    (lag, prof)
}

/// Diagnostic : pour chaque bloc de 0,5 s de `a` dans [t0, t1], meilleur décalage dans `b`
/// (n'importe où dans b) et taux d'erreur correspondant.
pub fn debug_blocks(a: &Fp, b: &Fp, t0: f64, t1: f64) -> Vec<(f64, f64, f32)> {
    let step = frames(0.5);
    let mut out = Vec::new();
    let mut i = a.index(t0);
    while i + step <= a.index(t1).min(a.len()) {
        let mut best = (0usize, f32::MAX);
        for j in 0..b.len().saturating_sub(step) {
            let (mut num, mut den) = (0u32, 0u32);
            for k in 0..step {
                let m = a.mask[i + k] & b.mask[j + k];
                num += ((a.bits[i + k] ^ b.bits[j + k]) & m).count_ones();
                den += m.count_ones();
            }
            if den > 300 {
                let ber = num as f32 / den as f32;
                if ber < best.1 {
                    best = (j, ber);
                }
            }
        }
        out.push((a.time(i), b.time(best.0), best.1));
        i += step;
    }
    out
}
