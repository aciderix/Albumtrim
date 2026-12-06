//! Analyse d'une piste : durée + empreintes du début et de la fin.

use crate::decode;
use crate::fingerprint::{self, Fp};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Durée analysée au début de chaque piste (s).
pub const HEAD_S: f64 = 120.0;
/// Durée analysée à la fin de chaque piste (s).
pub const TAIL_S: f64 = 90.0;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrackAnalysis {
    pub path: PathBuf,
    pub duration: f64,
    pub sample_rate: u32,
    pub head: Fp,
    pub tail: Fp,
}

pub fn analyze_track(path: &Path) -> Result<TrackAnalysis> {
    let info = decode::probe_info(path)?;
    let dur = info.duration;
    let (head, tail);
    if dur <= HEAD_S + 10.0 {
        let (x, sr) = decode::decode_mono(path, 0.0, f64::MAX)?;
        let fp = fingerprint::compute(&x, sr, 0.0);
        let real = x.len() as f64 / sr as f64;
        let ts = (real - TAIL_S).max(0.0);
        tail = fp.slice(fp.index(ts), fp.len());
        head = fp;
    } else {
        let (x, sr) = decode::decode_mono(path, 0.0, HEAD_S)?;
        head = fingerprint::compute(&x, sr, 0.0);
        let ts = dur - TAIL_S;
        let (y, sr2) = decode::decode_mono(path, ts, dur + 1.0)?;
        tail = fingerprint::compute(&y, sr2, ts);
    }
    Ok(TrackAnalysis { path: path.to_path_buf(), duration: dur, sample_rate: info.sample_rate, head, tail })
}
