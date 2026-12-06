//! Décodage audio (symphonia, pur Rust) : MP3, AAC/M4A, FLAC, OGG/Vorbis, WAV.

use anyhow::{anyhow, Context, Result};
use std::fs::File;
use std::path::Path;
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{Decoder, DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymError;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::{Time, TimeBase};

pub const AUDIO_EXTENSIONS: &[&str] = &["mp3", "m4a", "m4b", "aac", "mp4", "flac", "ogg", "oga", "wav"];

pub fn is_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| AUDIO_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

pub fn is_mp3(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("mp3"))
        .unwrap_or(false)
}

struct Opened {
    format: Box<dyn FormatReader>,
    decoder: Box<dyn Decoder>,
    track_id: u32,
    sample_rate: u32,
    n_frames: Option<u64>,
    time_base: Option<TimeBase>,
}

fn open(path: &Path) -> Result<Opened> {
    let file = File::open(path).with_context(|| format!("ouverture de {}", path.display()))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    let fmt_opts = FormatOptions { enable_gapless: false, ..Default::default() };
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &fmt_opts, &MetadataOptions::default())
        .with_context(|| format!("format non reconnu : {}", path.display()))?;
    let format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| anyhow!("aucune piste audio"))?;
    let track_id = track.id;
    let params = track.codec_params.clone();
    let decoder = symphonia::default::get_codecs()
        .make(&params, &DecoderOptions::default())
        .context("codec non supporté")?;
    Ok(Opened {
        format,
        decoder,
        track_id,
        sample_rate: params.sample_rate.unwrap_or(44100),
        n_frames: params.n_frames,
        time_base: params.time_base,
    })
}

/// Informations de base d'un fichier.
#[derive(Debug, Clone)]
pub struct AudioInfo {
    pub duration: f64,
    pub sample_rate: u32,
}

/// Durée exacte : scanner MP3 maison pour les MP3, métadonnées sinon,
/// décodage complet en dernier recours.
pub fn probe_info(path: &Path) -> Result<AudioInfo> {
    if is_mp3(path) {
        if let Ok(data) = std::fs::read(path) {
            if let Some(scan) = crate::mp3::scan(&data) {
                if scan.frames.len() > 2 {
                    return Ok(AudioInfo { duration: scan.duration(), sample_rate: scan.sample_rate });
                }
            }
        }
    }
    let o = open(path)?;
    if let (Some(n), Some(tb)) = (o.n_frames, o.time_base) {
        let t = tb.calc_time(n);
        let d = t.seconds as f64 + t.frac;
        if d > 0.0 {
            return Ok(AudioInfo { duration: d, sample_rate: o.sample_rate });
        }
    }
    if let Some(n) = o.n_frames {
        return Ok(AudioInfo { duration: n as f64 / o.sample_rate as f64, sample_rate: o.sample_rate });
    }
    // Dernier recours : tout décoder.
    let mut frames: u64 = 0;
    let mut sr = o.sample_rate;
    decode_each(path, 0.0, |_, ch, rate, _| {
        sr = rate;
        let _ = ch;
        frames += 1;
        true
    })?;
    let mut total = 0u64;
    decode_each(path, 0.0, |buf, ch, _, _| {
        total += (buf.len() / ch.max(1)) as u64;
        true
    })?;
    let _ = frames;
    Ok(AudioInfo { duration: total as f64 / sr as f64, sample_rate: sr })
}

/// Décode le fichier à partir de `start` secondes (avec seek si > 0) et appelle
/// `f(samples_entrelacés, canaux, fréquence, temps_du_premier_échantillon)`
/// pour chaque paquet. `f` renvoie false pour arrêter.
pub fn decode_each<F>(path: &Path, start: f64, mut f: F) -> Result<()>
where
    F: FnMut(&[f32], usize, u32, f64) -> bool,
{
    let mut o = open(path)?;
    let tb = o.time_base;
    let sr0 = o.sample_rate;
    let ts_to_secs = |ts: u64| -> f64 {
        match tb {
            Some(tb) => {
                let t = tb.calc_time(ts);
                t.seconds as f64 + t.frac
            }
            None => ts as f64 / sr0 as f64,
        }
    };
    let mut fallback_time = 0.0f64;
    if start > 0.0 {
        let res = o.format.seek(
            SeekMode::Accurate,
            SeekTo::Time { time: Time::from(start), track_id: Some(o.track_id) },
        );
        match res {
            Ok(_) => {
                o.decoder.reset();
                fallback_time = start;
            }
            Err(_) => {
                // Impossible de chercher : on décode depuis le début, l'appelant filtre par temps.
                drop(o);
                o = open(path)?;
            }
        }
    }
    let mut sbuf: Option<SampleBuffer<f32>> = None;
    loop {
        let packet = match o.format.next_packet() {
            Ok(p) => p,
            Err(SymError::IoError(_)) => break,
            Err(SymError::ResetRequired) => break,
            Err(e) => return Err(e.into()),
        };
        if packet.track_id() != o.track_id {
            continue;
        }
        let t0 = if tb.is_some() { ts_to_secs(packet.ts()) } else { fallback_time };
        match o.decoder.decode(&packet) {
            Ok(buf) => {
                let spec = *buf.spec();
                let ch = spec.channels.count().max(1);
                let frames = buf.frames();
                if frames == 0 {
                    continue;
                }
                let need = buf.capacity();
                if sbuf.as_ref().map(|b| b.capacity() < need).unwrap_or(true) {
                    sbuf = Some(SampleBuffer::<f32>::new(need as u64, spec));
                }
                let sb = sbuf.as_mut().unwrap();
                sb.copy_interleaved_ref(buf);
                let samples = &sb.samples()[..frames * ch];
                fallback_time = t0 + frames as f64 / spec.rate as f64;
                if !f(samples, ch, spec.rate, t0) {
                    break;
                }
            }
            Err(SymError::DecodeError(_)) => continue,
            Err(SymError::IoError(_)) => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

/// Signal mono sur [start, end[ (secondes), à la fréquence native.
pub fn decode_mono(path: &Path, start: f64, end: f64) -> Result<(Vec<f32>, u32)> {
    let mut out: Vec<f32> = Vec::new();
    let mut rate = 0u32;
    let mut began = false;
    decode_each(path, start, |buf, ch, sr, t0| {
        rate = sr;
        let n = buf.len() / ch;
        let mut i0 = 0usize;
        if !began {
            if t0 + n as f64 / sr as f64 <= start {
                return true;
            }
            if t0 < start {
                i0 = ((start - t0) * sr as f64).round() as usize;
            }
            began = true;
        }
        let tcur = t0 + i0 as f64 / sr as f64;
        if tcur >= end {
            return false;
        }
        let max_n = (((end - tcur) * sr as f64).ceil() as usize).min(n - i0.min(n));
        let inv = 1.0 / ch as f32;
        for k in i0..(i0 + max_n).min(n) {
            let mut s = 0.0;
            for c in 0..ch {
                s += buf[k * ch + c];
            }
            out.push(s * inv);
        }
        true
    })?;
    if rate == 0 {
        return Err(anyhow!("aucun audio décodé"));
    }
    Ok((out, rate))
}

/// Signal entrelacé (multi-canal) sur [start, end[. Renvoie (samples, canaux, fréquence).
pub fn decode_interleaved(path: &Path, start: f64, end: f64) -> Result<(Vec<f32>, usize, u32)> {
    let mut out: Vec<f32> = Vec::new();
    let mut rate = 0u32;
    let mut chans = 0usize;
    let mut began = false;
    decode_each(path, start, |buf, ch, sr, t0| {
        if chans == 0 {
            chans = ch;
            rate = sr;
        }
        if ch != chans {
            return true; // changement de format en cours de flux : on ignore ce paquet
        }
        let n = buf.len() / ch;
        let mut i0 = 0usize;
        if !began {
            if t0 + n as f64 / sr as f64 <= start {
                return true;
            }
            if t0 < start {
                i0 = ((start - t0) * sr as f64).round() as usize;
            }
            began = true;
        }
        let tcur = t0 + i0 as f64 / sr as f64;
        if tcur >= end {
            return false;
        }
        let i1 = (i0 + ((end - tcur) * sr as f64).ceil() as usize).min(n);
        if i0 < i1 {
            out.extend_from_slice(&buf[i0 * ch..i1 * ch]);
        }
        true
    })?;
    if rate == 0 {
        return Err(anyhow!("aucun audio décodé"));
    }
    Ok((out, chans, rate))
}
