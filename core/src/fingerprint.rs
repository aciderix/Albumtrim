//! Empreinte acoustique (style Haitsma-Kalker) : 32 bits par trame de 11,6 ms,
//! robuste au débit, au codec et au volume. Plus enveloppe d'énergie et crêtes
//! pour l'affichage.

use rustfft::{num_complex::Complex32, FftPlanner};
use serde::{Deserialize, Serialize};

/// Pas temporel d'une trame (secondes).
pub const HOP_S: f64 = 0.0116;
const WIN: usize = 1024;
const NBANDS: usize = 33;
const FMIN: f32 = 300.0;
const FMAX: f32 = 2000.0;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Fp {
    /// Temps (secondes, dans le fichier) de la trame 0.
    pub t0: f64,
    pub bits: Vec<u32>,
    /// Bits fiables (différences d'énergie marquées) : seuls ceux-ci sont comparés.
    pub mask: Vec<u32>,
    /// Énergie RMS par trame, en dBFS.
    pub energy: Vec<f32>,
    /// Crête absolue par trame (0..1), pour la forme d'onde.
    pub peak: Vec<f32>,
}

impl Fp {
    pub fn len(&self) -> usize {
        self.bits.len()
    }
    pub fn is_empty(&self) -> bool {
        self.bits.is_empty()
    }
    pub fn time(&self, i: usize) -> f64 {
        self.t0 + i as f64 * HOP_S
    }
    pub fn index(&self, t: f64) -> usize {
        (((t - self.t0) / HOP_S).round().max(0.0) as usize).min(self.len())
    }
    /// Sous-partie [a, b[ (indices).
    pub fn slice(&self, a: usize, b: usize) -> Fp {
        let b = b.min(self.len());
        let a = a.min(b);
        Fp {
            t0: self.time(a),
            bits: self.bits[a..b].to_vec(),
            mask: self.mask[a..b].to_vec(),
            energy: self.energy[a..b].to_vec(),
            peak: self.peak[a..b].to_vec(),
        }
    }
    pub fn reversed(&self) -> Fp {
        let mut r = self.clone();
        r.bits.reverse();
        r.mask.reverse();
        r.energy.reverse();
        r.peak.reverse();
        r
    }
}

/// Filtre passe-bas (sinc fenêtré) + décimation entière.
fn decimate(x: &[f32], factor: usize) -> Vec<f32> {
    if factor <= 1 {
        return x.to_vec();
    }
    let taps = 8 * factor + 1;
    let fc = 0.45 / factor as f32; // fréquence de coupure normalisée (cycles/échantillon)
    let m = (taps - 1) as f32 / 2.0;
    let mut h: Vec<f32> = (0..taps)
        .map(|i| {
            let n = i as f32 - m;
            let sinc = if n == 0.0 { 2.0 * fc } else { (2.0 * std::f32::consts::PI * fc * n).sin() / (std::f32::consts::PI * n) };
            let w = 0.54 - 0.46 * (2.0 * std::f32::consts::PI * i as f32 / (taps - 1) as f32).cos();
            sinc * w
        })
        .collect();
    let s: f32 = h.iter().sum();
    h.iter_mut().for_each(|v| *v /= s);
    let out_len = x.len() / factor;
    let mut out = Vec::with_capacity(out_len);
    let half = taps / 2;
    for o in 0..out_len {
        let c = o * factor;
        let mut acc = 0.0f32;
        if c >= half && c + half < x.len() {
            let seg = &x[c - half..c - half + taps];
            for (a, b) in seg.iter().zip(h.iter()) {
                acc += a * b;
            }
        } else {
            for (k, hv) in h.iter().enumerate() {
                let idx = c as isize + k as isize - half as isize;
                if idx >= 0 && (idx as usize) < x.len() {
                    acc += x[idx as usize] * hv;
                }
            }
        }
        out.push(acc);
    }
    out
}

/// Calcule l'empreinte d'un signal mono `x` échantillonné à `sr`, dont le premier
/// échantillon est au temps `t0` dans le fichier.
pub fn compute(x: &[f32], sr: u32, t0: f64) -> Fp {
    let factor = ((sr as f64 / 11025.0).round() as usize).max(1);
    let y = decimate(x, factor);
    let sr2 = sr as f64 / factor as f64;
    let hop = sr2 * HOP_S;
    let n_frames = if y.len() > WIN { ((y.len() - WIN) as f64 / hop).floor() as usize + 1 } else { 0 };

    let mut planner = FftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(WIN);
    let window: Vec<f32> = (0..WIN)
        .map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / WIN as f32).cos())
        .collect();
    // Bornes de bandes (log) en indices de bin.
    let edges: Vec<usize> = (0..=NBANDS)
        .map(|k| {
            let f = FMIN * (FMAX / FMIN).powf(k as f32 / NBANDS as f32);
            ((f as f64 * WIN as f64 / sr2).round() as usize).clamp(1, WIN / 2)
        })
        .collect();

    let mut buf = vec![Complex32::new(0.0, 0.0); WIN];
    let mut scratch = vec![Complex32::new(0.0, 0.0); fft.get_inplace_scratch_len()];
    let mut prev = [0f32; NBANDS];
    let mut bits = Vec::with_capacity(n_frames);
    let mut masks = Vec::with_capacity(n_frames);
    let mut energy = Vec::with_capacity(n_frames);
    let mut peak = Vec::with_capacity(n_frames);
    let hop_len = hop.round() as usize;
    for n in 0..n_frames {
        let s = (n as f64 * hop).round() as usize;
        let frame = &y[s..s + WIN];
        for i in 0..WIN {
            buf[i] = Complex32::new(frame[i] * window[i], 0.0);
        }
        fft.process_with_scratch(&mut buf, &mut scratch);
        let mut e = [0f32; NBANDS];
        for b in 0..NBANDS {
            let (lo, hi) = (edges[b], edges[b + 1].max(edges[b] + 1));
            let mut acc = 0.0;
            for c in &buf[lo..hi] {
                acc += c.norm_sqr();
            }
            e[b] = acc;
        }
        let mut word = 0u32;
        let mut mags = [(0f32, 0usize); NBANDS - 1];
        for m in 0..NBANDS - 1 {
            let d = (e[m] - e[m + 1]) - (prev[m] - prev[m + 1]);
            if d > 0.0 {
                word |= 1 << m;
            }
            mags[m] = (d.abs(), m);
        }
        // Masque : les 20 différences les plus marquées (hors valeurs quasi nulles).
        let total: f32 = e.iter().sum::<f32>() + prev.iter().sum::<f32>();
        mags.sort_by(|x, y| y.0.partial_cmp(&x.0).unwrap_or(std::cmp::Ordering::Equal));
        let mut mask = 0u32;
        for &(v, m) in mags.iter().take(20) {
            if v > total * 1e-4 && v > 1e-9 {
                mask |= 1 << m;
            }
        }
        prev = e;
        bits.push(word);
        masks.push(mask);
        // Énergie / crête sur la zone centrale de la fenêtre (durée = hop).
        let c0 = s + WIN / 2 - hop_len / 2;
        let seg = &y[c0..(c0 + hop_len).min(y.len())];
        let mut sq = 0.0f32;
        let mut pk = 0.0f32;
        for v in seg {
            sq += v * v;
            pk = pk.max(v.abs());
        }
        let rms = (sq / seg.len().max(1) as f32).sqrt();
        energy.push(20.0 * (rms + 1e-7).log10());
        peak.push(pk.min(1.0));
    }
    // Le centre de la trame n est à s + WIN/2 : on décale t0 en conséquence.
    let center = (WIN as f64 / 2.0) / sr2;
    Fp { t0: t0 + center, bits, mask: masks, energy, peak }
}
