//! Export des histoires et des titres découpés.
//!
//! Sécurité : les fichiers sources ne sont jamais modifiés. Chaque sortie est
//! écrite dans un fichier temporaire puis renommée (écriture atomique).

use crate::decode;
use crate::detect::Cuts;
use crate::mp3;
use anyhow::{anyhow, bail, Context, Result};
use mp3lame_encoder::{Bitrate, Builder, FlushNoGap, InterleavedPcm, MonoPcm, Quality};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportOptions {
    /// true : copie des trames MP3 sans ré-encodage quand c'est possible.
    pub lossless: bool,
    /// Débit MP3 en cas de ré-encodage (kbps).
    pub bitrate: u32,
    /// Normalisation de crête à -1 dBFS (ré-encodage).
    pub normalize: bool,
    /// Fondu d'entrée/sortie (ms, ré-encodage).
    pub fade_ms: u32,
    /// Mono 44,1 kHz (format natif Lunii, ré-encodage).
    pub lunii_format: bool,
    pub export_titles: bool,
    pub write_tags: bool,
}

impl Default for ExportOptions {
    fn default() -> Self {
        ExportOptions { lossless: true, bitrate: 128, normalize: false, fade_ms: 15, lunii_format: false, export_titles: true, write_tags: true }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportItem {
    pub source: PathBuf,
    pub cuts: Cuts,
    pub index: u32,
    pub name: String,
    pub album: String,
    pub with_title: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub story: PathBuf,
    pub title: Option<PathBuf>,
    pub story_duration: f64,
    pub lossless: bool,
}

/// Nom de fichier sûr sur Windows/Android.
pub fn sanitize_name(s: &str) -> String {
    let mut out: String = s
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    out = out.trim().trim_end_matches('.').to_string();
    if out.is_empty() {
        out = "piste".into();
    }
    out.chars().take(120).collect()
}

pub fn write_atomic(path: &Path, data: &[u8]) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("création de {}", dir.display()))?;
    }
    let tmp = path.with_extension("albumtrim-tmp");
    std::fs::write(&tmp, data).with_context(|| format!("écriture de {}", tmp.display()))?;
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
    std::fs::rename(&tmp, path).with_context(|| format!("renommage vers {}", path.display()))?;
    Ok(())
}

fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(x), Ok(y)) => x == y,
        _ => a == b,
    }
}

/// Extrait [start, end[ du fichier source en MP3.
pub fn render_segment(source: &Path, start: f64, end: f64, opts: &ExportOptions, tag: Option<&[u8]>) -> Result<(Vec<u8>, bool)> {
    if end - start < 0.05 {
        bail!("segment vide");
    }
    let reencode_needed = opts.normalize || opts.lunii_format || !decode::is_mp3(source);
    if opts.lossless && !reencode_needed {
        let data = std::fs::read(source)?;
        if let Some(scan) = mp3::scan(&data) {
            let out = mp3::cut(&data, &scan, start, end, tag);
            if out.len() > tag.map(|t| t.len()).unwrap_or(0) {
                return Ok((out, true));
            }
        }
    }
    let (mut pcm, ch, sr) = decode::decode_interleaved(source, start, end)?;
    if pcm.is_empty() {
        bail!("aucun audio dans le segment");
    }
    let mut ch = ch;
    if opts.lunii_format && ch > 1 {
        pcm = pcm.chunks(ch).map(|f| f.iter().sum::<f32>() / ch as f32).collect();
        ch = 1;
    }
    if ch > 2 {
        // Réduction en stéréo (2 premiers canaux).
        pcm = pcm.chunks(ch).flat_map(|f| [f[0], f[1]]).collect();
        ch = 2;
    }
    process_pcm(&mut pcm, ch, sr, opts);
    let mut out = Vec::new();
    if let Some(t) = tag {
        out.extend_from_slice(t);
    }
    out.extend(encode_mp3(&pcm, ch, sr, opts)?);
    Ok((out, false))
}

fn process_pcm(pcm: &mut [f32], ch: usize, sr: u32, opts: &ExportOptions) {
    if opts.normalize {
        let peak = pcm.iter().fold(0.0f32, |m, v| m.max(v.abs()));
        if peak > 1e-4 {
            let g = 0.891 / peak; // -1 dBFS
            pcm.iter_mut().for_each(|v| *v *= g);
        }
    }
    let frames = pcm.len() / ch;
    let fade = ((opts.fade_ms as f64 / 1000.0) * sr as f64) as usize;
    let fade = fade.min(frames / 4);
    for i in 0..fade {
        let g = i as f32 / fade as f32;
        for c in 0..ch {
            pcm[i * ch + c] *= g;
            pcm[(frames - 1 - i) * ch + c] *= g;
        }
    }
    pcm.iter_mut().for_each(|v| *v = v.clamp(-1.0, 1.0));
}

fn bitrate(kbps: u32) -> Bitrate {
    match kbps {
        0..=64 => Bitrate::Kbps64,
        65..=96 => Bitrate::Kbps96,
        97..=128 => Bitrate::Kbps128,
        129..=160 => Bitrate::Kbps160,
        161..=192 => Bitrate::Kbps192,
        193..=256 => Bitrate::Kbps256,
        _ => Bitrate::Kbps320,
    }
}

fn encode_mp3(pcm: &[f32], ch: usize, sr: u32, opts: &ExportOptions) -> Result<Vec<u8>> {
    let mut b = Builder::new().ok_or_else(|| anyhow!("LAME indisponible"))?;
    b.set_num_channels(ch as u8).map_err(|e| anyhow!("LAME canaux : {e}"))?;
    b.set_sample_rate(sr).map_err(|e| anyhow!("LAME fréquence : {e}"))?;
    if opts.lunii_format && sr != 44100 {
        b.set_output_sample_rate(std::num::NonZeroU32::new(44100)).map_err(|e| anyhow!("LAME rééchantillonnage : {e}"))?;
    }
    b.set_brate(bitrate(opts.bitrate)).map_err(|e| anyhow!("LAME débit : {e}"))?;
    b.set_quality(Quality::Good).map_err(|e| anyhow!("LAME qualité : {e}"))?;
    let _ = b.set_to_write_vbr_tag(false);
    let mut enc = b.build().map_err(|e| anyhow!("LAME init : {e}"))?;
    let mut out: Vec<u8> = Vec::new();
    // Encodage par blocs pour limiter la mémoire.
    let block = 1152 * 64;
    let i16s: Vec<i16> = pcm.iter().map(|v| (v * 32767.0) as i16).collect();
    for chunk in i16s.chunks(block * ch) {
        out.reserve(mp3lame_encoder::max_required_buffer_size(chunk.len() / ch));
        let n = if ch == 1 {
            enc.encode(MonoPcm(chunk), out.spare_capacity_mut())
        } else {
            enc.encode(InterleavedPcm(chunk), out.spare_capacity_mut())
        }
        .map_err(|e| anyhow!("LAME encodage : {e}"))?;
        unsafe { out.set_len(out.len() + n) };
    }
    out.reserve(7200);
    let n = enc.flush::<FlushNoGap>(out.spare_capacity_mut()).map_err(|e| anyhow!("LAME flush : {e}"))?;
    unsafe { out.set_len(out.len() + n) };
    Ok(out)
}

/// Exporte une piste : histoire (+ titre). `out_dir` = dossier de l'album exporté.
pub fn export_track(item: &ExportItem, opts: &ExportOptions, out_dir: &Path) -> Result<ExportResult> {
    let base = format!("{:02} - {}", item.index, sanitize_name(&item.name));
    let story_path = out_dir.join(format!("{base}.mp3"));
    if same_file(&story_path, &item.source) {
        bail!("le fichier de sortie écraserait la source");
    }
    let mut c = item.cuts;
    let full = decode::probe_info(&item.source)?.duration;
    c.sanitize(full);
    let tag = if opts.write_tags { Some(mp3::id3_tag(&item.name, &item.album, Some(item.index))) } else { None };
    let (data, lossless) = render_segment(&item.source, c.story_start, c.outro_start, opts, tag.as_deref())?;
    write_atomic(&story_path, &data)?;
    let mut title_path = None;
    if opts.export_titles && item.with_title && c.title_end - c.intro_end > 0.2 {
        let p = out_dir.join("titres").join(format!("{base}.mp3"));
        let ttag = if opts.write_tags { Some(mp3::id3_tag(&format!("Titre - {}", item.name), &item.album, Some(item.index))) } else { None };
        let (tdata, _) = render_segment(&item.source, c.intro_end, c.title_end, opts, ttag.as_deref())?;
        write_atomic(&p, &tdata)?;
        title_path = Some(p);
    }
    Ok(ExportResult { story: story_path, title: title_path, story_duration: c.outro_start - c.story_start, lossless })
}

/// Nom lisible à partir du nom de fichier : retire le numéro de piste en tête
/// (« 01 - », « 3. », « 12_ »…) et remplace les soulignés.
pub fn clean_title(stem: &str) -> String {
    let s = stem.replace('_', " ");
    let t = s.trim_start();
    let digits = t.chars().take_while(|c| c.is_ascii_digit()).count();
    let rest = if digits > 0 && digits <= 3 {
        let r = &t[digits..];
        let r2 = r.trim_start_matches([' ', '-', '.', ')', '–', '—']);
        if r2.len() < r.len() || r.is_empty() { r2 } else { t }
    } else {
        t
    };
    let out = rest.trim().to_string();
    if out.is_empty() { stem.trim().to_string() } else { out }
}

#[cfg(test)]
mod tests {
    use super::clean_title;
    #[test]
    fn titles() {
        assert_eq!(clean_title("01 - Le loup"), "Le loup");
        assert_eq!(clean_title("3. Lila"), "Lila");
        assert_eq!(clean_title("12_Le_chat"), "Le chat");
        assert_eq!(clean_title("Partie 1"), "Partie 1");
        assert_eq!(clean_title("1001 nuits"), "1001 nuits");
        assert_eq!(clean_title("07"), "07");
    }
}
