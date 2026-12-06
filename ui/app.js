// AlbumTrim — interface (JS natif, sans framework).
'use strict';

const T = window.__TAURI__;
const invoke = T.core.invoke;
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const S = {
  info: null,
  settings: null,
  root: null,
  albums: [],
  filter: 'all',
  album: null,
  idx: -1,
  marker: 'introEnd',
  views: {},
  saveTimer: null,
};

const MARKERS = ['introEnd', 'titleEnd', 'storyStart', 'outroStart'];
const MCOLORS = { introEnd: '#ff6b6b', titleEnd: '#ffc444', storyStart: '#6fb8ff', outroStart: '#ff9a6b' };
const MLABEL = { introEnd: 'I', titleEnd: 'T', storyStart: 'H', outroStart: 'O' };

// ------------------------------------------------------------------ utilitaires
function fmt(t, dec = 2) {
  if (t == null || !isFinite(t)) return '--';
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return m > 0 ? `${m}:${s.toFixed(dec).padStart(dec + 3, '0')}` : `${s.toFixed(dec)} s`;
}
function fmtShort(t) { return t >= 60 ? fmt(t, 0) : `${t.toFixed(1)}s`; }
function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
let toastTimer = null;
function toast(msg, isErr = false, ms = 3200) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('err', isErr);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function busy(on, label = '', cancellable = true) {
  $('#busy').hidden = !on;
  if (on) {
    $('#busy-label').textContent = label;
    $('#busy-bar').style.width = '0%';
    $('#busy-sub').textContent = '';
    $('#busy-cancel').hidden = !cancellable;
  }
}
// Dialogue intégré (remplace confirm/prompt, peu fiables dans les webviews).
function ask(message, { ok = 'OK', cancel = 'Annuler', input = null, options = null } = {}) {
  return new Promise((resolve) => {
    $('#dlg-msg').textContent = message;
    $('#dlg-ok').textContent = ok;
    $('#dlg-cancel').textContent = cancel;
    const inp = $('#dlg-input'), sel = $('#dlg-select');
    inp.hidden = input === null;
    sel.hidden = !options;
    if (input !== null) inp.value = input;
    if (options) sel.innerHTML = options.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('');
    $('#dlg').hidden = false;
    if (input !== null) setTimeout(() => { inp.focus(); inp.select(); }, 30);
    const done = (v) => { $('#dlg').hidden = true; S.dlgClose = null; resolve(v); };
    S.dlgClose = () => done(null);
    $('#dlg-ok').onclick = () => done(input !== null ? inp.value : options ? sel.value : true);
    $('#dlg-cancel').onclick = () => done(input !== null || options ? null : false);
    inp.onkeydown = (e) => { if (e.key === 'Enter') $('#dlg-ok').click(); if (e.key === 'Escape') $('#dlg-cancel').click(); };
  });
}

async function call(cmd, args) {
  try {
    return await invoke(cmd, args);
  } catch (e) {
    toast(String(e), true, 6000);
    throw e;
  }
}

// ------------------------------------------------------------------ navigation
function show(view) {
  for (const v of ['home', 'album', 'settings']) $(`#view-${v}`).hidden = v !== view;
  $('#btn-back').hidden = view === 'home';
  $('#btn-settings').hidden = view === 'settings';
  S.view = view;
  if (view === 'home') {
    $('#subtitle').textContent = S.root ? `${S.albums.length} album(s)` : '';
  }
  if (view === 'album') requestAnimationFrame(resizeWaves);
}
$('#btn-back').onclick = () => {
  if (S.view === 'album' && $('#view-album').classList.contains('editing') && window.innerWidth < 900) {
    $('#view-album').classList.remove('editing');
    stopAudio();
    return;
  }
  if (S.view === 'album') { flushSave(); stopAudio(); refreshAlbums(); }
  show(S.view === 'settings' && S.album && S.fromAlbum ? 'album' : 'home');
};
$('#btn-settings').onclick = () => { S.fromAlbum = S.view === 'album'; openSettings(); };

// Bouton retour Android (geste) : on gère l'historique nous-mêmes.
history.pushState({}, '');
window.addEventListener('popstate', () => {
  history.pushState({}, '');
  if (!$('#dlg').hidden) { S.dlgClose && S.dlgClose(); return; }
  if (!$('#modal').hidden) { $('#fb-close').click(); return; }
  if (S.view !== 'home') $('#btn-back').click();
});

// ------------------------------------------------------------------ progression
T.event.listen('progress', (e) => {
  const p = e.payload;
  if ($('#busy').hidden) return;
  $('#busy-bar').style.width = `${Math.round((100 * p.done) / Math.max(1, p.total))}%`;
  $('#busy-sub').textContent = `${p.done}/${p.total} · ${p.label}`;
});
$('#busy-cancel').onclick = () => invoke('cancel_task');

// ------------------------------------------------------------------ navigateur de dossiers
const FB = { path: null, resolve: null };
async function pickFolder(title) {
  // Bureau : boîte de dialogue native ; mobile : navigateur intégré.
  if (!S.info.mobile && T.dialog) {
    try {
      const r = await T.dialog.open({ directory: true, multiple: false, title });
      return r || null;
    } catch (e) { /* repli sur le navigateur intégré */ }
  }
  return new Promise(async (resolve) => {
    FB.resolve = resolve;
    $('#modal').hidden = false;
    const roots = await call('list_roots');
    $('#fb-roots').innerHTML = roots.map((r) => `<button class="chip" data-p="${esc(r.path)}">${esc(r.name)}</button>`).join('');
    $$('#fb-roots .chip').forEach((b) => (b.onclick = () => fbOpen(b.dataset.p)));
    fbOpen(S.root || (roots[0] && roots[0].path));
  });
}
async function fbOpen(path) {
  if (!path) return;
  let l;
  try {
    l = await invoke('list_dir', { path });
  } catch (e) {
    $('#fb-list').innerHTML = `<div class="empty"><p>${esc(e)}</p><p class="small">Sur Android, autorisez « Accès à tous les fichiers » pour AlbumTrim dans les paramètres du téléphone, puis revenez ici.</p></div>`;
    $('#fb-path').textContent = path;
    FB.path = path;
    return;
  }
  FB.path = l.path;
  FB.parent = l.parent;
  $('#fb-path').textContent = l.path;
  $('#fb-info').textContent = l.audioHere ? `${l.audioHere} fichier(s) audio ici` : `${l.dirs.length} dossier(s)`;
  $('#fb-list').innerHTML = l.dirs.length
    ? l.dirs.map((d) => `<div class="fb-item" data-p="${esc(d.path)}"><span class="n">&#128193; ${esc(d.name)}</span><span class="c">${d.audio ? d.audio + ' audio' : ''}</span></div>`).join('')
    : '<div class="empty"><p>Aucun sous-dossier</p></div>';
  $$('#fb-list .fb-item').forEach((it) => (it.onclick = () => fbOpen(it.dataset.p)));
}
$('#fb-up').onclick = () => FB.parent && fbOpen(FB.parent);
$('#fb-close').onclick = () => { $('#modal').hidden = true; FB.resolve && FB.resolve(null); FB.resolve = null; };
$('#fb-choose').onclick = () => { $('#modal').hidden = true; FB.resolve && FB.resolve(FB.path); FB.resolve = null; };

// ------------------------------------------------------------------ accueil
$('#btn-pick-root').onclick = async () => {
  const p = await pickFolder('Dossier de la bibliothèque');
  if (p) { S.root = p; await refreshAlbums(); }
};
$('#btn-rescan').onclick = () => refreshAlbums();
$$('#filters .chip').forEach((c) => (c.onclick = () => {
  S.filter = c.dataset.f;
  $$('#filters .chip').forEach((x) => x.classList.toggle('active', x === c));
  renderAlbums();
}));

async function refreshAlbums() {
  if (!S.root) return;
  $('#root-path').textContent = S.root;
  try {
    S.albums = await invoke('scan_library', { root: S.root });
  } catch (e) {
    toast(String(e), true, 6000);
    S.albums = [];
  }
  renderAlbums();
}

const STATUS_LABEL = { new: 'À analyser', analyzed: 'En cours', validated: 'Validé', exported: 'Exporté' };
function renderAlbums() {
  const has = !!S.root;
  $('#btn-rescan').hidden = !has;
  $('#filters').hidden = !S.albums.length;
  $('#btn-pick-root').textContent = has ? 'Changer' : 'Choisir un dossier';
  const list = S.albums.filter((a) =>
    S.filter === 'all' ? true : S.filter === 'todo' ? a.status === 'new' || a.status === 'analyzed' : a.status === S.filter);
  $('#home-empty').hidden = S.albums.length > 0;
  if (has && !S.albums.length) $('#home-empty').innerHTML = '<div class="big">&#128269;</div><p>Aucun fichier audio trouvé dans ce dossier.</p>';
  $('#album-grid').innerHTML = list.map((a) => `
    <div class="album-card" data-p="${esc(a.path)}">
      <div class="name">${esc(a.name)}</div>
      ${a.rel !== a.name && a.rel !== '.' ? `<div class="rel">${esc(a.rel)}</div>` : ''}
      <div class="meta"><span>${a.nTracks} piste(s)</span><span class="badge ${a.status}">${STATUS_LABEL[a.status]}</span></div>
      <div class="progress"><div style="width:${a.nTracks ? (100 * a.nValidated) / a.nTracks : 0}%"></div></div>
    </div>`).join('');
  $$('.album-card').forEach((c) => (c.onclick = () => openAlbum(c.dataset.p, false)));
  if (S.view === 'home') $('#subtitle').textContent = has ? `${S.albums.length} album(s)` : '';
}

// ------------------------------------------------------------------ album
async function openAlbum(path, force) {
  busy(true, force ? 'Nouvelle analyse…' : 'Analyse de l\'album…');
  try {
    S.album = await invoke('open_album', { path, force });
  } catch (e) {
    busy(false);
    toast(String(e), true, 6000);
    return;
  }
  busy(false);
  S.views = {};
  $('#subtitle').textContent = S.album.name;
  $('#opt-intro').checked = S.album.options.removeIntro;
  $('#opt-title').checked = S.album.options.extractTitle;
  $('#opt-outro').checked = S.album.options.removeOutro;
  syncOptState();
  show('album');
  renderTracks();
  const first = S.album.tracks.findIndex((t) => !t.validated && !t.skip);
  selectTrack(first >= 0 ? first : 0, window.innerWidth >= 900);
  if (S.album.analysisMs) toast(`Analyse : ${S.album.tracks.length} piste(s) en ${(S.album.analysisMs / 1000).toFixed(1)} s`);
}

function syncOptState() {
  $('#opt-title').disabled = !$('#opt-intro').checked;
  $('#opt-title').parentElement.style.opacity = $('#opt-intro').checked ? 1 : 0.45;
}
for (const [id, key] of [['#opt-intro', 'removeIntro'], ['#opt-title', 'extractTitle'], ['#opt-outro', 'removeOutro']]) {
  $(id).onchange = () => {
    S.album.options[key] = $(id).checked;
    syncOptState();
    scheduleSave();
    renderTracks();
    drawAll();
  };
}

// Vrai si la majorité des pistes de l'album ont un jingle de transition après le titre :
// une piste sans jingle détecté mérite alors une vérification.
function albumHasJingle() {
  const tr = S.album.tracks.filter((t) => t.auto.introFound);
  return tr.length >= 2 && tr.filter((t) => t.auto.transitionFound).length * 2 > tr.length;
}

function trackWarn(t) {
  const o = S.album.options;
  const w = [];
  if (t.error) w.push('erreur');
  if (o.removeIntro && !t.auto.introFound) w.push('intro ?');
  else if (o.removeIntro && t.auto.introConf < 0.5) w.push('intro incertaine');
  if (o.removeIntro && o.extractTitle && !t.auto.titleFound) w.push('titre ?');
  else if (o.removeIntro && o.extractTitle && t.auto.introFound && !t.auto.transitionFound && albumHasJingle()) w.push('jingle ?');
  if (o.removeOutro && !t.auto.outroFound) w.push('outro ?');
  return w;
}

function renderTracks() {
  const a = S.album;
  $('#track-list').innerHTML = a.tracks.map((t, i) => {
    const c = t.cuts;
    const o = a.options;
    const tags = [];
    if (o.removeIntro) tags.push(`<span class="tag i">intro ${fmtShort(c.introEnd)}</span>`);
    if (o.removeIntro && o.extractTitle) tags.push(`<span class="tag t">titre ${fmtShort(c.titleEnd - c.introEnd)}</span>`);
    if (o.removeIntro) tags.push(`<span class="tag s">histoire à ${fmtShort(o.extractTitle ? c.storyStart : c.introEnd)}</span>`);
    if (o.removeOutro) tags.push(`<span class="tag o">outro ${fmtShort(t.duration - c.outroStart)}</span>`);
    const w = trackWarn(t);
    w.forEach((x) => tags.push(`<span class="tag w">${x}</span>`));
    const st = t.skip ? '<span class="st bad">&#8856;</span>' : t.validated ? '<span class="st ok">&#10004;</span>' : w.length ? '<span class="st warn">&#9888;</span>' : '<span class="st muted">&#9675;</span>';
    return `<div class="track${i === S.idx ? ' sel' : ''}${t.skip ? ' skip' : ''}" data-i="${i}">
      <span class="num">${i + 1}</span><span class="tname">${esc(t.name)}</span>${st}
      <span class="tags">${tags.join('')}</span></div>`;
  }).join('');
  $$('#track-list .track').forEach((el) => (el.onclick = () => selectTrack(+el.dataset.i, true)));
  const nv = a.tracks.filter((t) => t.validated || t.skip).length;
  $('#album-stats').textContent = `${nv}/${a.tracks.length} validée(s)`;
}

async function selectTrack(i, openEditor) {
  if (!S.album || i < 0 || i >= S.album.tracks.length) return;
  stopAudio();
  S.idx = i;
  const t = S.album.tracks[i];
  $$('#track-list .track').forEach((el) => el.classList.toggle('sel', +el.dataset.i === i));
  const sel = $(`#track-list .track[data-i="${i}"]`);
  if (sel) sel.scrollIntoView({ block: 'nearest' });
  if (openEditor) $('#view-album').classList.add('editing');
  $('#editor-empty').hidden = true;
  $('#editor').hidden = false;
  $('#track-name').value = t.name;
  updateMeta();
  $('#btn-skip').classList.toggle('on', t.skip);
  $('#btn-skip').textContent = t.skip ? 'Exclue' : 'Exclure';
  if (t.error) { toast(t.error, true, 6000); }
  if (!S.views[t.path]) {
    try {
      S.views[t.path] = await invoke('track_view', { path: t.path });
    } catch (e) {
      toast(String(e), true);
      return;
    }
  }
  if (S.idx !== i) return;
  setupWaves(t, S.views[t.path]);
  selectMarker(S.marker);
}

function updateMeta() {
  const t = cur();
  if (!t) return;
  const o = S.album.options;
  const c = t.cuts;
  let story = (o.removeOutro ? c.outroStart : t.duration) - (o.removeIntro ? (o.extractTitle ? c.storyStart : c.introEnd) : 0);
  $('#track-meta').textContent = `${t.file} · ${fmt(t.duration, 1)} → histoire ${fmt(Math.max(0, story), 1)}`;
}

const cur = () => (S.album && S.idx >= 0 ? S.album.tracks[S.idx] : null);

$('#track-name').oninput = () => { const t = cur(); t.name = $('#track-name').value; scheduleSave(); const el = $(`#track-list .track[data-i="${S.idx}"] .tname`); if (el) el.textContent = t.name; };

$('#btn-prev').onclick = () => selectTrack(S.idx - 1, true);
$('#btn-validate').onclick = () => {
  const t = cur();
  if (!t) return;
  t.validated = true;
  scheduleSave();
  renderTracks();
  const next = S.album.tracks.findIndex((x, k) => k > S.idx && !x.validated && !x.skip);
  if (next >= 0) selectTrack(next, true);
  else if (S.idx + 1 < S.album.tracks.length) selectTrack(S.idx + 1, true);
  else toast('Album entièrement validé — vous pouvez exporter.');
  if (S.album.tracks.every((x) => x.validated || x.skip)) { S.album.validated = true; scheduleSave(); }
};
$('#btn-skip').onclick = () => {
  const t = cur();
  t.skip = !t.skip;
  $('#btn-skip').classList.toggle('on', t.skip);
  $('#btn-skip').textContent = t.skip ? 'Exclue' : 'Exclure';
  scheduleSave();
  renderTracks();
};
$('#btn-reset').onclick = () => {
  const t = cur();
  t.cuts = { ...t.auto.cuts };
  t.validated = false;
  scheduleSave();
  renderTracks();
  drawAll();
  selectMarker(S.marker);
};
$('#btn-validate-all').onclick = () => {
  S.album.tracks.forEach((t) => { if (!t.error) t.validated = true; });
  S.album.validated = true;
  scheduleSave();
  renderTracks();
  toast('Toutes les pistes sont validées.');
};
$('#btn-reanalyze').onclick = async () => {
  if (!(await ask('Relancer la détection automatique ?\nVos ajustements manuels de cet album seront remplacés.', { ok: 'Ré-analyser' }))) return;
  await openAlbum(S.album.path, true);
};

function scheduleSave() {
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(flushSave, 500);
  updateMeta();
}
function flushSave() {
  if (!S.album) return;
  clearTimeout(S.saveTimer);
  S.saveTimer = null;
  invoke('save_album', { album: S.album }).catch((e) => toast('Sauvegarde impossible : ' + e, true));
}

// ------------------------------------------------------------------ export
$('#btn-export').onclick = async () => {
  const a = S.album;
  const pending = a.tracks.filter((t) => !t.validated && !t.skip).length;
  if (pending && !(await ask(`${pending} piste(s) non validée(s).\nExporter quand même avec les réglages actuels ?`, { ok: 'Exporter' }))) return;
  flushSave();
  busy(true, 'Export…');
  try {
    const r = await invoke('export_album', { album: a });
    busy(false);
    if (r.errors.length) {
      toast(`${r.count} exportée(s), ${r.errors.length} erreur(s) : ${r.errors[0]}`, true, 9000);
    } else {
      a.exportedTo = r.dir;
      a.validated = true;
      toast(`${r.count} histoire(s)${r.titles ? ` + ${r.titles} titre(s)` : ''} exportée(s) en ${(r.ms / 1000).toFixed(1)} s → ${r.dir}`, false, 7000);
    }
  } catch (e) {
    busy(false);
    toast(String(e), true, 8000);
  }
};

// ------------------------------------------------------------------ menu album
$('#btn-more').onclick = (ev) => {
  const m = $('#menu');
  m.hidden = false;
  const r = ev.currentTarget.getBoundingClientRect();
  m.style.top = `${r.bottom + 4}px`;
  m.style.left = `${Math.max(8, Math.min(window.innerWidth - m.offsetWidth - 8, r.right - m.offsetWidth))}px`;
  ev.stopPropagation();
};
document.addEventListener('click', (e) => { if (!$('#menu').hidden && !$('#menu').contains(e.target)) $('#menu').hidden = true; });
$$('#menu button').forEach((b) => (b.onclick = async () => {
  $('#menu').hidden = true;
  const t = cur();
  const a = S.album;
  switch (b.dataset.act) {
    case 'reanalyze':
      $('#btn-reanalyze').click();
      break;
    case 'tpl-intro':
    case 'tpl-outro': {
      if (!t) return;
      const kind = b.dataset.act === 'tpl-intro' ? 'intro' : 'outro';
      const name = await ask('Nom du modèle :', { input: `${a.name} (${kind})`, ok: 'Mémoriser' });
      if (!name) return;
      await call('add_template', { track: t, kind, name });
      toast('Modèle mémorisé : il sera recherché dans les autres albums.');
      break;
    }
    case 'shift-all': {
      const key = await ask('Marqueur à décaler sur toutes les pistes :', { options: [['introEnd', 'Fin intro'], ['titleEnd', 'Fin titre'], ['storyStart', 'Début histoire'], ['outroStart', 'Début outro']], ok: 'Suivant' });
      if (!key) return;
      const d = parseFloat(((await ask('Décalage en secondes (ex. -0,2 ou 0,5) :', { input: '0,1', ok: 'Appliquer' })) || '').replace(',', '.'));
      if (!isFinite(d)) return;
      a.tracks.forEach((x) => { x.cuts[key] += d; sanitize(x); });
      scheduleSave(); renderTracks(); drawAll(); selectMarker(S.marker);
      toast(`Décalage de ${d} s appliqué à ${a.tracks.length} piste(s).`);
      break;
    }
    case 'copy-cut': {
      if (!t) return;
      const ie = t.cuts.introEnd;
      a.tracks.forEach((x) => {
        if (x === t) return;
        const d = ie - x.cuts.introEnd;
        x.cuts.introEnd = ie;
        if (!a.options.extractTitle) { x.cuts.titleEnd = Math.max(x.cuts.titleEnd, ie); x.cuts.storyStart = Math.max(x.cuts.storyStart, ie); }
        else if (d > 0) { x.cuts.titleEnd = Math.max(x.cuts.titleEnd, ie); x.cuts.storyStart = Math.max(x.cuts.storyStart, x.cuts.titleEnd); }
        sanitize(x);
      });
      scheduleSave(); renderTracks(); drawAll();
      toast(`Fin d'intro à ${fmt(ie)} appliquée à toutes les pistes.`);
      break;
    }
    case 'open-export':
      if (a.exportedTo) invoke('reveal', { path: a.exportedTo }).catch(() => toast(a.exportedTo));
      else toast('Album pas encore exporté.');
      break;
    case 'forget':
      if (!(await ask('Oublier les réglages et validations de cet album ?', { ok: 'Oublier' }))) return;
      await call('forget_album', { path: a.path });
      await openAlbum(a.path, true);
      break;
  }
}));

function sanitize(t) {
  const c = t.cuts, d = t.duration;
  const cl = (v) => Math.min(Math.max(v, 0), d);
  c.introEnd = cl(c.introEnd);
  c.titleEnd = Math.max(cl(c.titleEnd), c.introEnd);
  c.storyStart = Math.max(cl(c.storyStart), c.titleEnd);
  c.outroStart = Math.max(cl(c.outroStart), c.storyStart);
}

// ------------------------------------------------------------------ marqueurs
$$('#marker-chips .chip').forEach((c) => (c.onclick = () => selectMarker(c.dataset.m)));
function markerAvailable(m) {
  const o = S.album.options;
  if (m === 'introEnd') return o.removeIntro;
  if (m === 'titleEnd' || m === 'storyStart') return o.removeIntro && o.extractTitle;
  if (m === 'outroStart') return o.removeOutro;
  return true;
}
function selectMarker(m) {
  if (!markerAvailable(m)) m = MARKERS.find(markerAvailable) || m;
  S.marker = m;
  $$('#marker-chips .chip').forEach((c) => {
    c.classList.toggle('active', c.dataset.m === m);
    c.disabled = !markerAvailable(c.dataset.m);
    c.style.opacity = c.disabled ? 0.4 : 1;
  });
  const t = cur();
  $('#marker-time').textContent = t ? fmt(t.cuts[m]) : '--';
  // S'assurer que le marqueur est visible.
  const v = m === 'outroStart' ? S.wTail : S.wHead;
  if (v && t) v.ensureVisible(t.cuts[m]);
  drawAll();
}
function setMarker(m, val, linkStory = true) {
  const t = cur();
  const c = t.cuts;
  const old = c[m];
  c[m] = val;
  // Fin titre / début histoire liés quand ils coïncident.
  if (m === 'titleEnd' && linkStory && Math.abs(c.storyStart - old) < 1e-6) c.storyStart = val;
  if (m === 'introEnd' && !S.album.options.extractTitle) { c.titleEnd = Math.max(c.titleEnd, val); c.storyStart = Math.max(c.storyStart, val); }
  // Contraintes d'ordre (le marqueur déplacé pousse les autres).
  const d = t.duration;
  c[m] = Math.min(Math.max(c[m], 0), d);
  if (m === 'introEnd') { c.titleEnd = Math.max(c.titleEnd, c.introEnd); c.storyStart = Math.max(c.storyStart, c.titleEnd); c.outroStart = Math.max(c.outroStart, c.storyStart); }
  if (m === 'titleEnd') { c.titleEnd = Math.max(c.titleEnd, c.introEnd); c.storyStart = Math.max(c.storyStart, c.titleEnd); c.outroStart = Math.max(c.outroStart, c.storyStart); }
  if (m === 'storyStart') { c.storyStart = Math.max(c.storyStart, c.titleEnd); c.outroStart = Math.max(c.outroStart, c.storyStart); }
  if (m === 'outroStart') { c.outroStart = Math.max(c.outroStart, c.storyStart); }
  t.validated = false;
  $('#marker-time').textContent = fmt(c[S.marker]);
  scheduleSave();
  drawAll();
}
$$('[data-nudge]').forEach((b) => (b.onclick = () => {
  const t = cur();
  if (!t) return;
  setMarker(S.marker, t.cuts[S.marker] + parseFloat(b.dataset.nudge));
  renderTrackRow();
}));
function renderTrackRow() { clearTimeout(S.rowTimer); S.rowTimer = setTimeout(renderTracks, 250); }

// ------------------------------------------------------------------ audio
let actx = null;
const player = { src: null, t0: 0, t1: 0, start: 0, raf: 0, btn: null };
function stopAudio() {
  if (player.src) { try { player.src.stop(); } catch (e) {} player.src = null; }
  cancelAnimationFrame(player.raf);
  if (player.btn) player.btn.classList.remove('playing');
  player.btn = null;
  S.playhead = null;
  drawAll();
}
async function playRange(t0, t1, btn) {
  const t = cur();
  if (!t) return;
  stopAudio();
  t0 = Math.max(0, t0);
  t1 = Math.min(t.duration, t1);
  if (t1 - t0 < 0.05) return;
  if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
  if (actx.state === 'suspended') await actx.resume();
  const token = (player.token = (player.token || 0) + 1);
  let buf;
  try {
    buf = await invoke('clip', { path: t.path, start: t0, end: t1 });
  } catch (e) { toast(String(e), true); return; }
  if (token !== player.token) return;
  const ab = buf instanceof ArrayBuffer ? buf : new Uint8Array(buf).buffer;
  const sr = new DataView(ab).getUint32(0, true);
  const pcm = new Int16Array(ab, 4, (ab.byteLength - 4) >> 1);
  const audio = actx.createBuffer(1, Math.max(1, pcm.length), sr);
  const ch = audio.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
  const src = actx.createBufferSource();
  src.buffer = audio;
  src.connect(actx.destination);
  src.onended = () => { if (player.src === src) stopAudio(); };
  player.src = src;
  player.t0 = t0;
  player.t1 = t0 + audio.duration;
  player.start = actx.currentTime;
  player.btn = btn || null;
  if (btn) btn.classList.add('playing');
  src.start();
  const tick = () => {
    if (player.src !== src) return;
    S.playhead = player.t0 + (actx.currentTime - player.start);
    drawAll();
    player.raf = requestAnimationFrame(tick);
  };
  tick();
}
function playPreset(kind, btn) {
  const t = cur();
  if (!t) return;
  const c = t.cuts;
  switch (kind) {
    case 'stop': return stopAudio();
    case 'introJoin': return playRange(c.introEnd - 2.5, c.introEnd + 2, btn);
    case 'title': return c.titleEnd - c.introEnd > 0.1 ? playRange(c.introEnd, c.titleEnd, btn) : toast('Pas de titre détecté pour cette piste.');
    case 'storyStart': return playRange(c.storyStart, c.storyStart + 6, btn);
    case 'storyEnd': return playRange(c.outroStart - 6, c.outroStart, btn);
    case 'outroJoin': return playRange(c.outroStart - 2, c.outroStart + 2.5, btn);
  }
}
$$('[data-play]').forEach((b) => (b.onclick = () => playPreset(b.dataset.play, b)));
function playSelection() {
  const t = cur();
  if (!t) return;
  if (player.src) return stopAudio();
  const v = t.cuts[S.marker];
  playRange(v - 2, v + 2.5);
}

// ------------------------------------------------------------------ formes d'onde
class WaveView {
  constructor(canvas, kind) {
    this.cv = canvas;
    this.kind = kind;
    this.ctx = canvas.getContext('2d');
    this.pointers = new Map();
    this.drag = null;
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('pointercancel', (e) => this.up(e));
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
  }
  setData(track, wave, duration) {
    this.track = track;
    this.wave = wave;
    this.duration = duration;
    this.dataT0 = Math.max(0, wave.t0 - wave.hop / 2);
    this.dataT1 = Math.min(duration, wave.t0 + wave.peaks.length * wave.hop);
    if (this.kind === 'tail') this.dataT1 = duration;
    this.fit();
  }
  markers() {
    const o = S.album.options;
    if (this.kind === 'head') {
      const m = [];
      if (o.removeIntro) m.push('introEnd');
      if (o.removeIntro && o.extractTitle) m.push('titleEnd', 'storyStart');
      return m;
    }
    return o.removeOutro ? ['outroStart'] : [];
  }
  fit() {
    const c = this.track.cuts;
    if (this.kind === 'head') {
      const o = S.album.options;
      const last = o.removeIntro ? (o.extractTitle ? c.storyStart : c.introEnd) : 0;
      this.v0 = this.dataT0;
      this.v1 = Math.min(this.dataT1, Math.max(last + 6, 15));
    } else {
      this.v1 = this.dataT1;
      this.v0 = Math.max(this.dataT0, Math.min(this.duration - (this.duration - c.outroStart) - 6, this.duration - 15));
    }
    this.clampView();
  }
  clampView() {
    const span = Math.max(0.5, Math.min(this.v1 - this.v0, this.dataT1 - this.dataT0));
    if (this.v0 < this.dataT0) { this.v0 = this.dataT0; this.v1 = this.v0 + span; }
    if (this.v1 > this.dataT1) { this.v1 = this.dataT1; this.v0 = Math.max(this.dataT0, this.v1 - span); }
  }
  zoom(f, center) {
    const c = center ?? (this.v0 + this.v1) / 2;
    const span = Math.max(0.5, Math.min((this.v1 - this.v0) * f, this.dataT1 - this.dataT0));
    const r = (c - this.v0) / (this.v1 - this.v0);
    this.v0 = c - r * span;
    this.v1 = this.v0 + span;
    this.clampView();
    this.draw();
  }
  ensureVisible(t) {
    if (t < this.v0 || t > this.v1) {
      const span = this.v1 - this.v0;
      this.v0 = t - span / 2;
      this.v1 = t + span / 2;
      this.clampView();
    }
  }
  x2t(x) { return this.v0 + (x / this.w) * (this.v1 - this.v0); }
  t2x(t) { return ((t - this.v0) / (this.v1 - this.v0)) * this.w; }
  resize() {
    const r = this.cv.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.dpr = dpr;
    this.w = r.width;
    this.h = r.height;
    this.cv.width = Math.max(1, Math.round(r.width * dpr));
    this.cv.height = Math.max(1, Math.round(r.height * dpr));
    this.draw();
  }
  localX(e) { return e.clientX - this.cv.getBoundingClientRect().left; }
  hitMarker(x) {
    let best = null, bd = 22;
    for (const m of this.markers()) {
      const d = Math.abs(this.t2x(this.track.cuts[m]) - x);
      if (d < bd || (d === bd && m === S.marker)) { bd = d; best = m; }
    }
    return best;
  }
  down(e) {
    this.cv.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, this.localX(e));
    if (this.pointers.size === 2) {
      const xs = [...this.pointers.values()];
      this.pinch = { d: Math.abs(xs[0] - xs[1]) || 1, v0: this.v0, v1: this.v1, c: this.x2t((xs[0] + xs[1]) / 2) };
      this.drag = null;
      return;
    }
    const x = this.localX(e);
    const m = this.hitMarker(x);
    if (m) {
      if (m !== S.marker) selectMarker(m);
      this.drag = { type: 'marker', m, x0: x, moved: false };
    } else {
      this.drag = { type: 'pan', x0: x, v0: this.v0, v1: this.v1, moved: false };
    }
  }
  move(e) {
    if (!this.pointers.has(e.pointerId)) {
      // Survol : curseur adapté.
      this.cv.style.cursor = this.hitMarker(this.localX(e)) ? 'ew-resize' : 'crosshair';
      return;
    }
    this.pointers.set(e.pointerId, this.localX(e));
    if (this.pinch && this.pointers.size === 2) {
      const xs = [...this.pointers.values()];
      const d = Math.abs(xs[0] - xs[1]) || 1;
      const f = this.pinch.d / d;
      const span = Math.max(0.5, (this.pinch.v1 - this.pinch.v0) * f);
      const r = (this.pinch.c - this.pinch.v0) / (this.pinch.v1 - this.pinch.v0);
      this.v0 = this.pinch.c - r * span;
      this.v1 = this.v0 + span;
      this.clampView();
      this.draw();
      return;
    }
    if (!this.drag) return;
    const x = this.localX(e);
    if (Math.abs(x - this.drag.x0) > 4) this.drag.moved = true;
    if (!this.drag.moved) return;
    if (this.drag.type === 'marker') {
      const t = Math.min(Math.max(this.x2t(x), this.dataT0), this.dataT1);
      setMarker(this.drag.m, t);
    } else {
      const dt = ((x - this.drag.x0) / this.w) * (this.drag.v1 - this.drag.v0);
      this.v0 = this.drag.v0 - dt;
      this.v1 = this.drag.v1 - dt;
      this.clampView();
      this.draw();
    }
  }
  up(e) {
    this.pointers.delete(e.pointerId);
    if (this.pointers.size < 2) this.pinch = null;
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    if (!d.moved) {
      // Simple appui : écoute à partir de ce point.
      const t = this.x2t(this.localX(e));
      playRange(t, t + 4);
    } else if (d.type === 'marker') {
      renderTrackRow();
    }
  }
  wheel(e) {
    e.preventDefault();
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const dt = (e.deltaX / this.w) * (this.v1 - this.v0);
      this.v0 += dt; this.v1 += dt; this.clampView(); this.draw();
    } else {
      this.zoom(e.deltaY > 0 ? 1.25 : 0.8, this.x2t(this.localX(e)));
    }
  }
  draw() {
    if (!this.track || !this.w) return;
    const g = this.ctx, dpr = this.dpr, W = this.w, H = this.h;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const c = this.track.cuts;
    const o = S.album.options;
    const top = 16, bot = H - 16, mid = (top + bot) / 2, amp = (bot - top) / 2;
    // Régions
    const region = (a, b, col) => {
      const x0 = Math.max(0, this.t2x(a)), x1 = Math.min(W, this.t2x(b));
      if (x1 > x0) { g.fillStyle = col; g.fillRect(x0, top - 4, x1 - x0, bot - top + 8); }
    };
    const regions = [];
    if (this.kind === 'head') {
      if (o.removeIntro) {
        regions.push([0, c.introEnd, 'rgba(255,107,107,.16)', '#ff6b6b']);
        if (o.extractTitle) {
          regions.push([c.introEnd, c.titleEnd, 'rgba(255,196,68,.18)', '#ffc444']);
          regions.push([c.titleEnd, c.storyStart, 'rgba(142,155,192,.16)', '#8e9bc0']);
          regions.push([c.storyStart, this.duration, 'rgba(111,184,255,.06)', '#6fb8ff']);
        } else regions.push([c.introEnd, this.duration, 'rgba(111,184,255,.06)', '#6fb8ff']);
      } else regions.push([0, this.duration, 'rgba(111,184,255,.06)', '#6fb8ff']);
    } else {
      if (o.removeOutro) {
        regions.push([0, c.outroStart, 'rgba(111,184,255,.06)', '#6fb8ff']);
        regions.push([c.outroStart, this.duration, 'rgba(255,107,107,.16)', '#ff6b6b']);
      } else regions.push([0, this.duration, 'rgba(111,184,255,.06)', '#6fb8ff']);
    }
    regions.forEach(([a, b, col]) => region(a, b, col));
    // Forme d'onde : une barre par pixel (max des crêtes).
    const wv = this.wave, pk = wv.peaks;
    const colorAt = (t) => { for (const r of regions) if (t >= r[0] && t < r[1]) return r[3]; return '#6fb8ff'; };
    for (let x = 0; x < W; x += 1) {
      const ta = this.x2t(x), tb = this.x2t(x + 1);
      let i0 = Math.floor((ta - wv.t0) / wv.hop), i1 = Math.ceil((tb - wv.t0) / wv.hop);
      if (i1 < 0 || i0 >= pk.length) continue;
      i0 = Math.max(0, i0); i1 = Math.min(pk.length, Math.max(i1, i0 + 1));
      let m = 0;
      for (let i = i0; i < i1; i++) if (pk[i] > m) m = pk[i];
      const hgt = Math.max(1, (m / 255) * amp);
      g.fillStyle = colorAt((ta + tb) / 2);
      g.fillRect(x, mid - hgt, 1, hgt * 2);
    }
    // Graduation
    g.fillStyle = '#8e9bc0';
    g.font = '11px system-ui';
    const span = this.v1 - this.v0;
    const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60];
    const step = steps.find((s) => (W / span) * s > 70) || 60;
    const ref = this.kind === 'tail' ? this.duration : 0;
    for (let t = ref - Math.floor((ref - this.v0) / step) * step; t <= this.v1 + 1e-9; t += step) {
      const x = this.t2x(t);
      g.fillRect(x, bot + 2, 1, 4);
      const lbl = this.kind === 'tail' ? `-${fmtShort(this.duration - t)}` : fmtShort(t);
      g.fillText(lbl, x + 3, H - 3);
    }
    // Marqueurs
    for (const m of this.markers()) {
      const x = this.t2x(c[m]);
      if (x < -20 || x > W + 20) continue;
      const sel = m === S.marker;
      g.strokeStyle = MCOLORS[m];
      g.lineWidth = sel ? 3 : 2;
      g.beginPath(); g.moveTo(x, top - 4); g.lineTo(x, bot + 4); g.stroke();
      g.fillStyle = MCOLORS[m];
      g.beginPath();
      g.arc(x, 9, sel ? 9 : 7, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = '#10131f';
      g.font = 'bold 10px system-ui';
      g.textAlign = 'center';
      g.fillText(MLABEL[m], x, 12.5);
      g.textAlign = 'start';
    }
    // Tête de lecture
    if (S.playhead != null && S.playhead >= this.v0 && S.playhead <= this.v1) {
      const x = this.t2x(S.playhead);
      g.fillStyle = '#ffffff';
      g.fillRect(x - 0.75, top - 4, 1.5, bot - top + 8);
    }
  }
}

function setupWaves(track, view) {
  if (!S.wHead) S.wHead = new WaveView($('#wave-head'), 'head');
  if (!S.wTail) S.wTail = new WaveView($('#wave-tail'), 'tail');
  S.wHead.setData(track, view.head, view.duration);
  S.wTail.setData(track, view.tail, view.duration);
  resizeWaves();
}
function resizeWaves() { if (S.wHead && !$('#editor').hidden) { S.wHead.resize(); S.wTail.resize(); } }
function drawAll() { if (S.wHead) { S.wHead.draw(); S.wTail.draw(); } }
window.addEventListener('resize', () => requestAnimationFrame(resizeWaves));
$$('[data-zoom]').forEach((b) => (b.onclick = () => {
  const [k, d] = b.dataset.zoom.split(':');
  const v = k === 'head' ? S.wHead : S.wTail;
  if (!v) return;
  if (d === '0') { v.fit(); v.draw(); } else v.zoom(d === '1' ? 0.5 : 2);
}));

// ------------------------------------------------------------------ clavier (bureau)
document.addEventListener('keydown', (e) => {
  if (S.view !== 'album' || !cur()) return;
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  const step = e.shiftKey ? 0.5 : e.altKey ? 0.01 : 0.05;
  switch (e.key) {
    case ' ': e.preventDefault(); playSelection(); break;
    case 'ArrowLeft': e.preventDefault(); setMarker(S.marker, cur().cuts[S.marker] - step); renderTrackRow(); break;
    case 'ArrowRight': e.preventDefault(); setMarker(S.marker, cur().cuts[S.marker] + step); renderTrackRow(); break;
    case '1': case '2': case '3': case '4': selectMarker(MARKERS[+e.key - 1]); break;
    case 'Enter': e.preventDefault(); $('#btn-validate').click(); break;
    case 'n': case 'N': case 'ArrowDown': e.preventDefault(); selectTrack(S.idx + 1, true); break;
    case 'p': case 'P': case 'ArrowUp': e.preventDefault(); selectTrack(S.idx - 1, true); break;
    case 't': case 'T': playPreset('title'); break;
    case 'Escape': stopAudio(); break;
  }
});

// ------------------------------------------------------------------ réglages
async function openSettings() {
  S.settings = await call('get_settings');
  const s = S.settings;
  $('#set-export-dir').value = s.exportDir || s.defaultExportDir;
  $('#set-lossless').checked = s.export.lossless;
  $('#set-titles').checked = s.export.exportTitles;
  $('#set-tags').checked = s.export.writeTags;
  $('#set-normalize').checked = s.export.normalize;
  $('#set-mono').checked = s.export.luniiFormat;
  $('#set-bitrate').value = String(s.export.bitrate);
  $('#set-fade').value = String(s.export.fadeMs);
  $('#set-start').value = s.detect.startWindow;
  $('#set-maxtitle').value = s.detect.maxTitle;
  $('#set-pause').value = s.detect.minPause;
  $('#set-minlen').value = s.detect.minLen;
  $('#about').textContent = `AlbumTrim ${S.info.version} · ${S.info.platform}. Les fichiers d'origine ne sont jamais modifiés : tout est écrit dans le dossier d'export.`;
  renderTemplates();
  show('settings');
  $('#subtitle').textContent = 'Réglages';
}
async function renderTemplates() {
  const list = await call('list_templates');
  $('#template-list').innerHTML = list.length
    ? list.map((t) => `<div class="tpl"><span>${esc(t.name)} <span class="muted small">· ${t.kind} · ${t.duration.toFixed(1)} s</span></span><button class="btn small danger" data-id="${t.id}">Supprimer</button></div>`).join('')
    : '<p class="muted small">Aucun modèle.</p>';
  $$('#template-list [data-id]').forEach((b) => (b.onclick = async () => { await call('delete_template', { id: b.dataset.id }); renderTemplates(); }));
}
$('#btn-pick-export').onclick = async () => {
  const p = await pickFolder('Dossier d\'export');
  if (p) $('#set-export-dir').value = p;
};
$('#btn-save-settings').onclick = async () => {
  const s = S.settings;
  const dir = $('#set-export-dir').value.trim();
  const num = (id, def) => { const v = parseFloat($(id).value); return isFinite(v) ? v : def; };
  const settings = {
    exportDir: dir && dir !== s.defaultExportDir ? dir : null,
    lastRoot: s.lastRoot,
    export: {
      lossless: $('#set-lossless').checked,
      exportTitles: $('#set-titles').checked,
      writeTags: $('#set-tags').checked,
      normalize: $('#set-normalize').checked,
      luniiFormat: $('#set-mono').checked,
      bitrate: parseInt($('#set-bitrate').value, 10),
      fadeMs: parseInt($('#set-fade').value, 10),
    },
    detect: {
      ...s.detect,
      startWindow: num('#set-start', 15),
      maxTitle: num('#set-maxtitle', 12),
      minPause: num('#set-pause', 0.3),
      minLen: num('#set-minlen', 1.5),
    },
  };
  await call('set_settings', { settings });
  toast('Réglages enregistrés.');
  $('#btn-back').click();
};

// ------------------------------------------------------------------ démarrage
(async function init() {
  S.info = await invoke('app_info');
  document.body.classList.toggle('mobile', !!S.info.mobile);
  S.settings = await invoke('get_settings');
  show('home');
  if (S.settings.lastRoot) {
    S.root = S.settings.lastRoot;
    await refreshAlbums();
  } else {
    renderAlbums();
  }
})();
