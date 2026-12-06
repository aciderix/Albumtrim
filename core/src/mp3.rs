//! Scanner de trames MP3 et découpe sans perte (aucun ré-encodage).

#[derive(Debug, Clone, Copy)]
pub struct Frame {
    pub offset: usize,
    pub len: usize,
    pub samples: u32,
}

#[derive(Debug, Clone)]
pub struct Scan {
    pub sample_rate: u32,
    pub frames: Vec<Frame>,
    /// Échantillon de début (cumulé) de chaque trame.
    pub starts: Vec<u64>,
}

impl Scan {
    pub fn total_samples(&self) -> u64 {
        self.starts.last().copied().unwrap_or(0) + self.frames.last().map(|f| f.samples as u64).unwrap_or(0)
    }
    pub fn duration(&self) -> f64 {
        self.total_samples() as f64 / self.sample_rate as f64
    }
    /// Index de la première trame dont le début est >= t (secondes).
    pub fn frame_at(&self, t: f64) -> usize {
        let s = (t.max(0.0) * self.sample_rate as f64).round() as u64;
        self.starts.partition_point(|&x| x < s)
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Header {
    version: u8, // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    layer: u8,   // 1, 2, 3
    sample_rate: u32,
    len: usize,
    samples: u32,
    mono: bool,
}

const BR_V1_L1: [u32; 15] = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448];
const BR_V1_L2: [u32; 15] = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384];
const BR_V1_L3: [u32; 15] = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BR_V2_L1: [u32; 15] = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256];
const BR_V2_L23: [u32; 15] = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

fn parse_header(b: &[u8]) -> Option<Header> {
    if b.len() < 4 || b[0] != 0xFF || (b[1] & 0xE0) != 0xE0 {
        return None;
    }
    let version = (b[1] >> 3) & 0x03;
    if version == 1 {
        return None;
    }
    let layer_bits = (b[1] >> 1) & 0x03;
    if layer_bits == 0 {
        return None;
    }
    let layer = 4 - layer_bits;
    let br_idx = (b[2] >> 4) as usize;
    let sr_idx = ((b[2] >> 2) & 0x03) as usize;
    if br_idx == 0 || br_idx == 15 || sr_idx == 3 {
        return None;
    }
    let pad = ((b[2] >> 1) & 1) as usize;
    let mono = (b[3] >> 6) == 3;
    let sr_base = [44100u32, 48000, 32000][sr_idx];
    let sample_rate = match version {
        3 => sr_base,
        2 => sr_base / 2,
        _ => sr_base / 4,
    };
    let br = match (version == 3, layer) {
        (true, 1) => BR_V1_L1[br_idx],
        (true, 2) => BR_V1_L2[br_idx],
        (true, _) => BR_V1_L3[br_idx],
        (false, 1) => BR_V2_L1[br_idx],
        (false, _) => BR_V2_L23[br_idx],
    } * 1000;
    let (len, samples) = match layer {
        1 => ((12 * br / sample_rate) as usize * 4 + pad * 4, 384),
        2 => ((144 * br / sample_rate) as usize + pad, 1152),
        _ => {
            if version == 3 {
                ((144 * br / sample_rate) as usize + pad, 1152)
            } else {
                ((72 * br / sample_rate) as usize + pad, 576)
            }
        }
    };
    if len < 21 {
        return None;
    }
    Some(Header { version, layer, sample_rate, len, samples, mono })
}

fn same_stream(a: &Header, b: &Header) -> bool {
    a.version == b.version && a.layer == b.layer && a.sample_rate == b.sample_rate
}

/// Taille du tag ID3v2 en tête (0 si absent).
pub fn id3v2_size(data: &[u8]) -> usize {
    if data.len() >= 10 && &data[0..3] == b"ID3" {
        let sz = ((data[6] as usize & 0x7F) << 21)
            | ((data[7] as usize & 0x7F) << 14)
            | ((data[8] as usize & 0x7F) << 7)
            | (data[9] as usize & 0x7F);
        let footer = if data[5] & 0x10 != 0 { 10 } else { 0 };
        10 + sz + footer
    } else {
        0
    }
}

fn is_info_frame(data: &[u8], f: &Frame, h: &Header) -> bool {
    let side = match (h.version == 3, h.mono) {
        (true, false) => 32,
        (true, true) => 17,
        (false, false) => 17,
        (false, true) => 9,
    };
    let p = f.offset + 4 + side;
    let tag = |o: usize| data.get(o..o + 4);
    matches!(tag(p), Some(b"Xing") | Some(b"Info")) || matches!(tag(f.offset + 36), Some(b"VBRI"))
}

/// Analyse toutes les trames audio d'un MP3 (la trame Xing/Info éventuelle est exclue).
pub fn scan(data: &[u8]) -> Option<Scan> {
    let mut pos = id3v2_size(data);
    // Plusieurs tags ID3 empilés : rare, mais possible.
    while pos + 10 < data.len() && &data[pos..pos + 3] == b"ID3" {
        pos += id3v2_size(&data[pos..]);
    }
    let mut frames = Vec::new();
    let mut first: Option<Header> = None;
    let n = data.len();
    while pos + 4 <= n {
        let h = match parse_header(&data[pos..]) {
            Some(h) if first.map(|f| same_stream(&f, &h)).unwrap_or(true) => h,
            _ => {
                pos += 1;
                continue;
            }
        };
        if pos + h.len > n {
            // Trame tronquée en fin de fichier : on l'ignore.
            break;
        }
        if first.is_none() {
            // Validation : la trame suivante doit aussi être valide.
            let next = pos + h.len;
            let ok = next + 4 > n || parse_header(&data[next..]).map(|h2| same_stream(&h, &h2)).unwrap_or(false);
            if !ok {
                pos += 1;
                continue;
            }
            first = Some(h);
            let f = Frame { offset: pos, len: h.len, samples: h.samples };
            if is_info_frame(data, &f, &h) {
                pos += h.len;
                continue;
            }
        }
        frames.push(Frame { offset: pos, len: h.len, samples: h.samples });
        pos += h.len;
    }
    let first = first?;
    let mut starts = Vec::with_capacity(frames.len());
    let mut acc = 0u64;
    for f in &frames {
        starts.push(acc);
        acc += f.samples as u64;
    }
    Some(Scan { sample_rate: first.sample_rate, frames, starts })
}

/// Tag ID3v2.3 minimal (titre, album, piste), en UTF-16 pour les accents.
pub fn id3_tag(title: &str, album: &str, track: Option<u32>) -> Vec<u8> {
    fn text_frame(id: &[u8; 4], text: &str) -> Vec<u8> {
        let mut payload = vec![0x01u8, 0xFF, 0xFE];
        for u in text.encode_utf16() {
            payload.extend_from_slice(&u.to_le_bytes());
        }
        let mut f = Vec::with_capacity(10 + payload.len());
        f.extend_from_slice(id);
        f.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        f.extend_from_slice(&[0, 0]);
        f.extend_from_slice(&payload);
        f
    }
    let mut body = Vec::new();
    if !title.is_empty() {
        body.extend(text_frame(b"TIT2", title));
    }
    if !album.is_empty() {
        body.extend(text_frame(b"TALB", album));
    }
    if let Some(t) = track {
        body.extend(text_frame(b"TRCK", &t.to_string()));
    }
    let sz = body.len();
    let mut tag = vec![b'I', b'D', b'3', 3, 0, 0];
    tag.push(((sz >> 21) & 0x7F) as u8);
    tag.push(((sz >> 14) & 0x7F) as u8);
    tag.push(((sz >> 7) & 0x7F) as u8);
    tag.push((sz & 0x7F) as u8);
    tag.extend(body);
    tag
}

/// Extrait les trames correspondant à [start, end[ (secondes) sans ré-encodage.
pub fn cut(data: &[u8], scan: &Scan, start: f64, end: f64, tag: Option<&[u8]>) -> Vec<u8> {
    let i0 = scan.frame_at(start);
    let i1 = scan.frame_at(end).min(scan.frames.len());
    let mut out = Vec::new();
    if let Some(t) = tag {
        out.extend_from_slice(t);
    }
    if i0 < i1 {
        let a = scan.frames[i0].offset;
        let last = scan.frames[i1 - 1];
        // Les trames sont contiguës sauf en cas de données parasites : on copie trame par trame.
        let contiguous = scan.frames[i0..i1].windows(2).all(|w| w[0].offset + w[0].len == w[1].offset);
        if contiguous {
            out.extend_from_slice(&data[a..last.offset + last.len]);
        } else {
            for f in &scan.frames[i0..i1] {
                out.extend_from_slice(&data[f.offset..f.offset + f.len]);
            }
        }
    }
    out
}
